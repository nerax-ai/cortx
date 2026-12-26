import type { Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { readForkPoint } from './fork-point.js';
import { createHash } from 'node:crypto';
import {
  type PortableActorEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableProject,
  type PortableProjectSession,
  type PortableSessionProcessPolicy,
} from '@cortx-ai/sdk';
import {
  ProductDomainError,
  parseAgentPresetSelection,
  projectSessionPreset,
  RuntimeError,
  isRuntimeError,
  loadProductProjectionBaseline,
  loadSessionProjection,
  type AggregateCommitLog,
  type AggregateCommitRecord,
  type CortxRuntime,
  type ProductDomainService,
  type ProcessDomainService,
  type RuntimeSessionInfo,
  type PendingSessionSummaryChange,
} from '@cortx-ai/runtime';
import { errorResponse, readOptionalJson, requireString } from '../http.js';
import {
  authenticatedActor,
  portableError,
  readCommandId,
} from '../middleware/protocol.js';
import { BoundedAsyncQueue, ConnectionLimiter } from '../streaming/limits.js';
import { publicSessionSummary } from './session-summary-serialization.js';

export interface ProjectionFeedLimits {
  maxConnectionsGlobal?: number;
  maxConnectionsPerPrincipal?: number;
  maxConnectionsPerSession?: number;
  maxBufferedFramesPerConnection?: number;
}

/** Exact frames emitted by the existing Product and Session projection feeds. */
export type PublicProjectionCommit = Omit<AggregateCommitRecord, 'principalId' | 'aggregateType' | 'payload'> & (
  | { aggregateType: 'project'; payload: PortableProject }
  | { aggregateType: 'project-session'; payload: PortableProjectSession }
  | { aggregateType: 'session'; payload: Omit<PendingSessionSummaryChange, 'summary'> & { summary: ReturnType<typeof publicSessionSummary> } }
);
export type ProductProjectionPacket =
  | { type: 'projection-commit'; cursor: string; commit: PublicProjectionCommit }
  | { type: 'replay-complete' | 'heartbeat'; cursor: string }
  | { type: 'reset-required'; reason: 'cursor-expired' | 'buffer-overflow'; currentCursor: string };

export interface ProductRouteDependencies {
  productDomain: ProductDomainService;
  runtime: CortxRuntime;
  processes?: Pick<ProcessDomainService, 'applySessionTrashPolicy'>;
  serverProfileId: string;
  runtimeDomainId: string;
  authorizeWorkspace(c: Context, path: string): Promise<string>;
  maxBufferedProjectionFrames?: number;
  limits?: ProjectionFeedLimits;
}

/** Reserved Runtime Session metadata written by the authenticated Server adapter. */
export const RUNTIME_SESSION_SERVER_PROFILE_METADATA_KEY = 'serverProfileId';
const RUNTIME_SESSION_COPY_METADATA_KEY = 'productSessionCopy';

const DEFAULT_MAX_GLOBAL_CONNECTIONS = 128;
const DEFAULT_MAX_PRINCIPAL_CONNECTIONS = 8;
const DEFAULT_MAX_SESSION_CONNECTIONS = 4;
const DEFAULT_MAX_BUFFERED_FRAMES = 256;

export const PRODUCT_ENDPOINT_POLICIES = [
  { method: 'POST', path: '/projects', access: 'authenticated-owner' },
  { method: 'GET', path: '/product/projection', access: 'authenticated-owner' },
  { method: 'GET', path: '/product/feed', access: 'authenticated-owner' },
  { method: 'GET', path: '/projects', access: 'authenticated-owner' },
  { method: 'GET', path: '/projects/:id', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:id/rename', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:id/pin', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:id/archive', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:id/restore', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:id/trash', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:id/sessions', access: 'authenticated-owner' },
  { method: 'GET', path: '/projects/:id/sessions', access: 'authenticated-owner' },
  { method: 'GET', path: '/product/sessions/:id', access: 'authenticated-owner' },
  { method: 'GET', path: '/product/sessions/:id/projection', access: 'authenticated-owner' },
  { method: 'GET', path: '/product/sessions/:id/feed', access: 'authenticated-owner' },
  { method: 'POST', path: '/product/sessions/:id/rename', access: 'authenticated-owner' },
  { method: 'POST', path: '/product/sessions/:id/pin', access: 'authenticated-owner' },
  { method: 'POST', path: '/product/sessions/:id/duplicate', access: 'authenticated-owner' },
  { method: 'POST', path: '/product/sessions/:id/fork', access: 'authenticated-owner' },
  { method: 'POST', path: '/product/sessions/:id/archive', access: 'authenticated-owner' },
  { method: 'POST', path: '/product/sessions/:id/restore', access: 'authenticated-owner' },
  { method: 'POST', path: '/product/sessions/:id/trash', access: 'authenticated-owner' },
  { method: 'DELETE', path: '/product/sessions/:id', access: 'authenticated-owner' },
] as const;

export function mountProductRoutes(app: Hono, deps: ProductRouteDependencies): void {
  const commitLog = sharedCommitLog(deps);
  const limiter = new ConnectionLimiter(
    deps.limits?.maxConnectionsGlobal ?? DEFAULT_MAX_GLOBAL_CONNECTIONS,
    deps.limits?.maxConnectionsPerPrincipal ?? DEFAULT_MAX_PRINCIPAL_CONNECTIONS,
    deps.limits?.maxConnectionsPerSession ?? DEFAULT_MAX_SESSION_CONNECTIONS,
  );
  const maxBufferedFrames = deps.limits?.maxBufferedFramesPerConnection ??
    deps.maxBufferedProjectionFrames ??
    DEFAULT_MAX_BUFFERED_FRAMES;

  app.get('/product/projection', (c) => respondProductJson(c, async () => ({
    projection: await loadProductProjectionBaseline(deps.productDomain, actor(c), deps.serverProfileId),
  })));

  app.get('/product/feed', async (c) => {
    const currentActor = actor(c);
    await deps.productDomain.drainPendingCommits();
    const after = c.req.query('after') ?? commitLog.currentCursor();
    const release = limiter.acquire(currentActor.principalId);
    if (!release) {
      const response = errorResponse(new RuntimeError('capacity_exceeded', 'Product feed connection limit reached'));
      return c.json(response.body, response.status);
    }
    return streamAggregateProjection(c, commitLog, after, maxBufferedFrames, release, (record) =>
      productRecordVisible(record, currentActor.principalId, deps.serverProfileId));
  });

  app.get('/product/sessions/:id/projection', (c) => respondProductJson(c, async () => {
    const currentActor = actor(c);
    const session = await productSessionForServer(deps, c.req.param('id'), currentActor);
    await deps.runtime.drainPendingSessionSummaryCommits();
    const projection = await loadSessionProjection(
      deps.productDomain,
      currentActor,
      session.sessionId,
      () => deps.runtime.getSessionSummaryBaseline(),
    );
    return {
      projection: {
        ...projection,
        runtimeSession: projection.runtimeSession ? publicSessionSummary(projection.runtimeSession) : undefined,
      },
    };
  }));

  app.get('/product/sessions/:id/feed', (c) => respondProductResponse(c, async () => {
    const currentActor = actor(c);
    const session = await productSessionForServer(deps, c.req.param('id'), currentActor);
    await deps.productDomain.drainPendingCommits();
    await deps.runtime.drainPendingSessionSummaryCommits();
    const after = c.req.query('after') ?? commitLog.currentCursor();
    const release = limiter.acquire(currentActor.principalId, `session:${session.sessionId}`);
    if (!release) {
      const response = errorResponse(new RuntimeError('capacity_exceeded', 'Session projection feed connection limit reached'));
      return c.json(response.body, response.status);
    }
    return streamAggregateProjection(c, commitLog, after, maxBufferedFrames, release, (record) => {
      if (record.principalId !== currentActor.principalId) return false;
      if (record.aggregateType === 'project') return record.aggregateId === session.projectId;
      return (record.aggregateType === 'project-session' || record.aggregateType === 'session')
        && record.aggregateId === session.sessionId;
    });
  }));

  app.post('/projects', (c) => respondProductJson(c, async () => {
    const body = await readOptionalJson(c);
    const workspacePath = await deps.authorizeWorkspace(c, requireString(body.workspacePath, 'workspacePath'));
    const project = await deps.productDomain.createProject({
      actor: actor(c),
      commandId: commandId(c, body),
      profileId: deps.serverProfileId,
      runtimeDomainId: deps.runtimeDomainId,
      workspacePath,
      title: requireString(body.title, 'title'),
      defaults: optionalJsonRecord(body.defaults, 'defaults'),
    });
    return { project };
  }, 201));

  app.get('/projects', (c) => respondProductJson(c, async () => ({
    projects: await deps.productDomain.listProjects(actor(c), deps.serverProfileId),
  })));

  app.get('/projects/:id', (c) => respondProductJson(c, async () => ({
    project: await projectForServer(deps, c.req.param('id'), actor(c)),
  })));

  app.post('/projects/:id/rename', (c) => projectMutation(c, deps, async (body, current, currentActor) =>
    deps.productDomain.renameProject({
      actor: currentActor,
      commandId: commandId(c, body),
      projectId: current.projectId,
      expectedRevision: expectedRevision(body),
      title: requireString(body.title, 'title'),
    })));

  app.post('/projects/:id/pin', (c) => projectMutation(c, deps, async (body, current, currentActor) =>
    deps.productDomain.setProjectPinned({
      actor: currentActor,
      commandId: commandId(c, body),
      projectId: current.projectId,
      expectedRevision: expectedRevision(body),
      pinned: requiredBoolean(body.pinned, 'pinned'),
    })));

  app.post('/projects/:id/archive', (c) => projectStateMutation(c, deps, 'archiveProject'));
  app.post('/projects/:id/restore', (c) => projectStateMutation(c, deps, 'restoreProject'));
  app.post('/projects/:id/trash', (c) => projectStateMutation(c, deps, 'trashProject'));

  app.post('/projects/:id/sessions', (c) => respondProductJson(c, async () => {
    const body = await readOptionalJson(c);
    if ('unavailableAgentPreset' in body) throw new ProductDomainError('invalid_request', 'unavailableAgentPreset is read-only');
    const currentActor = actor(c);
    const project = await projectForServer(deps, c.req.param('id'), currentActor);
    const runtime = await runtimeSession(deps.runtime, requireString(body.sessionId, 'sessionId'));
    if (!runtime.creatorPrincipalId) {
      throw new ProductDomainError('forbidden', 'Session has no immutable creator ownership', { sessionId: runtime.id });
    }
    const session = await deps.productDomain.registerSession({
      actor: currentActor,
      commandId: commandId(c, body),
      projectId: project.projectId,
      expectedProjectRevision: expectedProjectRevision(body),
      session: {
        sessionId: runtime.id,
        ownerPrincipalId: runtime.creatorPrincipalId,
        profileId: runtimeSessionProfileId(runtime),
        workingDirectory: runtime.workingDirectory,
      },
      title: requireString(body.title, 'title'),
      agentPreset: optionalAgentPreset(body.agentPreset),
      overrides: optionalJsonRecord(body.overrides, 'overrides'),
    });
    return { session };
  }, 201));

  app.get('/projects/:id/sessions', (c) => respondProductJson(c, async () => {
    const currentActor = actor(c);
    const project = await projectForServer(deps, c.req.param('id'), currentActor);
    return { sessions: await deps.productDomain.listSessions(project.projectId, currentActor) };
  }));

  app.get('/product/sessions/:id', (c) => respondProductJson(c, async () => ({
    session: await productSessionForServer(deps, c.req.param('id'), actor(c)),
  })));

  app.post('/product/sessions/:id/rename', (c) => sessionMutation(c, deps, async (body, current, currentActor) =>
    deps.productDomain.renameSession({
      actor: currentActor,
      commandId: commandId(c, body),
      sessionId: current.sessionId,
      expectedRevision: expectedRevision(body),
      title: requireString(body.title, 'title'),
    })));

  app.post('/product/sessions/:id/pin', (c) => sessionMutation(c, deps, async (body, current, currentActor) =>
    deps.productDomain.setSessionPinned({
      actor: currentActor,
      commandId: commandId(c, body),
      sessionId: current.sessionId,
      expectedRevision: expectedRevision(body),
      pinned: requiredBoolean(body.pinned, 'pinned'),
    })));

  app.post('/product/sessions/:id/duplicate', (c) => copyProductSession(c, deps, 'duplicate'));
  app.post('/product/sessions/:id/fork', (c) => copyProductSession(c, deps, 'fork'));

  app.post('/product/sessions/:id/archive', (c) => sessionStateMutation(c, deps, 'archiveSession'));
  app.post('/product/sessions/:id/restore', (c) => sessionStateMutation(c, deps, 'restoreSession'));
  app.post('/product/sessions/:id/trash', (c) => sessionStateMutation(c, deps, 'trashSession'));
  app.delete('/product/sessions/:id', (c) => sessionMutation(c, deps, async (body, current, currentActor) =>
    deps.productDomain.removeSession({
      actor: currentActor,
      commandId: commandId(c, body),
      sessionId: current.sessionId,
      expectedRevision: expectedRevision(body),
    })));
}

function copyProductSession(
  c: Context,
  deps: ProductRouteDependencies,
  mode: 'duplicate' | 'fork',
): Promise<Response> {
  return respondProductJson(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = actor(c);
    const source = await productSessionForServer(
      deps,
      requireString(c.req.param('id'), 'sessionId'),
      currentActor,
    );
    const revision = expectedRevision(body);
    if (revision !== source.revision) {
      throw new ProductDomainError(
        'revision_conflict',
        `Expected Session revision ${revision}, received ${source.revision}`,
      );
    }
    const title = requireString(body.title, 'title');
    const id = commandId(c, body);
    const point = body.point === undefined ? undefined : readForkPoint(body.point);
    if (point && mode !== 'fork') throw new ProductDomainError('invalid_request', 'Only a fork accepts a history boundary');
    const sourceRuntime = await runtimeSession(deps.runtime, source.sessionId);
    if (point) {
      if (sourceRuntime.creatorPrincipalId !== currentActor.principalId)
        throw new ProductDomainError('forbidden', 'Only the current owner may fork');
      await deps.authorizeWorkspace(c, sourceRuntime.workingDirectory);
    }
    const targetSessionId = copiedRuntimeSessionId({
      commandId: id,
      mode,
      principalId: currentActor.principalId,
      profileId: deps.serverProfileId,
      sourceSessionId: source.sessionId,
    });
    const copyMarker = {
      ...(point ? { point } : {}),
      commandId: id,
      mode,
      sourceSessionId: source.sessionId,
    };
    let createdRuntime = false;
    let targetRuntime: RuntimeSessionInfo;
    try {
      targetRuntime = await runtimeSession(deps.runtime, targetSessionId);
      assertRuntimeCopy(targetRuntime, sourceRuntime, copyMarker);
    } catch (error) {
      if (!isRuntimeError(error) || error.kind !== 'session_not_found') throw error;
      targetRuntime = await deps.runtime[mode === 'fork' ? 'forkSession' : 'duplicateSession'](
        source.sessionId,
        {
          id: targetSessionId, point,
          metadata: {
            ...(point ? {} : structuredClone(sourceRuntime.metadata ?? {})),
            [RUNTIME_SESSION_COPY_METADATA_KEY]: copyMarker,
          },
        },
      );
      createdRuntime = true;
    }

    try {
      const session = await deps.productDomain[mode === 'fork' ? 'forkSession' : 'duplicateSession']({
        actor: currentActor,
        commandId: id,
        sourceSessionId: source.sessionId,
        expectedSourceRevision: revision,
        session: {
          sessionId: targetRuntime.id,
          ownerPrincipalId: targetRuntime.creatorPrincipalId ?? '',
          profileId: runtimeSessionProfileId(targetRuntime),
          workingDirectory: targetRuntime.workingDirectory,
        },
        title,
      });
      return { session };
    } catch (error) {
      if (createdRuntime) await deps.runtime.deleteSession(targetRuntime.id).catch(() => undefined);
      throw error;
    }
  }, 201);
}

