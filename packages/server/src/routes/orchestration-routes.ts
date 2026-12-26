import type { Context } from 'hono';
import { Hono } from 'hono';
import { PORTABLE_ENVELOPE_PROTOCOL_VERSION, type PortableActorEnvelope, type PortableJsonValue, type PortableQueryEnvelope, type PortableResourceReference } from '@cortx-ai/sdk';
import { isRuntimeError, OrchestrationDomainError, ProductDomainError, type OrchestrationService, type ProductDomainService } from '@cortx-ai/runtime';
import { readOptionalJson, requireString } from '../http.js';
import {
  authenticatedActor,
  commandEnvelope as protocolCommandEnvelope,
  commandInput as protocolCommandInput,
  queryEnvelope as protocolQueryEnvelope,
  readCommandId,
  resource,
} from '../middleware/protocol.js';
import { productErrorResponse } from './product-routes.js';

export interface OrchestrationRouteDependencies {
  service: OrchestrationService;
  products: ProductDomainService;
  serverProfileId: string;
}

export const ORCHESTRATION_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/sessions/:id/orchestration', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/goals', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/goals/:goalId/complete', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/goals/:goalId/clear', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/plans', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/plans/:planId/request-revision', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/plans/:planId/approve', access: 'authenticated-human-owner' },
  { method: 'POST', path: '/sessions/:id/plans/:planId/steps/:stepId', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/plans/:planId/steps/:stepId/retry', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/plans/:planId/complete', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/todos', access: 'authenticated-owner' },
  { method: 'GET', path: '/templates', access: 'authenticated-owner' },
  { method: 'POST', path: '/templates', access: 'authenticated-owner' },
  { method: 'POST', path: '/templates/:templateId/update', access: 'authenticated-owner' },
  { method: 'POST', path: '/templates/:templateId/apply', access: 'authenticated-owner' },
  { method: 'GET', path: '/workflows', access: 'authenticated-owner' },
  { method: 'POST', path: '/workflows', access: 'authenticated-owner' },
  { method: 'POST', path: '/workflows/:workflowId/update', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workflow-runs', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workflow-runs/:workflowRunId/advance', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workflow-runs/:workflowRunId/control', access: 'authenticated-owner' },
  { method: 'GET', path: '/projects/:projectId/automations', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:projectId/automations', access: 'authenticated-human-owner' },
  { method: 'POST', path: '/projects/:projectId/automations/:automationId/update', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:projectId/automations/:automationId/activate', access: 'authenticated-human-owner' },
  { method: 'POST', path: '/projects/:projectId/automations/:automationId/pause', access: 'authenticated-human-owner' },
  { method: 'POST', path: '/projects/:projectId/automations/:automationId/run-now', access: 'authenticated-human-owner' },
  { method: 'POST', path: '/projects/:projectId/automations/:automationId/resume', access: 'authenticated-human-owner' },
] as const;

export function mountOrchestrationRoutes(app: Hono, deps: OrchestrationRouteDependencies): void {
  app.get('/sessions/:id/orchestration', (c) => sessionQuery(c, deps, 'uc.orchestration.session-context', { sessionId: c.req.param('id') }, 'context'));
  app.post('/sessions/:id/goals', (c) => sessionCommand(c, deps, 'uc.goal.put', {}, 'goal', 201));
  app.post('/sessions/:id/goals/:goalId/complete', (c) => sessionCommand(c, deps, 'uc.goal.complete', { goalId: c.req.param('goalId') }, 'goal'));
  app.post('/sessions/:id/goals/:goalId/clear', (c) => sessionCommand(c, deps, 'uc.goal.clear', { goalId: c.req.param('goalId') }, 'goal'));
  app.post('/sessions/:id/plans', (c) => sessionCommand(c, deps, 'uc.plan.put', {}, 'plan', 201));
  app.post('/sessions/:id/plans/:planId/request-revision', (c) => sessionCommand(c, deps, 'uc.plan.review.request-revision', { planId: c.req.param('planId') }, 'plan'));
  app.post('/sessions/:id/plans/:planId/approve', (c) => sessionCommand(c, deps, 'uc.plan.review.approve', { planId: c.req.param('planId') }, 'plan'));
  app.post('/sessions/:id/plans/:planId/steps/:stepId', (c) => sessionCommand(c, deps, 'uc.plan.step.update', { planId: c.req.param('planId'), stepId: c.req.param('stepId') }, 'plan'));
  app.post('/sessions/:id/plans/:planId/steps/:stepId/retry', (c) => sessionCommand(c, deps, 'uc.plan.step.retry', { planId: c.req.param('planId'), stepId: c.req.param('stepId') }, 'plan'));
  app.post('/sessions/:id/plans/:planId/complete', (c) => sessionCommand(c, deps, 'uc.plan.complete', { planId: c.req.param('planId') }, 'plan'));
  app.post('/sessions/:id/todos', (c) => sessionCommand(c, deps, 'uc.todo.put', {}, 'todo', 201));

  app.get('/templates', (c) => query(c, deps, 'uc.template.list', projectScopes(c.req.query('projectId')), compact({ projectId: c.req.query('projectId'), query: c.req.query('q') })));
  app.post('/templates', (c) => command(c, deps, 'uc.template.create', async (body) => scopeFromBody(body), {}, 'template', 201));
  app.post('/templates/:templateId/update', (c) => command(c, deps, 'uc.template.update', async (body) => [revisionResource('template', c.req.param('templateId'), body.expectedRevision)], { templateId: c.req.param('templateId') }, 'template'));
  app.post('/templates/:templateId/apply', (c) => command(c, deps, 'uc.template.apply', async (body) => [resource('project', requireString(body.projectId, 'projectId')), revisionResource('template', c.req.param('templateId'), body.expectedRevision)], { templateId: c.req.param('templateId') }, 'application', 201));

  app.get('/workflows', (c) => query(c, deps, 'uc.workflow.list', projectScopes(c.req.query('projectId')), compact({ projectId: c.req.query('projectId') })));
  app.post('/workflows', (c) => command(c, deps, 'uc.workflow.create', async (body) => scopeFromBody(body), {}, 'workflow', 201));
  app.post('/workflows/:workflowId/update', (c) => command(c, deps, 'uc.workflow.update', async (body) => [revisionResource('workflow', c.req.param('workflowId'), body.expectedRevision)], { workflowId: c.req.param('workflowId') }, 'workflow'));
  app.post('/sessions/:id/workflow-runs', (c) => sessionCommand(c, deps, 'uc.workflow.run.start', {}, 'workflowRun', 201, (body) => [revisionResource('workflow', requireString(body.workflowId, 'workflowId'), body.expectedRevision)]));
  app.post('/sessions/:id/workflow-runs/:workflowRunId/advance', (c) => sessionCommand(c, deps, 'uc.workflow.run.advance', { workflowRunId: c.req.param('workflowRunId') }, 'workflowRun', 200, (body) => [revisionResource('workflow-run', c.req.param('workflowRunId'), body.expectedRevision)]));
  app.post('/sessions/:id/workflow-runs/:workflowRunId/control', (c) => sessionCommand(c, deps, 'uc.workflow.run.control', { workflowRunId: c.req.param('workflowRunId') }, 'workflowRun', 200, (body) => [revisionResource('workflow-run', c.req.param('workflowRunId'), body.expectedRevision)]));

  app.get('/projects/:projectId/automations', (c) => query(c, deps, 'uc.automation.list', [resource('project', c.req.param('projectId'))], { projectId: c.req.param('projectId') }));
  app.post('/projects/:projectId/automations', (c) => projectCommand(c, deps, 'uc.automation.create', {}, 'automation', 201));
  app.post('/projects/:projectId/automations/:automationId/update', (c) => projectCommand(c, deps, 'uc.automation.update', { automationId: c.req.param('automationId') }, 'automation', 200, (body) => [revisionResource('automation', c.req.param('automationId'), body.expectedRevision)]));
  app.post('/projects/:projectId/automations/:automationId/activate', (c) => projectCommand(c, deps, 'uc.automation.activate', { automationId: c.req.param('automationId') }, 'automation', 200, (body) => [revisionResource('automation', c.req.param('automationId'), body.expectedRevision)]));
  app.post('/projects/:projectId/automations/:automationId/pause', (c) => projectCommand(c, deps, 'uc.automation.pause', { automationId: c.req.param('automationId') }, 'automation', 200, (body) => [revisionResource('automation', c.req.param('automationId'), body.expectedRevision)]));
  app.post('/projects/:projectId/automations/:automationId/run-now', (c) => projectCommand(c, deps, 'uc.automation.run-now', { automationId: c.req.param('automationId') }, 'automation', 200, (body) => [revisionResource('automation', c.req.param('automationId'), body.expectedRevision)]));
  app.post('/projects/:projectId/automations/:automationId/resume', (c) => projectCommand(c, deps, 'uc.automation.resume', { automationId: c.req.param('automationId') }, 'automation', 200, (body) => [revisionResource('automation', c.req.param('automationId'), body.expectedRevision)]));
}

async function sessionQuery(c: Context, deps: OrchestrationRouteDependencies, useCaseId: string, input: Record<string, PortableJsonValue>, resultKey: string) {
  return respond(c, async () => {
    const currentActor = actor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    assertServerProfile(session.profileId, deps.serverProfileId);
    const result = await deps.service.executeQuery(queryEnvelope(useCaseId, currentActor, [resource('project', session.projectId), resource('session', session.sessionId)], input), currentActor, 'http');
    return c.json({ [resultKey]: result });
  });
}

async function sessionCommand(c: Context, deps: OrchestrationRouteDependencies, useCaseId: string, fixed: Record<string, PortableJsonValue>, resultKey: string, status = 200, extraScopes?: (body: Record<string, unknown>) => PortableResourceReference[]) {
  return respond(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = actor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    assertServerProfile(session.profileId, deps.serverProfileId);
    const scopes = [resource('project', session.projectId), resource('session', session.sessionId), ...(extraScopes?.(body) ?? resourceScopes(fixed, body))];
    const result = await deps.service.executeCommand(commandEnvelope(useCaseId, currentActor, commandId(c, body), scopes, { ...commandInput(body), sessionId: session.sessionId, ...fixed }), currentActor, 'http');
    return c.json({ [resultKey]: result }, status as 200 | 201);
  });
}

async function projectCommand(c: Context, deps: OrchestrationRouteDependencies, useCaseId: string, fixed: Record<string, PortableJsonValue>, resultKey: string, status = 200, extraScopes?: (body: Record<string, unknown>) => PortableResourceReference[]) {
  return respond(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = actor(c);
    const projectId = requireString(c.req.param('projectId'), 'projectId');
    const project = await deps.products.getProject(projectId, currentActor);
    assertServerProfile(project.profileId, deps.serverProfileId);
    const scopes = [resource('project', projectId), ...(extraScopes?.(body) ?? [])];
    const result = await deps.service.executeCommand(commandEnvelope(useCaseId, currentActor, commandId(c, body), scopes, { ...commandInput(body), projectId, ...fixed }), currentActor, 'http');
    return c.json({ [resultKey]: result }, status as 200 | 201);
  });
}

async function command(c: Context, deps: OrchestrationRouteDependencies, useCaseId: string, scopes: (body: Record<string, unknown>) => Promise<PortableResourceReference[]>, fixed: Record<string, PortableJsonValue>, resultKey: string, status = 200) {
  return respond(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = actor(c);
    const result = await deps.service.executeCommand(commandEnvelope(useCaseId, currentActor, commandId(c, body), await scopes(body), { ...commandInput(body), ...fixed }), currentActor, 'http');
    return c.json({ [resultKey]: result }, status as 200 | 201);
  });
}

