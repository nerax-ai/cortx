import type { Context, Hono } from 'hono';
import {
  ProductDomainError,
  type ProductDomainService,
  RuntimeError,
  type CortxRuntime,
  type RuntimeSessionCreateRequest,
  type RuntimeSessionInfo,
  type RuntimeSessionUpdateRequest,
} from '@cortx-ai/runtime';
import {
  assertOptionalString,
  parseOptionalTimeout,
  readMessage,
  readOptionalJson,
  readRuntimeCommandOptions,
  requireString,
  respondJson,
} from '../http.js';
import { readForkPoint } from './fork-point.js';
import { authenticatedActor } from '../middleware/protocol.js';
import { getAuthPrincipal } from '../auth.js';

export interface SessionRouteDependencies {
  runtime: CortxRuntime;
  productDomain: Pick<ProductDomainService, 'getSession'>;
  authorizeSession(c: Context, sessionId: string): Promise<RuntimeSessionInfo>;
  listSessions(c: Context): Promise<RuntimeSessionInfo[]>;
  buildCreateRequest(c: Context, body: Record<string, unknown>): Promise<RuntimeSessionCreateRequest>;
  buildUpdateRequest(
    c: Context,
    session: RuntimeSessionInfo,
    body: Record<string, unknown>,
  ): Promise<RuntimeSessionUpdateRequest>;
  serializeSkill(skill: Awaited<ReturnType<CortxRuntime['listSessionSkills']>>[number]): unknown;
  serializeChild(child: ReturnType<CortxRuntime['getChildSession']>): unknown;
}