function copiedRuntimeSessionId(input: {
  commandId: string;
  mode: 'duplicate' | 'fork';
  principalId: string;
  profileId: string;
  sourceSessionId: string;
}): string {
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 32);
  return `sess_copy_${digest}`;
}

function assertRuntimeCopy(
  target: RuntimeSessionInfo,
  source: RuntimeSessionInfo,
  marker: { commandId: string; mode: 'duplicate' | 'fork'; sourceSessionId: string; point?: ReturnType<typeof readForkPoint> },
): void {
  const stored = target.metadata?.[RUNTIME_SESSION_COPY_METADATA_KEY];
  if (
    target.creatorPrincipalId !== source.creatorPrincipalId ||
    target.workingDirectory !== source.workingDirectory ||
    !stored ||
    typeof stored !== 'object' ||
    Array.isArray(stored) ||
    (stored as Record<string, unknown>).commandId !== marker.commandId ||
    (stored as Record<string, unknown>).mode !== marker.mode ||
    JSON.stringify((stored as Record<string, unknown>).point) !== JSON.stringify(marker.point) ||
    (stored as Record<string, unknown>).sourceSessionId !== marker.sourceSessionId
  ) {
    throw new RuntimeError('conflict', 'Deterministic copied Session id is owned by different Runtime state', {
      sessionId: target.id,
    });
  }
}

