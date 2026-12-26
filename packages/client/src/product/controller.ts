import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorReference,
  type PortableAgentPresetSelection,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableProject,
  type PortableQueryEnvelope,
  type PortableResourceReference,
  type PortableProjectSession,
} from '@cortx-ai/sdk/envelopes';
import type { PortableSessionProcessPolicy } from '@cortx-ai/sdk/operations';
import type {
  PortableStreamSubscription,
  PortableTransport,
  PortableTransportResult,
} from '../transport/index.js';
import { immutable } from '../shared/immutable.js';
import { stableJson } from '../shared/stable-json.js';
import { parseProjectionCommit, portableProjectSession } from '../projections/projection-values.js';

export type ProductControllerPhase = 'idle' | 'loading' | 'ready' | 'failed' | 'closed';

export interface ProductControllerSnapshot {
  revision: number;
  phase: ProductControllerPhase;
  error: PortableErrorEnvelope | null;
  cursor: string | null;
  projects: readonly PortableProject[];
  sessionsByProject: Readonly<Record<string, readonly PortableProjectSession[]>>;
  activeProjectId: string | null;
  activeSessionId: string | null;
}

export interface ProductControllerOptions {
  transport: PortableTransport;
  actor: PortableActorReference;
  runtimeIncarnation: string;
  createCommandId?: () => string;
  createQueryId?: () => string;
}

export interface ProductProjectionBaseline {
  cursor: string;
  projects: PortableProject[];
  sessions: PortableProjectSession[];
}

export interface CreateProjectCommand {
  title: string;
  workspacePath: string;
  defaults?: Record<string, PortableJsonValue>;
}

export interface RegisterSessionCommand {
  projectId: string;
  expectedProjectRevision: number;
  sessionId: string;
  title: string;
  agentPreset?: PortableAgentPresetSelection;
  overrides?: Record<string, PortableJsonValue>;
}

export interface ProjectRevisionCommand {
  projectId: string;
  expectedRevision: number;
}

export interface SessionRevisionCommand {
  sessionId: string;
  expectedRevision: number;
}

export interface SessionTrashCommand extends SessionRevisionCommand {
  processPolicy?: PortableSessionProcessPolicy;
}

export interface SessionCopyCommand extends SessionRevisionCommand {
  point?: { expectedRuntimeIncarnation: string; throughSequence: number; expectedSequence: number };
  title: string;
}

export class ProductControllerError extends Error {
  readonly error: PortableErrorEnvelope;

  constructor(error: PortableErrorEnvelope) {
    super(error.message);
    this.name = 'ProductControllerError';
    this.error = immutable(error);
  }
}

export class ProductController {
  readonly #transport: PortableTransport;
  readonly #actor: PortableActorReference;
  readonly #runtimeIncarnation: string;
  readonly #createCommandId: () => string;
  readonly #createQueryId: () => string;
  readonly #listeners = new Set<() => void>();
  readonly #pendingCommandIds = new Map<string, string>();
  #projectionSubscription?: PortableStreamSubscription;
  #lifecycleGeneration = 0;
  #snapshot: ProductControllerSnapshot;
  #closed = false;
  #liveUpdates = true;

  constructor(options: ProductControllerOptions) {
    this.#transport = options.transport;
    this.#actor = immutable(options.actor);
    this.#runtimeIncarnation = requiredText(options.runtimeIncarnation, 'runtimeIncarnation');
    this.#createCommandId = options.createCommandId ?? (() => crypto.randomUUID());
    this.#createQueryId = options.createQueryId ?? (() => crypto.randomUUID());
    this.#snapshot = snapshot({
      revision: 0,
      phase: 'idle',
      error: null,
      cursor: null,
      projects: [],
      sessionsByProject: {},
      activeProjectId: null,
      activeSessionId: null,
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): ProductControllerSnapshot => this.#snapshot;

