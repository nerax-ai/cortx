import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorEnvelope,
  type PortableJsonValue,
  type PortableQueryEnvelope,
  type PortableSessionContextInventoryItem,
} from '@cortx-ai/sdk';
import {
  ChildAgentDomainError,
  type ChildAgentDomainService,
  type OrchestrationService,
  type ProductDomainService,
  type CortxRuntime,
} from '@cortx-ai/runtime';
import { readOptionalJson, requireString } from '../http.js';
import {
  authenticatedActor,
  commandEnvelope,
  commandInput,
  queryEnvelope as protocolQueryEnvelope,
  readCommandId,
  resource,
} from '../middleware/protocol.js';

export interface ChildAgentRouteDependencies {
  service: ChildAgentDomainService;
  products: ProductDomainService;
}

export const CHILD_AGENT_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/agent/actions', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/agent-context', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/children', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/children', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/children/:childId', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/children/:childId/messages', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/children/:childId/interrupt', access: 'authenticated-owner' },
] as const;

export function mountChildAgentRoutes(app: Hono, deps: ChildAgentRouteDependencies): void {
  app.get('/agent/actions', (c) => respond(c, async () => c.json({ catalog: deps.service.actionCatalog() })));

  app.get('/sessions/:id/agent-context', (c) => respond(c, async () => {
    return c.json({ context: await deps.service.readSessionContext(c.req.param('id'), authenticatedActor(c)) });
  }));

  app.get('/sessions/:id/children', (c) => respond(c, async () => {
    return c.json({ children: await deps.service.listChildren(c.req.param('id'), authenticatedActor(c)) });
  }));

  app.post('/sessions/:id/children', (c) => respond(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = authenticatedActor(c);
    const parent = await deps.products.getSession(c.req.param('id'), currentActor);
    const revision = positiveInteger(body.expectedRevision, 'expectedRevision');
    const envelope = commandEnvelope(
      'uc.child-session.create',
      currentActor,
      readCommandId(c, body),
      [resource('project', parent.projectId), resource('session', parent.sessionId, revision)],
      { kind: 'resource-revision', value: String(revision) },
      commandInput(body, ['commandId', 'expectedRevision']),
    );
    const result = await deps.service.executeCommand(envelope, currentActor, source(currentActor));
    return c.json({ result }, 201);
  }));

  app.get('/sessions/:id/children/:childId', (c) => respond(c, async () => {
    return c.json({ child: await deps.service.readChild(c.req.param('id'), c.req.param('childId'), authenticatedActor(c)) });
  }));

  app.post('/sessions/:id/children/:childId/messages', (c) => respond(c, async () => {
    const body = await readOptionalJson(c);
    const session = await deps.service.messageChild({
      actor: authenticatedActor(c),
      commandId: readCommandId(c, body),
      parentSessionId: c.req.param('id'),
      childSessionId: c.req.param('childId'),
      expectedRevision: positiveInteger(body.expectedRevision, 'expectedRevision'),
      message: requireString(body.message, 'message'),
    });
    return c.json({ session });
  }));

  app.post('/sessions/:id/children/:childId/interrupt', (c) => respond(c, async () => {
    const body = await readOptionalJson(c);
    const session = await deps.service.interruptChild({
      actor: authenticatedActor(c),
      commandId: readCommandId(c, body),
      parentSessionId: c.req.param('id'),
      childSessionId: c.req.param('childId'),
      expectedRevision: positiveInteger(body.expectedRevision, 'expectedRevision'),
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    return c.json({ session });
  }));
}

export function createChildAgentContextLoader(input: {
  products: ProductDomainService;
  orchestration: OrchestrationService;
  runtime: CortxRuntime;
  service(): ChildAgentDomainService;
}) {
  return async ({ projectId, sessionId, actor: currentActor }: { projectId: string; sessionId: string; actor: PortableActorEnvelope }) => {
    const [project, session, toolProfiles] = await Promise.all([
      input.products.getProject(projectId, currentActor),
      input.products.getSession(sessionId, currentActor),
      input.runtime.listToolProfiles(),
    ]);
    let orchestration: Record<string, PortableJsonValue> = {};
    try {
      orchestration = await input.orchestration.executeQuery<Record<string, PortableJsonValue>>(
        queryEnvelope('uc.orchestration.session-context', currentActor, projectId, sessionId),
        currentActor,
        'http',
      );
    } catch {
      // Context remains useful when optional Goal/Plan state has not been created.
    }
    const tools = inventory(session, 'tools', 'runtime', 'trusted');
    const skills = inventory(session, 'skills', 'workspace', 'untrusted');
    const agentPreset = session.effectiveConfiguration.agentPreset;
    const unavailablePreset = session.effectiveConfiguration.unavailableAgentPreset;
    // Product presets are resource references, not proof of activation or execution authorization.
    const agents: PortableSessionContextInventoryItem[] = agentPreset
      ? [{ id: agentPreset.agent.id, label: agentPreset.presetId, source: 'plugin', trust: 'untrusted', reference: `${agentPreset.agent.plugin}/${agentPreset.agent.id}` }]
      : unavailablePreset ? [{ id: `unavailable-preset:${sessionId}`, label: 'Legacy Agent preset unavailable', source: 'project', trust: 'untrusted' }] : [];
    const plugins: PortableSessionContextInventoryItem[] = toolProfiles.map((profile) => ({
      id: profile.use,
      label: profile.name,
      source: 'plugin',
      trust: 'trusted',
      reference: profile.pluginId,
    }));
    return {
      branch: typeof project.defaults.branch === 'string' ? project.defaults.branch : undefined,
      goal: jsonRecord(orchestration.goal),
      plan: jsonRecord(orchestration.plan),
      tools,
      skills,
      agents,
      files: [],
      commands: input.service().actionCatalog().actions.map((action) => ({ id: action.useCaseId, source: 'server' as const, trust: 'trusted' as const })),
      prompts: session.childWork ? [{ id: `prompt:${session.sessionId}`, source: 'project' as const, trust: 'untrusted' as const, reference: session.sessionId }] : [],
      plugins,
      mcp: (await input.runtime.getPluginConnections(sessionId).catch(() => []))
        .filter(connection => connection.status === 'ready').map(connection => ({
          id: `${connection.installId}/${connection.resourceId}`, reference: connection.resourceId,
          source: 'mcp' as const, trust: 'trusted' as const,
        })),
      policy: { approval: 'authenticated-human-only' as const },
      recovery: { resumable: true },
    };
  };
}

function queryEnvelope(useCaseId: string, actor: PortableActorEnvelope, projectId: string, sessionId: string): PortableQueryEnvelope {
  return protocolQueryEnvelope(
    useCaseId,
    actor,
    [resource('project', projectId), resource('session', sessionId)],
    { sessionId },
  );
}

function inventory(
  session: Awaited<ReturnType<ProductDomainService['getSession']>>,
  key: string,
  source: PortableSessionContextInventoryItem['source'],
  trust: PortableSessionContextInventoryItem['trust'],
): PortableSessionContextInventoryItem[] {
  const value = session.effectiveConfiguration.sessionOverrides?.[key] ?? session.effectiveConfiguration.projectDefaults?.[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string').map((id) => ({ id, source, trust }))
    : [];
}

function source(actor: PortableActorEnvelope): 'http' | 'agent-tool' | 'automation' {
  if (actor.kind === 'automation') return 'automation';
  return actor.kind === 'human' ? 'http' : 'agent-tool';
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new ChildAgentDomainError('invalid_request', `${field} must be a positive integer`);
  return Number(value);
}

function jsonRecord(value: PortableJsonValue | undefined): Record<string, PortableJsonValue> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

async function respond(c: Context, handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof ChildAgentDomainError) {
      const status = error.code === 'forbidden' || error.code === 'profile_mismatch'
        ? 403
        : error.code === 'not_found'
          ? 404
          : error.code === 'command_conflict' || error.code === 'revision_conflict'
            ? 409
            : error.code.endsWith('_limit') || error.code.endsWith('_budget')
              ? 429
              : 400;
      return c.json({
        error: {
          kind: 'error',
          protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
          code: error.code,
          message: error.message,
          retryable: error.code === 'revision_conflict',
          details: error.details,
        },
      }, status as 400 | 403 | 404 | 409 | 429);
    }
    throw error;
  }
}