function sharedCommitLog(deps: ProductRouteDependencies): AggregateCommitLog {
  if (deps.runtime.commitLog !== deps.productDomain.commitLog) {
    throw new Error('Product and Runtime projections require one shared aggregate commit log');
  }
  return deps.runtime.commitLog;
}

function productRecordVisible(record: AggregateCommitRecord, principalId: string, profileId: string): boolean {
  if (record.principalId !== principalId) return false;
  if (record.aggregateType !== 'project' && record.aggregateType !== 'project-session') return false;
  if (!record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) return false;
  return (record.payload as { profileId?: unknown }).profileId === profileId;
}

function publicProjectionCommit(record: AggregateCommitRecord): PublicProjectionCommit {
  const { principalId: _principalId, payload, ...visible } = record;
  if (record.aggregateType === 'project-session' && payload && typeof payload === 'object' && 'sessionId' in payload) {
    return { ...visible, aggregateType: 'project-session', payload: projectSessionPreset(payload as PortableProjectSession) };
  }
  if (record.aggregateType === 'project') {
    return { ...visible, aggregateType: 'project', payload: payload as PortableProject };
  }
  if (record.aggregateType !== 'session' || !payload || typeof payload !== 'object' || !('summary' in payload)) {
    throw new RuntimeError('runtime_failure', 'Invalid projection commit');
  }
  const change = payload as PendingSessionSummaryChange;
  return {
    ...visible, aggregateType: 'session',
    payload: { ...change, summary: publicSessionSummary(change.summary) },
  };
}

