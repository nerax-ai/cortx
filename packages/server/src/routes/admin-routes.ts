import type { Context } from 'hono';
import type { Hono } from 'hono';
import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableAdminCommand,
  type PortableAdminScope,
} from '@cortx-ai/sdk';
import { AdminDomainError, isRuntimeError, type AdminDomainService } from '@cortx-ai/runtime';
import { readOptionalJson } from '../http.js';
import { authenticatedActor, readCommandId } from '../middleware/protocol.js';

export interface AdminRouteDependencies {
  service: AdminDomainService;
}

export const ADMIN_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/admin/actions', access: 'authenticated' },
  { method: 'GET', path: '/admin/profile', access: 'authenticated' },
  { method: 'GET', path: '/admin/inventory', access: 'authenticated' },
  { method: 'GET', path: '/admin/diagnostics', access: 'authenticated' },
  { method: 'GET', path: '/admin/operations/:operationId', access: 'authenticated' },
  { method: 'POST', path: '/admin/commands', access: 'capability-scoped' },
  { method: 'DELETE', path: '/admin/profile', access: 'authenticated-human-admin' },
] as const;

export function mountAdminRoutes(app: Hono, deps: AdminRouteDependencies): void {
  app.get('/admin/profile', (c) => respond(c, async () => c.json({ profile: deps.service.profile(authenticatedActor(c)) })));
  app.get('/admin/actions', (c) => respond(c, async () => c.json({ catalog: deps.service.actionCatalog() })));

  app.get('/admin/inventory', (c) => respond(c, async () => {
    return c.json({ inventory: await deps.service.inventory({ scope: scopeFromQuery(c) }, authenticatedActor(c)) });
  }));

  app.get('/admin/diagnostics', (c) => respond(c, async () => {
    return c.json({ diagnostics: await deps.service.diagnostics(authenticatedActor(c)) });
  }));

  app.get('/admin/operations/:operationId', (c) => respond(c, async () => {
    return c.json({ operation: await deps.service.operation(c.req.param('operationId'), authenticatedActor(c)) });
  }));

  app.post('/admin/commands', (c) => respond(c, async () => {
    const body = await readOptionalJson(c);
    if (!isRecord(body)) throw new AdminDomainError('invalid_request', 'Admin command body must be an object');
    const command: PortableAdminCommand = {
      commandId: readCommandId(c, body),
      expectedRevision: positiveInteger(body.expectedRevision, 'expectedRevision'),
      action: string(body.action, 'action') as PortableAdminCommand['action'],
      input: isRecord(body.input) ? body.input as PortableAdminCommand['input'] : invalidInput(),
    };
    return c.json({ result: await deps.service.execute(command, authenticatedActor(c)) });
  }));

  app.delete('/admin/profile', (c) => respond(c, async () => {
    await deps.service.deleteProfile(authenticatedActor(c));
    return c.json({ deleted: true });
  }));
}

function scopeFromQuery(c: Context): PortableAdminScope {
  const type = c.req.query('scope') ?? 'global';
  if (type === 'global') return { type: 'global' };
  if (type === 'project') return { type: 'project', projectId: string(c.req.query('projectId'), 'projectId') };
  if (type === 'session') {
    return {
      type: 'session',
      projectId: string(c.req.query('projectId'), 'projectId'),
      sessionId: string(c.req.query('sessionId'), 'sessionId'),
    };
  }
  throw new AdminDomainError('invalid_request', 'scope must be global, project, or session');
}

async function respond(c: Context, handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (isRuntimeError(error) && error.kind === 'invalid_request') {
      error = new AdminDomainError('invalid_request', error.message);
    }
    if (!(error instanceof AdminDomainError)) {
      return c.json({
        error: {
          kind: 'error',
          protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
          code: 'admin_internal_error',
          message: 'Administration request failed without exposing sensitive details',
          retryable: false,
        },
      }, 500);
    }
    const status = error.code === 'forbidden' || error.code === 'profile_mismatch'
      ? 403
      : error.code === 'not_found' || error.code === 'secret_not_found'
        ? 404
        : error.code === 'revision_conflict'
          ? 409
          : error.code === 'secret_custodian_unavailable'
            ? 503
            : 400;
    return c.json({
      error: {
        kind: 'error',
        protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
        code: error.code,
        message: error.message,
        retryable: error.code === 'revision_conflict' || error.code === 'operation_failed',
        details: error.details,
      },
    }, status as 400 | 403 | 404 | 409 | 503);
  }
}

function invalidInput(): never {
  throw new AdminDomainError('invalid_request', 'input must be an object');
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new AdminDomainError('invalid_request', `${field} must be a positive integer`);
  return Number(value);
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new AdminDomainError('invalid_request', `${field} must be a non-empty string`);
  return value.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
