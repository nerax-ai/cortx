import type { Context } from 'hono';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableResourceReference,
} from '@cortx-ai/sdk';
import {
  WorkbenchDomainError,
  type ProductDomainService,
  type WorkbenchDomainService,
} from '@cortx-ai/runtime';
import { readOptionalJson, requireString } from '../http.js';
import {
  authenticatedActor,
  commandEnvelope,
  commandInput,
  queryEnvelope,
  readCommandId,
  resource,
} from '../middleware/protocol.js';
import { productErrorResponse } from './product-routes.js';

export interface WorkbenchRouteDependencies {
  service: WorkbenchDomainService;
  products: ProductDomainService;
}

export const WORKBENCH_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/sessions/:id/workspace', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/workspace/preview', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/workspace/download', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workspace/create', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workspace/rename', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workspace/move', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workspace/upload', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workspace/save', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/workspace/trash', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/artifacts', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/artifacts', access: 'authenticated-owner' },
  { method: 'GET', path: '/artifacts/:id/preview', access: 'authenticated-owner' },
  { method: 'GET', path: '/artifacts/:id/download', access: 'authenticated-owner' },
  { method: 'GET', path: '/projects/:id/knowledge', access: 'authenticated-owner' },
  { method: 'GET', path: '/search', access: 'authenticated-owner' },
] as const;