async function query(c: Context, deps: OrchestrationRouteDependencies, useCaseId: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>) {
  return respond(c, async () => {
    const currentActor = actor(c);
    return c.json(await deps.service.executeQuery(queryEnvelope(useCaseId, currentActor, scopes, input), currentActor, 'http'));
  });
}

function queryEnvelope(useCaseId: string, currentActor: PortableActorEnvelope, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): PortableQueryEnvelope {
  return protocolQueryEnvelope(useCaseId, currentActor, scopes, input);
}
function commandEnvelope(useCaseId: string, currentActor: PortableActorEnvelope, id: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>) {
  const revision = input.expectedRevision;
  return protocolCommandEnvelope(
    useCaseId,
    currentActor,
    id,
    scopes,
    typeof revision === 'number'
      ? { kind: 'resource-revision', value: String(revision) }
      : { kind: 'runtime-incarnation', value: 'orchestration-domain' },
    input,
  );
}
function actor(c: Context): PortableActorEnvelope { return authenticatedActor(c); }
function commandId(c: Context, body: Record<string, unknown>) { return readCommandId(c, body); }
function commandInput(body: Record<string, unknown>): Record<string, PortableJsonValue> { return protocolCommandInput(body); }
function revisionResource(type: string, id: string, revision: unknown): PortableResourceReference { if (!Number.isSafeInteger(revision) || Number(revision) < 1) throw new OrchestrationDomainError('invalid_request', 'expectedRevision is required'); return { type, id, revision: String(revision) }; }
function projectScopes(projectId: string | undefined): PortableResourceReference[] { return projectId ? [resource('project', projectId)] : []; }
function scopeFromBody(body: Record<string, unknown>): PortableResourceReference[] { const scope = body.scope; if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new OrchestrationDomainError('invalid_request', 'scope is required'); const record = scope as Record<string, unknown>; return record.kind === 'project' ? [resource('project', requireString(record.projectId, 'scope.projectId'))] : []; }
function resourceScopes(fixed: Record<string, PortableJsonValue>, body: Record<string, unknown>): PortableResourceReference[] { return Object.entries(fixed).filter(([key]) => key.endsWith('Id') && key !== 'sessionId').map(([key, value]) => revisionResource(key.slice(0, -2).replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`), String(value), body.expectedRevision)); }
function compact(value: Record<string, PortableJsonValue | undefined>): Record<string, PortableJsonValue> { return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined)) as Record<string, PortableJsonValue>; }
function assertServerProfile(actual: string, expected: string): void { if (actual !== expected) throw new OrchestrationDomainError('forbidden', 'Orchestration resource is outside the current Server profile'); }

async function respond(c: Context, handler: () => Promise<Response>): Promise<Response> {
  try { return await handler(); }
  catch (error) {
    if (error instanceof ProductDomainError || isRuntimeError(error)) {
      const mapped = productErrorResponse(error);
      return c.json({ error: mapped.error }, mapped.status);
    }
    if (error instanceof OrchestrationDomainError) {
      const status = error.code === 'forbidden' ? 403 : error.code === 'not_found' ? 404 : error.code === 'revision_conflict' || error.code === 'command_conflict' ? 409 : 400;
      return c.json({ error: { kind: 'error', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: error.code, message: error.message, retryable: error.code === 'revision_conflict', details: error.details } }, status);
    }
    throw error;
  }
}
