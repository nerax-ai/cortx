import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  BrowserPreviewPolicyError,
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableJsonValue,
  type PortableResourceReference,
} from '@cortx-ai/sdk';
import {
  BrowserPreviewDomainError,
  RuntimeError,
  type BrowserPreviewDomainService,
  type ProcessDomainService,
  type ProductDomainService,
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
import { workbenchErrorResponse } from './workbench-routes.js';

export interface OperationRouteDependencies {
  processes: ProcessDomainService;
  browser: BrowserPreviewDomainService;
  products: ProductDomainService;
  serverProfileId: string;
  browserPreviewOrigin: string;
}

export const OPERATION_ENDPOINT_POLICIES = [
  { method: 'POST', path: '/sessions/:id/processes', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/operations', access: 'authenticated-owner' },
  { method: 'GET', path: '/sessions/:id/operations/:operationId', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/operations/:operationId/background', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/operations/:operationId/input', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/operations/:operationId/cancel', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/operations/:operationId/retry', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/browser-previews', access: 'authenticated-owner' },
  { method: 'GET', path: 'https://<previewId>.<browser-preview-origin>/*', access: 'scoped-preview-token' },
  { method: 'HEAD', path: 'https://<previewId>.<browser-preview-origin>/*', access: 'scoped-preview-token' },
] as const;

export function mountOperationRoutes(app: Hono, deps: OperationRouteDependencies): void {
  app.post('/sessions/:id/processes', (c) => sessionCommand(c, deps, 'uc.process.start'));
  app.get('/sessions/:id/operations', (c) => sessionQuery(c, deps, 'uc.process.list', compact({
    cursor: c.req.query('cursor'),
    limit: queryInteger(c.req.query('limit'), 'limit', false),
  })));
  app.get('/sessions/:id/operations/:operationId', (c) => operationQuery(c, deps, 'uc.process.read', compact({
    after: queryInteger(c.req.query('after'), 'after', true),
    generation: queryInteger(c.req.query('generation'), 'generation', false),
    limit: queryInteger(c.req.query('limit'), 'limit', false),
  })));
  for (const action of ['background', 'input', 'cancel', 'retry'] as const) {
    app.post(`/sessions/:id/operations/:operationId/${action}`, (c) => operationCommand(c, deps, `uc.process.${action}`));
  }
  app.post('/sessions/:id/browser-previews', (c) => createBrowserPreview(c, deps));
  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    const scope = browserPreviewRequestScope(c.req.url, deps.browserPreviewOrigin);
    return scope ? proxyBrowserPreview(c, deps, scope) : next();
  });
}

export function isBrowserPreviewProxyRequest(rawUrl: string, browserPreviewOrigin: string): boolean {
  return browserPreviewRequestScope(rawUrl, browserPreviewOrigin) !== undefined;
}

export function browserPreviewRequestScope(
  rawUrl: string,
  browserPreviewOrigin: string,
): { previewId: string; path: string } | undefined {
  const request = new URL(rawUrl);
  const base = new URL(browserPreviewOrigin);
  if (request.protocol !== base.protocol || request.port !== base.port) return undefined;
  const suffix = `.${base.hostname}`;
  if (!request.hostname.endsWith(suffix)) return undefined;
  const previewId = request.hostname.slice(0, -suffix.length);
  if (!previewId || previewId.includes('.') || !/^[a-z0-9_-]+$/i.test(previewId)) return undefined;
  return { previewId, path: `${request.pathname}${request.search}` };
}

async function sessionQuery(c: Context, deps: OperationRouteDependencies, useCaseId: string, input: Record<string, PortableJsonValue>) {
  return respond(c, async () => {
    const currentActor = authenticatedActor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    return deps.processes.executeQuery(queryEnvelope(useCaseId, currentActor, scopes(session.projectId, session.sessionId), input), currentActor, 'http');
  });
}

async function operationQuery(c: Context, deps: OperationRouteDependencies, useCaseId: string, input: Record<string, PortableJsonValue>) {
  return respond(c, async () => {
    const currentActor = authenticatedActor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    return deps.processes.executeQuery(queryEnvelope(useCaseId, currentActor, operationScopes(session.projectId, session.sessionId, requireString(c.req.param('operationId'), 'operationId')), input), currentActor, 'http');
  });
}

async function sessionCommand(c: Context, deps: OperationRouteDependencies, useCaseId: string) {
  return respond(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = authenticatedActor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    return deps.processes.executeCommand(commandEnvelope(
      useCaseId,
      currentActor,
      readCommandId(c, body),
      scopes(session.projectId, session.sessionId),
      { kind: 'runtime-incarnation', value: 'process-domain' },
      commandInput(body),
    ), currentActor, 'http');
  });
}