  async start(options: { background?: boolean } = {}): Promise<void> {
    this.#assertOpen();
    const generation = ++this.#lifecycleGeneration;
    this.#projectionSubscription?.close();
    this.#projectionSubscription = undefined;
    if (!options.background) this.#patch({ phase: 'loading', error: null });
    try {
      const baseline = await this.#query<ProductProjectionBaseline>('uc.product.projection', [], {});
      if (!this.#isCurrent(generation)) return;
      const sessionsByProject = groupSessions(baseline.sessions);
      const activeProjectId = this.#snapshot.activeProjectId && baseline.projects.some(
        (project) => project.projectId === this.#snapshot.activeProjectId,
      ) ? this.#snapshot.activeProjectId : null;
      const activeSessionId = this.#snapshot.activeSessionId && baseline.sessions.some(
        (session) => session.sessionId === this.#snapshot.activeSessionId,
      ) ? this.#snapshot.activeSessionId : null;
      this.#patch({
        phase: 'ready',
        error: null,
        cursor: requiredText(baseline.cursor, 'projection cursor'),
        projects: sortProjects(baseline.projects),
        sessionsByProject,
        activeProjectId,
        activeSessionId,
      });
      this.#openProjectionFeed(generation, baseline.cursor);
    } catch (error) {
      if (!this.#isCurrent(generation)) return;
      this.#patch({ phase: 'failed', error: controllerError(error).error });
      throw error;
    }
  }

  stop(): void {
    if (this.#closed) return;
    this.#lifecycleGeneration++;
    this.#projectionSubscription?.close();
    this.#projectionSubscription = undefined;
    this.#patch({ phase: 'idle', error: null });
  }

  async setLiveUpdates(enabled: boolean): Promise<void> {
    if (this.#closed || this.#liveUpdates === enabled) return;
    this.#liveUpdates = enabled;
    if (enabled) {
      const pending = this.start({ background: true });
      const generation = this.#lifecycleGeneration;
      try { await pending; }
      catch (error) {
        if (generation === this.#lifecycleGeneration) this.#liveUpdates = false;
        throw error;
      }
    }
    else {
      this.#lifecycleGeneration++;
      this.#projectionSubscription?.close();
      this.#projectionSubscription = undefined;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#lifecycleGeneration++;
    this.#projectionSubscription?.close();
    this.#projectionSubscription = undefined;
    this.#pendingCommandIds.clear();
    this.#patch({ phase: 'closed' });
    this.#listeners.clear();
  }

  selectProject(projectId: string | null): void {
    this.#assertOpen();
    if (projectId !== null && !this.#snapshot.projects.some((project) => project.projectId === projectId)) {
      throw new Error(`Project is not loaded: ${projectId}`);
    }
    const activeSessionId = this.#snapshot.activeSessionId;
    const sessionBelongsToProject = activeSessionId && projectId
      ? this.#snapshot.sessionsByProject[projectId]?.some((session) => session.sessionId === activeSessionId)
      : false;
    this.#patch({ activeProjectId: projectId, activeSessionId: sessionBelongsToProject ? activeSessionId : null });
  }

  selectSession(sessionId: string | null): void {
    this.#assertOpen();
    if (sessionId === null) {
      this.#patch({ activeSessionId: null });
      return;
    }
    const session = allSessions(this.#snapshot).find((candidate) => candidate.sessionId === sessionId);
    if (!session) throw new Error(`Session is not loaded: ${sessionId}`);
    this.#patch({ activeProjectId: session.projectId, activeSessionId: session.sessionId });
  }

  async refreshProjects(): Promise<readonly PortableProject[]> {
    const projects = await this.#query<PortableProject[]>('uc.project.list', [], {});
    this.#patch({ projects: sortProjects(projects), error: null });
    return immutable(projects);
  }

  async getProject(projectId: string): Promise<PortableProject> {
    const project = await this.#query<PortableProject>(
      'uc.project.read',
      [resource('project', projectId)],
      { projectId },
    );
    this.#upsertProject(project);
    return immutable(project);
  }

  async loadSessions(projectId: string): Promise<readonly PortableProjectSession[]> {
    const project = this.#requireProject(projectId);
    const sessions = await this.#query<PortableProjectSession[]>(
      'uc.session.list',
      [resource('project', project.projectId, project.revision)],
      { projectId },
    );
    this.#replaceProjectSessions(projectId, sessions);
    return immutable(sessions);
  }

  async getSession(sessionId: string): Promise<PortableProjectSession> {
    const session = await this.#query<PortableProjectSession>('uc.session.read', [resource('session', sessionId)], { sessionId });
    this.#upsertSession(session);
    return immutable(session);
  }

  async createProject(input: CreateProjectCommand): Promise<PortableProject> {
    const project = await this.#command<PortableProject>(
      'uc.project.create',
      [],
      { kind: 'runtime-incarnation', value: this.#runtimeIncarnation },
      compact({ title: input.title, workspacePath: input.workspacePath, defaults: input.defaults }),
    );
    this.#upsertProject(project);
    return immutable(project);
  }

  async renameProject(input: ProjectRevisionCommand & { title: string }): Promise<PortableProject> {
    return this.#mutateProject('uc.project.rename', input, { title: input.title });
  }

  async setProjectPinned(input: ProjectRevisionCommand & { pinned: boolean }): Promise<PortableProject> {
    return this.#mutateProject('uc.project.pin', input, { pinned: input.pinned });
  }

  async archiveProject(input: ProjectRevisionCommand): Promise<PortableProject> {
    return this.#mutateProject('uc.project.archive', input, {});
  }

  async restoreProject(input: ProjectRevisionCommand): Promise<PortableProject> {
    return this.#mutateProject('uc.project.restore', input, {});
  }

  async trashProject(input: ProjectRevisionCommand): Promise<PortableProject> {
    return this.#mutateProject('uc.project.trash', input, {});
  }

  async registerSession(input: RegisterSessionCommand): Promise<PortableProjectSession> {
    const session = await this.#command<PortableProjectSession>(
      'uc.session.register',
      [resource('project', input.projectId, input.expectedProjectRevision)],
      { kind: 'resource-revision', value: String(input.expectedProjectRevision) },
      compact({
        projectId: input.projectId,
        sessionId: input.sessionId,
        title: input.title,
        agentPreset: input.agentPreset,
        overrides: input.overrides,
      }),
    );
    this.#upsertSession(session);
    return immutable(session);
  }

  async renameSession(input: SessionRevisionCommand & { title: string }): Promise<PortableProjectSession> {
    return this.#mutateSession('uc.session.rename', input, { title: input.title });
  }

  async setSessionPinned(input: SessionRevisionCommand & { pinned: boolean }): Promise<PortableProjectSession> {
    return this.#mutateSession('uc.session.pin', input, { pinned: input.pinned });
  }

  async duplicateSession(input: Omit<SessionCopyCommand, 'point'>): Promise<PortableProjectSession> {
    return this.#copySession('uc.session.duplicate', input);
  }

  async forkSession(input: SessionCopyCommand): Promise<PortableProjectSession> {
    return this.#copySession('uc.session.fork', input);
  }

  async archiveSession(input: SessionRevisionCommand): Promise<PortableProjectSession> {
    return this.#mutateSession('uc.session.archive', input, {});
  }

  async restoreSession(input: SessionRevisionCommand): Promise<PortableProjectSession> {
    return this.#mutateSession('uc.session.restore', input, {});
  }

  async trashSession(input: SessionTrashCommand): Promise<PortableProjectSession> {
    return this.#mutateSession('uc.session.trash', input, compact({ processPolicy: input.processPolicy }));
  }

  async removeSession(input: SessionRevisionCommand): Promise<PortableProjectSession> {
    const session = await this.#mutateSession('uc.session.remove', input, {});
    const current = this.#snapshot.sessionsByProject[session.projectId] ?? [];
    this.#replaceProjectSessions(session.projectId, current.filter((candidate) => candidate.sessionId !== session.sessionId));
    if (this.#snapshot.activeSessionId === session.sessionId) this.#patch({ activeSessionId: null });
    return session;
  }

  async #copySession(useCaseId: 'uc.session.duplicate' | 'uc.session.fork', input: SessionCopyCommand) {
    const session = await this.#command<PortableProjectSession>(
      useCaseId,
      [resource('session', input.sessionId, input.expectedRevision)],
      { kind: 'resource-revision', value: String(input.expectedRevision) },
      { title: input.title, ...(input.point ? { point: input.point } : {}) },
    );
    this.#upsertSession(session);
    return immutable(session);
  }

  async #mutateProject(
    useCaseId: string,
    input: ProjectRevisionCommand,
    payload: Record<string, PortableJsonValue>,
  ): Promise<PortableProject> {
    const project = await this.#command<PortableProject>(
      useCaseId,
      [resource('project', input.projectId, input.expectedRevision)],
      { kind: 'resource-revision', value: String(input.expectedRevision) },
      payload,
    );
    this.#upsertProject(project);
    return immutable(project);
  }

  async #mutateSession(
    useCaseId: string,
    input: SessionRevisionCommand,
    payload: Record<string, PortableJsonValue>,
  ): Promise<PortableProjectSession> {
    const session = await this.#command<PortableProjectSession>(
      useCaseId,
      [resource('session', input.sessionId, input.expectedRevision)],
      { kind: 'resource-revision', value: String(input.expectedRevision) },
      payload,
    );
    this.#upsertSession(session);
    return immutable(session);
  }

  #openProjectionFeed(generation: number, cursor: string): void {
    if (!this.#liveUpdates) return;
    const subscription = this.#transport.subscribe({
      subscriptionId: `product:${crypto.randomUUID()}`,
      useCaseId: 'uc.product.feed',
      scopes: [],
      cursor,
    }, {
      onEvent: (event) => this.#applyProjectionEvent(generation, event),
      onError: (error) => {
        if (this.#isCurrent(generation)) this.#patch({ error });
      },
      onReset: () => {
        if (!this.#isCurrent(generation)) return;
        void this.start().catch(() => undefined);
      },
    });
    if (!this.#isCurrent(generation)) {
      subscription.close();
      return;
    }
    this.#projectionSubscription = subscription;
  }

  #applyProjectionEvent(generation: number, event: PortableJsonValue): void {
    if (!this.#isCurrent(generation)) return;
    const frame = parseProjectionCommit(event);
    if (!frame) return;
    const { commit } = frame;
    if (commit.aggregateType === 'project') {
      const project = portableProject(commit.payload);
      const current = project && this.#snapshot.projects.find((candidate) => candidate.projectId === project.projectId);
      if (!project) return;
      if (current && current.revision >= project.revision) {
        this.#patch({ cursor: frame.cursor });
        return;
      }
      const projects = this.#snapshot.projects.filter((candidate) => candidate.projectId !== project.projectId);
      this.#patch({ projects: sortProjects([...projects, project]), cursor: frame.cursor, error: null });
      return;
    }
    if (commit.aggregateType === 'project-session') {
      const session = portableProjectSession(commit.payload);
      const current = session && allSessions(this.#snapshot).find((candidate) => candidate.sessionId === session.sessionId);
      if (!session) return;
      if (commit.factType === 'uc.session.remove') {
        const sessions = (this.#snapshot.sessionsByProject[session.projectId] ?? [])
          .filter((candidate) => candidate.sessionId !== session.sessionId);
        this.#patch({
          sessionsByProject: { ...this.#snapshot.sessionsByProject, [session.projectId]: sessions },
          activeSessionId: this.#snapshot.activeSessionId === session.sessionId ? null : this.#snapshot.activeSessionId,
          cursor: frame.cursor,
          error: null,
        });
        return;
      }
      if (current && current.revision >= session.revision) {
        this.#patch({ cursor: frame.cursor });
        return;
      }
      const sessions = (this.#snapshot.sessionsByProject[session.projectId] ?? [])
        .filter((candidate) => candidate.sessionId !== session.sessionId);
      this.#patch({
        sessionsByProject: {
          ...this.#snapshot.sessionsByProject,
          [session.projectId]: sortSessions([...sessions, session]),
        },
        cursor: frame.cursor,
        error: null,
      });
    }
  }

  async #query<TOutput>(
    useCaseId: string,
    scopes: PortableResourceReference[],
    input: Record<string, PortableJsonValue>,
  ): Promise<TOutput> {
    this.#assertOpen();
    const envelope: PortableQueryEnvelope = {
      kind: 'query',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      queryId: this.#createQueryId(),
      useCaseId,
      actor: this.#actor,
      scopes,
      input,
    };
    try {
      return resultValue(await this.#transport.query<TOutput>(envelope));
    } catch (error) {
      const typed = controllerError(error);
      this.#patch({ error: typed.error });
      throw typed;
    }
  }

  async #command<TOutput>(
    useCaseId: string,
    scopes: PortableResourceReference[],
    expected: PortableCommandEnvelope['expected'],
    input: Record<string, PortableJsonValue>,
  ): Promise<TOutput> {
    this.#assertOpen();
    const key = stableJson({ useCaseId, scopes, expected, input });
    const commandId = this.#pendingCommandIds.get(key) ?? this.#createCommandId();
    this.#pendingCommandIds.set(key, commandId);
    const envelope: PortableCommandEnvelope = {
      kind: 'command',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      commandId,
      useCaseId,
      actor: this.#actor,
      scopes,
      expected,
      input,
    };
    let result: PortableTransportResult<TOutput>;
    try {
      result = await this.#transport.command<TOutput>(envelope);
    } catch (error) {
      const typed = internalError(error);
      this.#patch({ error: typed });
      throw new ProductControllerError(typed);
    }
    if (!result.ok) {
      if (!result.error.retryable) this.#pendingCommandIds.delete(key);
      this.#patch({ error: result.error });
      throw new ProductControllerError(result.error);
    }
    this.#pendingCommandIds.delete(key);
    this.#patch({ error: null });
    return result.value;
  }

  #requireProject(projectId: string): PortableProject {
    const project = this.#snapshot.projects.find((candidate) => candidate.projectId === projectId);
    if (!project) throw new Error(`Project is not loaded: ${projectId}`);
    return project;
  }

  #upsertProject(project: PortableProject): void {
    const projects = this.#snapshot.projects.filter((candidate) => candidate.projectId !== project.projectId);
    projects.push(project);
    this.#patch({ projects: sortProjects(projects) });
  }

  #upsertSession(session: PortableProjectSession): void {
    const current = this.#snapshot.sessionsByProject[session.projectId] ?? [];
    const sessions = current.filter((candidate) => candidate.sessionId !== session.sessionId);
    sessions.push(session);
    this.#replaceProjectSessions(session.projectId, sessions);
  }

  #replaceProjectSessions(projectId: string, sessions: readonly PortableProjectSession[]): void {
    this.#patch({
      sessionsByProject: {
        ...this.#snapshot.sessionsByProject,
        [projectId]: sortSessions(sessions),
      },
      error: null,
    });
  }

  #patch(patch: Partial<ProductControllerSnapshot>): void {
    this.#snapshot = snapshot({
      ...this.#snapshot,
      ...patch,
      revision: this.#snapshot.revision + 1,
    });
    for (const listener of this.#listeners) listener();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('ProductController is closed');
  }

  #isCurrent(generation: number): boolean {
    return !this.#closed && generation === this.#lifecycleGeneration;
  }
}