async function streamAggregateProjection(
  c: Context,
  commitLog: AggregateCommitLog,
  after: string,
  capacity: number,
  release: () => void,
  visible: (record: AggregateCommitRecord) => boolean,
): Promise<Response> {
  return streamSSE(c, async (stream) => {
    const queue = new BoundedAsyncQueue<AggregateCommitRecord>(capacity);
    let unsubscribe: (() => void) | undefined;
    let overflowed = false;
    let writtenCursor = after;
    stream.onAbort(() => {
      unsubscribe?.();
      queue.close();
      release();
    });
    try {
      try {
        unsubscribe = commitLog.subscribe(after, (record) => {
          if (!visible(record)) return;
          if (!queue.push(record)) {
            overflowed = true;
            unsubscribe?.();
            queue.close();
          }
        });
      } catch (error) {
        const details = isRuntimeError(error) ? error.details : undefined;
        await writeProjectionPacket(stream, {
          type: 'reset-required',
          reason: 'cursor-expired',
          currentCursor: typeof details?.currentCursor === 'string' ? details.currentCursor : commitLog.currentCursor(),
        });
        return;
      }

      for (const record of queue.drain()) {
        await writeProjectionCommit(stream, record);
        writtenCursor = record.globalCommitCursor;
      }
      await writeProjectionPacket(stream, { type: 'replay-complete', cursor: writtenCursor });
      while (!overflowed) {
        const record = await queue.next(15_000);
        if (!record) {
          if (queue.closed) break;
          await writeProjectionPacket(stream, { type: 'heartbeat', cursor: writtenCursor });
          continue;
        }
        await writeProjectionCommit(stream, record);
        writtenCursor = record.globalCommitCursor;
      }
      if (overflowed) {
        await writeProjectionPacket(stream, {
          type: 'reset-required',
          reason: 'buffer-overflow',
          currentCursor: commitLog.currentCursor(),
        });
      }
    } catch {
      // The reader disconnected while a projection frame was in flight.
    } finally {
      unsubscribe?.();
      queue.close();
      release();
    }
  });
}

