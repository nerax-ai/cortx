import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  type PortableJsonValue,
  type PortableResourceReference,
} from '@cortx-ai/sdk';
import { WorkbenchDomainError, type ChangesDomainService, type ProductDomainService } from '@cortx-ai/runtime';
import { readOptionalJson, requireString } from '../http.js';
import {
  authenticatedActor,
  commandEnvelope,
  commandInput,
  queryEnvelope,
  readCommandId,
  resource,
} from '../middleware/protocol.js';
import { workbenchErrorResponse } from './workbench-routes.js';

export interface ChangesRouteDependencies {
  service: ChangesDomainService;
  products: ProductDomainService;
}

export const CHANGES_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/sessions/:id/git/status', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/git/branches', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/git/log', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/changes', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/review', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/git/stage', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/git/commit', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/git/publish', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/git/discard', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/git/reset', access: 'authenticated-owner' },
  { method: 'POST', path: '/action-proposals/:id/approve', access: 'authenticated-owner' },
] as const;

export function mountChangesRoutes(app: Hono, deps: ChangesRouteDependencies): void {
  app.get('/sessions/:id/git/status', (c) => sessionQuery(c, deps, 'uc.git.status', {}));
  app.get('/sessions/:id/git/branches', (c) => sessionQuery(c, deps, 'uc.git.branches', {}));
  app.get('/sessions/:id/git/log', (c) => sessionQuery(c, deps, 'uc.git.log', {
    ...(c.req.query('limit') ? { limit: positiveInteger(c.req.query('limit'), 'limit') } : {}),
  }));
  app.get('/sessions/:id/changes', (c) => sessionQuery(c, deps, 'uc.changes.diff', changeQuery(c)));
  app.get('/sessions/:id/review', (c) => sessionQuery(c, deps, 'uc.review.summary', changeQuery(c)));

  app.post('/sessions/:id/git/stage', (c) => sessionCommand(c, deps, 'uc.git.stage'));
  app.post('/sessions/:id/git/commit', (c) => sessionCommand(c, deps, 'uc.git.commit'));
  app.post('/sessions/:id/git/publish', (c) => sessionCommand(c, deps, 'uc.git.publish'));
  app.post('/sessions/:id/git/discard', (c) => sessionCommand(c, deps, 'uc.git.discard'));
  app.post('/sessions/:id/git/reset', (c) => sessionCommand(c, deps, 'uc.git.reset'));
  app.post('/action-proposals/:id/approve', (c) => respond(c, async () => {
    const body = await readOptionalJson(c);
    return deps.service.approveProposal(
      requireString(c.req.param('id'), 'proposalId'),
      requireString(body.expectedActionHash, 'expectedActionHash'),
      authenticatedActor(c),
      'http',
    );
  }));
}

function changeQuery(c: Context): Record<string, PortableJsonValue> {
  const kind = c.req.query('scope') ?? 'workspace';
  const scope = kind === 'turn'
    ? {
        kind,
        turnId: requireString(c.req.query('turnId'), 'turnId'),
        ...(c.req.query('sessionId') ? { sessionId: c.req.query('sessionId')! } : {}),
      }
    : { kind };
  if (!['workspace', 'session', 'turn'].includes(kind)) throw new WorkbenchDomainError('invalid_request', 'scope must be workspace, session or turn');
  return {
    scope,
    ...(c.req.query('path') ? { path: c.req.query('path')! } : {}),
    ...(c.req.query('base') ? { base: c.req.query('base')! } : {}),
    ...(c.req.query('staged') ? { staged: c.req.query('staged') === 'true' } : {}),
    ...(c.req.query('contextLines') ? { contextLines: positiveInteger(c.req.query('contextLines'), 'contextLines') } : {}),
    ...(c.req.query('limit') ? { limit: positiveInteger(c.req.query('limit'), 'limit') } : {}),
  } as Record<string, PortableJsonValue>;
}

async function sessionQuery(
  c: Context,
  deps: ChangesRouteDependencies,
  useCaseId: string,
  input: Record<string, PortableJsonValue>,
): Promise<Response> {
  return respond(c, async () => {
    const currentActor = authenticatedActor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    return deps.service.executeQuery(queryEnvelope(useCaseId, currentActor, projectSessionScopes(session.projectId, session.sessionId), input), currentActor, 'http');
  });
}

async function sessionCommand(
  c: Context,
  deps: ChangesRouteDependencies,
  useCaseId: string,
): Promise<Response> {
  return respond(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = authenticatedActor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    const commandId = readCommandId(c, body);
    const input = commandInput(body, ['commandId', 'projectId']);
    return deps.service.executeCommand(commandEnvelope(
      useCaseId,
      currentActor,
      commandId,
      projectSessionScopes(session.projectId, session.sessionId),
      { kind: 'runtime-incarnation', value: 'changes-domain' },
      input,
    ), currentActor, 'http');
  });
}

function projectSessionScopes(projectId: string, sessionId: string): PortableResourceReference[] {
  return [resource('project', projectId), resource('session', sessionId)];
}

async function respond(c: Context, handler: () => unknown | Promise<unknown>): Promise<Response> {
  try {
    return c.json(await handler());
  } catch (error) {
    const mapped = workbenchErrorResponse(error);
    return c.json({ error: mapped.error }, mapped.status);
  }
}

function positiveInteger(value: string | undefined, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new WorkbenchDomainError('invalid_request', `${field} must be a positive integer`);
  return parsed;
}