export function mountWorkbenchRoutes(app: Hono, deps: WorkbenchRouteDependencies): void {
  app.get('/sessions/:id/workspace', (c) => sessionQuery(c, deps, 'uc.workspace.list', {
    path: c.req.query('path') ?? '',
    ...(c.req.query('cursor') ? { cursor: c.req.query('cursor')! } : {}),
    ...(c.req.query('limit') ? { limit: positiveInteger(c.req.query('limit'), 'limit') } : {}),
    ...(c.req.query('selectedPath') ? { selectedPath: c.req.query('selectedPath')! } : {}),
  }));
  app.get('/sessions/:id/workspace/preview', (c) => sessionQuery(c, deps, 'uc.workspace.preview', {
    path: requireString(c.req.query('path'), 'path'),
  }));
  app.get('/sessions/:id/workspace/download', (c) => sessionQuery(c, deps, 'uc.workspace.download', {
    path: requireString(c.req.query('path'), 'path'),
  }));

  app.post('/sessions/:id/workspace/create', (c) => sessionCommand(c, deps, 'uc.workspace.create'));
  app.post('/sessions/:id/workspace/rename', (c) => sessionCommand(c, deps, 'uc.workspace.rename'));
  app.post('/sessions/:id/workspace/move', (c) => sessionCommand(c, deps, 'uc.workspace.move'));
  app.post('/sessions/:id/workspace/upload', (c) => sessionCommand(c, deps, 'uc.workspace.upload'));
  app.post('/sessions/:id/workspace/save', (c) => sessionCommand(c, deps, 'uc.workspace.save'));
  app.post('/sessions/:id/workspace/trash', (c) => sessionCommand(c, deps, 'uc.workspace.trash'));

  app.get('/sessions/:id/artifacts', (c) => sessionQuery(c, deps, 'uc.artifact.list', {}));
  app.post('/sessions/:id/artifacts', (c) => sessionCommand(c, deps, 'uc.artifact.create'));

  app.get('/artifacts/:id/preview', (c) => respondWorkbenchJson(c, async () => {
    const currentActor = authenticatedActor(c);
    const result = await deps.service.executeQuery(queryEnvelope(
      'uc.artifact.preview',
      currentActor,
      [{ type: 'artifact', id: requireString(c.req.param('id'), 'artifactId') }],
      {},
    ), currentActor, 'http');
    c.header('Content-Security-Policy', "default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; sandbox");
    c.header('Cross-Origin-Resource-Policy', 'cross-origin');
    c.header('Cache-Control', 'private, no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return result;
  }));
  app.get('/artifacts/:id/download', (c) => respondWorkbenchJson(c, async () => {
    const currentActor = authenticatedActor(c);
    return deps.service.executeQuery(queryEnvelope(
      'uc.artifact.download',
      currentActor,
      [{ type: 'artifact', id: requireString(c.req.param('id'), 'artifactId') }],
      {},
    ), currentActor, 'http');
  }));

  app.get('/projects/:id/knowledge', (c) => respondWorkbenchJson(c, async () => {
    const currentActor = authenticatedActor(c);
    const projectId = requireString(c.req.param('id'), 'projectId');
    await deps.products.getProject(projectId, currentActor);
    const sessionId = requireString(c.req.query('sessionId'), 'sessionId');
    const session = await deps.products.getSession(sessionId, currentActor);
    if (session.projectId !== projectId) throw new WorkbenchDomainError('permission_denied', 'Session does not belong to the Project');
    return deps.service.executeQuery(queryEnvelope(
      'uc.knowledge.read', currentActor, projectSessionScopes(projectId, sessionId), {},
    ), currentActor, 'http');
  }));

  app.get('/search', (c) => respondWorkbenchJson(c, async () => {
    const currentActor = authenticatedActor(c);
    const scopes = c.req.query('scope')?.split(',').map((value) => value.trim()).filter(Boolean);
    return deps.service.executeQuery(queryEnvelope('uc.search.scoped', currentActor, [], {
      query: requireString(c.req.query('q'), 'q'),
      ...(c.req.query('projectId') ? { projectId: c.req.query('projectId')! } : {}),
      ...(c.req.query('sessionId') ? { sessionId: c.req.query('sessionId')! } : {}),
      ...(scopes?.length ? { scopes } : {}),
      ...(c.req.query('cursor') ? { cursor: c.req.query('cursor')! } : {}),
      ...(c.req.query('limit') ? { limit: positiveInteger(c.req.query('limit'), 'limit') } : {}),
    }), currentActor, 'http');
  }));
}

async function sessionQuery(
  c: Context,
  deps: WorkbenchRouteDependencies,
  useCaseId: string,
  input: Record<string, PortableJsonValue>,
): Promise<Response> {
  return respondWorkbenchJson(c, async () => {
    const currentActor = authenticatedActor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    return deps.service.executeQuery(queryEnvelope(
      useCaseId, currentActor, projectSessionScopes(session.projectId, session.sessionId), input,
    ), currentActor, 'http');
  });
}

async function sessionCommand(
  c: Context,
  deps: WorkbenchRouteDependencies,
  useCaseId: string,
): Promise<Response> {
  return respondWorkbenchJson(c, async () => {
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
      { kind: 'runtime-incarnation', value: 'workbench-domain' },
      input,
    ), currentActor, 'http');
  });
}

function projectSessionScopes(projectId: string, sessionId: string): PortableResourceReference[] {
  return [resource('project', projectId), resource('session', sessionId)];
}

async function respondWorkbenchJson(c: Context, handler: () => unknown | Promise<unknown>): Promise<Response> {
  try {
    return c.json(await handler());
  } catch (error) {
    const mapped = workbenchErrorResponse(error);
    return c.json({ error: mapped.error }, mapped.status);
  }
}

export function workbenchErrorResponse(error: unknown): { error: PortableErrorEnvelope; status: ContentfulStatusCode } {
  if (error instanceof WorkbenchDomainError) {
    const status = error.code === 'workspace_provider_error'
      ? 502
      : error.code === 'invalid_request'
      ? 400
      : error.code === 'permission_denied' || error.code === 'action_admission_denied'
        ? 403
        : error.code === 'artifact_not_found'
          ? 404
          : 409;
    return {
      error: {
        kind: 'error',
        protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(error.details ? { details: structuredClone(error.details) as Record<string, PortableJsonValue> } : {}),
      },
      status: status as ContentfulStatusCode,
    };
  }
  return productErrorResponse(error);
}

function positiveInteger(value: string | undefined, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new WorkbenchDomainError('invalid_request', `${field} must be a positive integer`);
  return parsed;
}