function portableProject(value: unknown): PortableProject | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const project = value as Partial<PortableProject>;
  return typeof project.projectId === 'string' && Number.isSafeInteger(project.revision)
    ? structuredClone(project as PortableProject)
    : undefined;
}

function resultValue<T>(result: PortableTransportResult<T>): T {
  if (result.ok) return result.value;
  throw new ProductControllerError(result.error);
}

function resource(type: string, id: string, revision?: number): PortableResourceReference {
  return { type, id, ...(revision === undefined ? {} : { revision: String(revision) }) };
}

function compact(value: Record<string, unknown>): Record<string, PortableJsonValue> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Record<
    string,
    PortableJsonValue
  >;
}

function sortProjects(projects: readonly PortableProject[]): PortableProject[] {
  return [...projects].sort((left, right) => right.updatedAt - left.updatedAt || left.projectId.localeCompare(right.projectId));
}

function sortSessions(sessions: readonly PortableProjectSession[]): PortableProjectSession[] {
  return [...sessions].sort((left, right) => right.updatedAt - left.updatedAt || left.sessionId.localeCompare(right.sessionId));
}

function groupSessions(sessions: readonly PortableProjectSession[]): Record<string, PortableProjectSession[]> {
  const grouped: Record<string, PortableProjectSession[]> = {};
  for (const session of sessions) (grouped[session.projectId] ??= []).push(session);
  for (const [projectId, values] of Object.entries(grouped)) grouped[projectId] = sortSessions(values);
  return grouped;
}

function allSessions(value: ProductControllerSnapshot): PortableProjectSession[] {
  return Object.values(value.sessionsByProject).flatMap((sessions) => [...sessions]);
}

function snapshot(value: ProductControllerSnapshot): ProductControllerSnapshot {
  return immutable(value);
}

function controllerError(error: unknown): ProductControllerError {
  return error instanceof ProductControllerError ? error : new ProductControllerError(internalError(error));
}

function internalError(error: unknown): PortableErrorEnvelope {
  return {
    kind: 'error',
    protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
    code: 'client_transport_error',
    message: error instanceof Error ? error.message : String(error),
    retryable: true,
  };
}

function requiredText(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${field} must be non-empty`);
  return normalized;
}