async function operationCommand(c: Context, deps: OperationRouteDependencies, useCaseId: string) {
  return respond(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = authenticatedActor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    return deps.processes.executeCommand(commandEnvelope(
      useCaseId,
      currentActor,
      readCommandId(c, body),
      operationScopes(session.projectId, session.sessionId, requireString(c.req.param('operationId'), 'operationId')),
      { kind: 'runtime-incarnation', value: 'process-domain' },
      commandInput(body),
    ), currentActor, 'http');
  });
}

async function createBrowserPreview(c: Context, deps: OperationRouteDependencies) {
  return respond(c, async () => {
    const body = await readOptionalJson(c);
    const currentActor = authenticatedActor(c);
    const session = await deps.products.getSession(requireString(c.req.param('id'), 'sessionId'), currentActor);
    if (session.profileId !== deps.serverProfileId) throw new RuntimeError('permission_denied', 'Session is outside the current Server profile');
    return deps.browser.create({
      actor: currentActor,
      profileId: session.profileId,
      sessionId: session.sessionId,
      operationId: requireString(body.operationId, 'operationId'),
      url: requireString(body.url, 'url'),
      commandId: readCommandId(c, body),
      proxyBaseUrl: deps.browserPreviewOrigin,
    });
  });
}

async function proxyBrowserPreview(
  c: Context,
  deps: OperationRouteDependencies,
  scope: { previewId: string; path: string },
): Promise<Response> {
  try {
    const result = await deps.browser.fetchByToken(scope.previewId, {
      path: scope.path,
      method: c.req.method,
      headers: Object.fromEntries(new Headers(c.req.raw.headers)),
    });
    const headers = new Headers(result.headers);
    headers.set('Cache-Control', 'private, no-store');
    headers.set('X-Cortx-Content-Trust', 'untrusted');
    headers.set('X-Cortx-Frameable', String(result.frameable));
    return new Response(new Blob([result.body as Uint8Array<ArrayBuffer>]), { status: result.status, headers });
  } catch (error) {
    const mapped = operationErrorResponse(error);
    return c.json({ error: mapped.error }, mapped.status);
  }
}

function operationErrorResponse(error: unknown): ReturnType<typeof workbenchErrorResponse> {
  if (error instanceof BrowserPreviewPolicyError) {
    return { error: { kind: 'error', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: error.code, message: error.message, retryable: false }, status: error.code === 'invalid_url' ? 400 : 403 };
  }
  if (error instanceof BrowserPreviewDomainError) {
    const status = error.code === 'permission_denied' || error.code === 'blocked_navigation' ? 403 : error.code === 'expired' ? 410 : error.code === 'response_too_large' ? 413 : 400;
    return { error: { kind: 'error', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: error.code, message: error.message, retryable: error.code === 'expired' }, status };
  }
  return workbenchErrorResponse(error);
}

function scopes(projectId: string, sessionId: string): PortableResourceReference[] { return [resource('project', projectId), resource('session', sessionId)]; }
function operationScopes(projectId: string, sessionId: string, operationId: string): PortableResourceReference[] { return [...scopes(projectId, sessionId), resource('operation', operationId)]; }
function compact(value: Record<string, PortableJsonValue | undefined>) { return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined)) as Record<string, PortableJsonValue>; }
function queryInteger(value: string | undefined, field: string, allowZero: boolean): number | undefined { if (value === undefined) return undefined; const parsed = Number(value); if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1)) throw new RuntimeError('invalid_request', `${field} is invalid`); return parsed; }
async function respond(c: Context, handler: () => unknown | Promise<unknown>): Promise<Response> { try { return c.json(await handler()); } catch (error) { const mapped = operationErrorResponse(error); return c.json({ error: mapped.error }, mapped.status); } }