export const SESSION_ENDPOINT_POLICIES = [
  { method: 'POST', path: '/sessions', access: 'authenticated' },
  { method: 'GET', path: '/sessions', access: 'creator-or-admin' },
  { method: 'GET', path: '/sessions/:id', access: 'creator-or-admin' },
  { method: 'PATCH', path: '/sessions/:id', access: 'creator-or-admin' },
  { method: 'DELETE', path: '/sessions/:id', access: 'creator-or-admin' },
  { method: 'GET', path: '/sessions/:id/skills', access: 'creator-or-admin' },
  { method: 'GET', path: '/sessions/:id/sub-agent-runs', access: 'creator-or-admin' },
  { method: 'GET', path: '/sessions/:id/sub-agent-runs/:toolCallId', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/sub-agent-runs/:toolCallId/abort', access: 'creator-or-admin' },
  { method: 'GET', path: '/sessions/:id/sub-agent-runs/:toolCallId/wait', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/prompt', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/steer', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/follow-up', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/follow-up/:inputId/steer', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/follow-up/:inputId/cancel', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/fork-at', access: 'authenticated-owner' },
  { method: 'POST', path: '/sessions/:id/resume', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/abort', access: 'creator-or-admin' },
  { method: 'POST', path: '/sessions/:id/answer', access: 'authenticated-human-owner' },
] as const;

export function mountSessionRoutes(app: Hono, deps: SessionRouteDependencies): void {
  const { runtime } = deps;

  app.post('/sessions', async (c) => respondJson(c, async () => {
    const body = await readOptionalJson(c);
    const session = await runtime.createSession(await deps.buildCreateRequest(c, body));
    return { sessionId: session.id, session };
  }, 201));

  app.get('/sessions', async (c) => respondJson(c, async () => ({ sessions: await deps.listSessions(c) })));

  app.get('/sessions/:id', async (c) => respondJson(c, async () => ({
    session: await deps.authorizeSession(c, c.req.param('id')),
  })));

  app.patch('/sessions/:id', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    const current = await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    const session = await runtime.updateSession(
      id,
      await deps.buildUpdateRequest(c, current, body),
      readRuntimeCommandOptions(c, body),
    );
    return { session };
  }));

  app.get('/sessions/:id/skills', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    return { skills: (await runtime.listSessionSkills(id)).map(deps.serializeSkill) };
  }));

  app.get('/sessions/:id/sub-agent-runs', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    return { children: runtime.listChildSessions(id).map(deps.serializeChild) };
  }));

  app.get('/sessions/:id/sub-agent-runs/:toolCallId', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    return { child: deps.serializeChild(runtime.getChildSession(id, c.req.param('toolCallId'))) };
  }));

  app.post('/sessions/:id/sub-agent-runs/:toolCallId/abort', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    const reason = assertOptionalString(body.reason, 'reason') ?? 'Child aborted via Server';
    return { child: deps.serializeChild(await runtime.abortChild(id, c.req.param('toolCallId'), reason)) };
  }));

  app.get('/sessions/:id/sub-agent-runs/:toolCallId/wait', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const child = await runtime.waitForChild(
      id,
      c.req.param('toolCallId'),
      parseOptionalTimeout(c.req.query('timeoutMs')),
    );
    return { child: deps.serializeChild(child) };
  }));

  app.post('/sessions/:id/prompt', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    await runtime.prompt(id, readMessage(body), readRuntimeCommandOptions(c, body));
    return { ok: true, session: runtime.getSession(id) };
  }));

  app.post('/sessions/:id/steer', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    await runtime.steer(id, readMessage(body), readRuntimeCommandOptions(c, body));
    return { ok: true, session: runtime.getSession(id) };
  }));

  app.post('/sessions/:id/follow-up', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    const inputId = typeof body.inputId === 'string' && body.inputId.trim()
      ? body.inputId
      : typeof body.commandId === 'string' && body.commandId.trim()
        ? body.commandId
        : crypto.randomUUID();
    const admission = await runtime.followUp(
      id,
      readMessage(body),
      inputId,
      readRuntimeCommandOptions(c, body),
    );
    return { ok: true, admission, session: runtime.getSession(id) };
  }));

  app.post('/sessions/:id/follow-up/:inputId/steer', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    await runtime.promoteFollowUp(id, c.req.param('inputId'), readRuntimeCommandOptions(c, body));
    return { ok: true, session: runtime.getSession(id) };
  }));

  app.post('/sessions/:id/follow-up/:inputId/cancel', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    const cancelled = await runtime.cancelFollowUp(
      id,
      c.req.param('inputId'),
      readRuntimeCommandOptions(c, body),
    );
    if (!cancelled) {
      throw new RuntimeError('conflict', 'Follow-up is no longer cancellable', {
        inputId: c.req.param('inputId'),
      });
    }
    return { ok: true, session: runtime.getSession(id) };
  }));

  app.post('/sessions/:id/fork-at', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    const source = await deps.authorizeSession(c, id);
    if (!source.creatorPrincipalId || source.creatorPrincipalId !== getAuthPrincipal(c)?.id)
      throw new RuntimeError('permission_denied', 'Only the creator may fork a session');
    // An older preview must not bypass product revision checks after registration.
    try {
      await deps.productDomain.getSession(id, authenticatedActor(c));
      throw new RuntimeError('conflict', 'Refresh and use the Product session fork endpoint');
    } catch (error) {
      if (!(error instanceof ProductDomainError) || error.code !== 'session_not_found') throw error;
    }
    const body = await readOptionalJson(c);
    const session = await runtime.forkAt(id, readForkPoint(body.point), readRuntimeCommandOptions(c, body));
    return { sessionId: session.id, session };
  }, 201));

  app.post('/sessions/:id/resume', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    await runtime.resume(id, readRuntimeCommandOptions(c, body));
    return { ok: true, session: runtime.getSession(id) };
  }));

  app.post('/sessions/:id/abort', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    await runtime.abort(id, readRuntimeCommandOptions(c, body));
    return { ok: true, session: runtime.getSession(id) };
  }));

  app.post('/sessions/:id/answer', async (c) => respondJson(c, async () => {
    const principal = getAuthPrincipal(c);
    if (!principal || (principal.actorKind ?? 'human') !== 'human') {
      throw new RuntimeError('permission_denied', 'Only an authenticated human interaction channel may answer questions or approvals');
    }
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    const body = await readOptionalJson(c);
    if ('requestId' in body || 'answer' in body) {
      if ('toolCallId' in body || 'response' in body || 'expectedRequest' in body) throw new RuntimeError('invalid_request', 'Interaction and legacy answer fields cannot be mixed');
      const requestId = requireString(body.requestId, 'requestId');
      const answer = body.answer as import('@cortx-ai/sdk').InteractionAnswer;
      if (!answer || typeof answer !== 'object' ||
          (answer.status !== 'cancelled' && (answer.status !== 'answered' || (typeof answer.value !== 'string' && typeof answer.value !== 'boolean' && answer.value !== null)))) throw new RuntimeError('invalid_request', 'Invalid interaction answer');
      const answered = await runtime.answerInteraction(id, requestId, answer, readRuntimeCommandOptions(c, body));
      if (!answered) throw new RuntimeError('conflict', 'No current interaction accepts this answer', { requestId });
      return { ok: true, session: runtime.getSession(id) };
    }
    const toolCallId = requireString(body.toolCallId, 'toolCallId');
    const response = requireString(body.response, 'response');
    if (!body.expectedRequest || typeof body.expectedRequest !== 'object' || Array.isArray(body.expectedRequest)) {
      throw new RuntimeError('invalid_request', 'expectedRequest is required and must be the displayed pending request');
    }
    const answered = await runtime.answer(id, toolCallId, response, {
      ...readRuntimeCommandOptions(c, body),
      expectedRequest: body.expectedRequest as import('@cortx-ai/runtime').RuntimePendingInteraction,
    });
    if (!answered) {
      throw new RuntimeError('conflict', 'No current pending interaction matches toolCallId', { toolCallId });
    }
    return { ok: true, session: runtime.getSession(id) };
  }));

  app.delete('/sessions/:id', async (c) => respondJson(c, async () => {
    const id = c.req.param('id');
    await deps.authorizeSession(c, id);
    await runtime.deleteSession(id);
    return { ok: true };
  }));
}