async function writeProjectionCommit(
  stream: Parameters<Parameters<typeof streamSSE>[1]>[0],
  record: AggregateCommitRecord,
): Promise<void> {
  await writeProjectionPacket(stream, {
    type: 'projection-commit',
    cursor: record.globalCommitCursor,
    commit: publicProjectionCommit(record),
  });
}

async function writeProjectionPacket(
  stream: Parameters<Parameters<typeof streamSSE>[1]>[0],
  packet: ProductProjectionPacket,
): Promise<void> {
  await stream.writeSSE({ ...(packet.type === 'projection-commit' ? { id: packet.cursor } : {}), data: JSON.stringify(packet) });
}

function runtimeSessionProfileId(session: RuntimeSessionInfo): string {
  const profileId = session.metadata?.[RUNTIME_SESSION_SERVER_PROFILE_METADATA_KEY];
  if (typeof profileId !== 'string' || !profileId.trim()) {
    throw new ProductDomainError('profile_mismatch', 'Session has no trusted Server profile ownership', {
      sessionId: session.id,
    });
  }
  return profileId;
}

async function projectMutation(
  c: Context,
  deps: ProductRouteDependencies,
  mutate: (
    body: Record<string, unknown>,
    current: PortableProject,
    actor: PortableActorEnvelope,
  ) => Promise<PortableProject>,
): Promise<Response> {
  return respondProductJson(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = actor(c);
    const current = await projectForServer(deps, requireString(c.req.param('id'), 'projectId'), currentActor);
    return { project: await mutate(body, current, currentActor) };
  });
}

async function sessionMutation(
  c: Context,
  deps: ProductRouteDependencies,
  mutate: (
    body: Record<string, unknown>,
    current: PortableProjectSession,
    actor: PortableActorEnvelope,
  ) => Promise<PortableProjectSession>,
): Promise<Response> {
  return respondProductJson(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = actor(c);
    const current = await productSessionForServer(deps, requireString(c.req.param('id'), 'sessionId'), currentActor);
    return { session: await mutate(body, current, currentActor) };
  });
}

function projectStateMutation(
  c: Context,
  deps: ProductRouteDependencies,
  method: 'archiveProject' | 'restoreProject' | 'trashProject',
): Promise<Response> {
  return projectMutation(c, deps, (body, current, currentActor) => deps.productDomain[method]({
    actor: currentActor,
    commandId: commandId(c, body),
    projectId: current.projectId,
    expectedRevision: expectedRevision(body),
  }));
}

function sessionStateMutation(
  c: Context,
  deps: ProductRouteDependencies,
  method: 'archiveSession' | 'restoreSession' | 'trashSession',
): Promise<Response> {
  return sessionMutation(c, deps, async (body, current, currentActor) => {
    const id = commandId(c, body);
    const revision = expectedRevision(body);
    if (revision !== current.revision) {
      throw new ProductDomainError('revision_conflict', `Expected Session revision ${revision}, received ${current.revision}`);
    }
    if (method === 'trashSession' && deps.processes) {
      await deps.processes.applySessionTrashPolicy({
        sessionId: current.sessionId,
        actor: currentActor,
        commandId: `${id}:process-policy`,
        source: 'http',
        policy: processPolicy(body.processPolicy),
      });
    }
    return deps.productDomain[method]({
      actor: currentActor,
      commandId: id,
      sessionId: current.sessionId,
      expectedRevision: revision,
    });
  });
}

function processPolicy(value: unknown): PortableSessionProcessPolicy | undefined {
  if (value === undefined) return undefined;
  if (value === 'cancel' || value === 'detach') return value;
  throw new ProductDomainError('invalid_request', 'processPolicy must be cancel or detach');
}

async function projectForServer(
  deps: ProductRouteDependencies,
  projectId: string,
  currentActor: PortableActorEnvelope,
): Promise<PortableProject> {
  const project = await deps.productDomain.getProject(projectId, currentActor);
  if (project.profileId !== deps.serverProfileId || project.runtimeDomainId !== deps.runtimeDomainId) {
    throw new ProductDomainError('profile_mismatch', 'Project belongs to another Server profile or Runtime domain', {
      projectId,
    });
  }
  return project;
}

async function productSessionForServer(
  deps: ProductRouteDependencies,
  sessionId: string,
  currentActor: PortableActorEnvelope,
): Promise<PortableProjectSession> {
  const session = await deps.productDomain.getSession(sessionId, currentActor);
  if (session.profileId !== deps.serverProfileId) {
    throw new ProductDomainError('profile_mismatch', 'Session belongs to another Server profile', { sessionId });
  }
  await projectForServer(deps, session.projectId, currentActor);
  return session;
}

async function runtimeSession(runtime: CortxRuntime, sessionId: string): Promise<RuntimeSessionInfo> {
  try {
    return runtime.getSession(sessionId);
  } catch (error) {
    if (!isRuntimeError(error) || error.kind !== 'session_not_found') throw error;
    await runtime.restoreDurableSessions({ autoResume: false });
    return runtime.getSession(sessionId);
  }
}

function actor(c: Context): PortableActorEnvelope {
  return authenticatedActor(c);
}

function commandId(c: Context, body: Record<string, unknown>): string {
  return readCommandId(c, body);
}

function expectedRevision(body: Record<string, unknown>): number {
  return positiveRevision(body.expectedRevision, 'expectedRevision');
}

function expectedProjectRevision(body: Record<string, unknown>): number {
  return positiveRevision(body.expectedProjectRevision, 'expectedProjectRevision');
}

function positiveRevision(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new ProductDomainError('invalid_request', `${field} must be a positive integer`);
  }
  return value as number;
}

function requiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new ProductDomainError('invalid_request', `${field} must be a boolean`);
  return value;
}

function optionalJsonRecord(value: unknown, field: string): Record<string, PortableJsonValue> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProductDomainError('invalid_request', `${field} must be a JSON object`);
  }
  return structuredClone(value) as Record<string, PortableJsonValue>;
}

function optionalAgentPreset(value: unknown) {
  if (value === undefined) return undefined;
  return parseAgentPresetSelection(value);
}

async function respondProductJson(
  c: Context,
  handler: () => unknown | Promise<unknown>,
  status: 200 | 201 = 200,
): Promise<Response> {
  try {
    return c.json(await handler(), status);
  } catch (error) {
    const mapped = productErrorResponse(error);
    return c.json({ error: mapped.error }, mapped.status);
  }
}

async function respondProductResponse(
  c: Context,
  handler: () => Response | Promise<Response>,
): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    const mapped = productErrorResponse(error);
    return c.json({ error: mapped.error }, mapped.status);
  }
}

export function productErrorResponse(error: unknown): {
  error: PortableErrorEnvelope;
  status: ContentfulStatusCode;
} {
  if (error instanceof ProductDomainError) {
    return {
      error: typedError(error.code, error.message, retryableProductError(error.code), error.details),
      status: productStatus(error.code),
    };
  }
  if (isRuntimeError(error)) {
    return {
      error: typedError(error.kind, error.message, runtimeErrorIsRetryable(error.kind), error.details),
      status: error.status as ContentfulStatusCode,
    };
  }
  return {
    error: typedError('internal_error', error instanceof Error ? error.message : String(error), false),
    status: 500 as ContentfulStatusCode,
  };
}

function typedError(
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
): PortableErrorEnvelope {
  return portableError(
    code,
    message,
    retryable,
    details ? structuredClone(details) as Record<string, PortableJsonValue> : undefined,
  );
}

function productStatus(code: ProductDomainError['code']): ContentfulStatusCode {
  if (code === 'invalid_request' || code === 'invalid_workspace') return 400;
  if (code === 'forbidden' || code === 'profile_mismatch') return 403;
  if (code === 'project_not_found' || code === 'session_not_found') return 404;
  return 409;
}

function retryableProductError(code: ProductDomainError['code']): boolean {
  return code === 'revision_conflict';
}

function runtimeErrorIsRetryable(kind: RuntimeError['kind']): boolean {
  return kind === 'capacity_exceeded' || kind === 'runtime_failure';
}
