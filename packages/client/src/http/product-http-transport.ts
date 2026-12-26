import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableQueryEnvelope,
} from '@cortx-ai/sdk/envelopes';
import type { PortableProtocolHandshake } from '@cortx-ai/sdk';
import type {
  PortableStreamHandlers,
  PortableStreamSubscription,
  PortableTransport,
  PortableTransportResult,
  PortableTransportSubscription,
} from '../transport/index.js';
import { authenticatedFetch, createHttpConnection, type FetchLike, type HttpConnection } from './http-client.js';
import { consumeSse } from './sse-reader.js';

export type ProductHttpRequest = (
  path: string,
  init?: RequestInit,
) => Promise<Response>;

export interface HttpProductTransportOptions {
  apiKey?: string;
  baseUrl?: string;
  fetch?: FetchLike;
  request?: ProductHttpRequest;
}

/**
 * React-free adapter from the portable ProductController envelopes to the
 * authenticated Product REST routes. It deliberately owns no Project/Session state.
 */
export class HttpProductTransport implements PortableTransport {
  readonly #connection: HttpConnection;
  readonly #request: ProductHttpRequest;
  readonly #subscriptions = new Set<AbortController>();
  #closed = false;

  constructor(options: HttpProductTransportOptions) {
    this.#connection = createHttpConnection(options.apiKey, options.baseUrl, options.fetch);
    this.#request = options.request ?? ((path, init) => authenticatedFetch(this.#connection, path, init));
  }

  get closed(): boolean {
    return this.#closed;
  }

  async handshake(request: { profileId: string; clientVersion: string }): Promise<PortableProtocolHandshake> {
    this.#assertOpen();
    const response = await this.#request('/protocol/handshake', withAuthorization({
      headers: {
        'x-cortx-protocol-version': String(PORTABLE_ENVELOPE_PROTOCOL_VERSION),
        'x-cortx-client-version': request.clientVersion,
        'x-cortx-profile-id': request.profileId,
      },
    }, this.#connection.apiKey));
    const body = await readJson(response);
    if (!response.ok) throw new HttpProductTransportError(serverError(body, response.status), response.status);
    if (!isRecord(body) || body.compatible !== true || body.protocolVersion !== PORTABLE_ENVELOPE_PROTOCOL_VERSION) {
      throw new HttpProductTransportError(typedError('incompatible_protocol', 'Server handshake is incompatible', false), 426);
    }
    return structuredClone(body) as unknown as PortableProtocolHandshake;
  }

  async query<TOutput>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<TOutput>> {
    const route = queryRoute(envelope);
    return this.#send<TOutput>(route.path, {}, route.resultKey);
  }

  async command<TOutput>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<TOutput>> {
    const route = commandRoute(envelope);
    return this.#send<TOutput>(route.path, {
      method: route.method ?? 'POST',
      body: JSON.stringify(route.body),
    }, route.resultKey);
  }

  subscribe<TEvent extends PortableJsonValue = PortableJsonValue>(
    request: PortableTransportSubscription,
    handlers: PortableStreamHandlers<TEvent>,
  ): PortableStreamSubscription {
    this.#assertOpen();
    const controller = new AbortController();
    this.#subscriptions.add(controller);
    const done = this.#stream(request, handlers, controller.signal).catch((error) => {
      if (!controller.signal.aborted) {
        handlers.onError?.(typedError(
          'client_transport_error',
          error instanceof Error ? error.message : String(error),
          true,
        ));
      }
    }).finally(() => this.#subscriptions.delete(controller));
    return {
      close() {
        controller.abort(new Error('Product projection subscription closed'));
      },
      done,
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const controller of this.#subscriptions) controller.abort(new Error('HTTP Product transport closed'));
    this.#subscriptions.clear();
  }

  async #stream<TEvent extends PortableJsonValue>(
    request: PortableTransportSubscription,
    handlers: PortableStreamHandlers<TEvent>,
    signal: AbortSignal,
  ): Promise<void> {
    let cursor = request.cursor;
    let baselineRequired = false;
    while (!signal.aborted) {
      try {
        const path = subscriptionRoute(request, cursor);
        const response = await this.#request(path, withAuthorization({
          headers: { Accept: 'text/event-stream' },
          signal,
        }, this.#connection.apiKey));
        if (signal.aborted) {
          await response.body?.cancel().catch(() => undefined);
          return;
        }
        if (!response.ok) {
          const body = await readJson(response);
          handlers.onError?.(serverError(body, response.status));
          baselineRequired = true;
          await reconnectDelay(signal);
          continue;
        }
        if (baselineRequired) {
          await response.body?.cancel().catch(() => undefined);
          handlers.onReset?.();
          return;
        }
        if (!response.body) throw new Error(`Projection route ${path} returned no response body`);
        const outcome = await consumeProjectionStream(response.body, handlers, signal, (next) => {
          cursor = next;
        });
        if (outcome === 'reset' || signal.aborted) return;
        baselineRequired = true;
      } catch (error) {
        if (signal.aborted) return;
        handlers.onError?.(typedError(
          'client_transport_error',
          error instanceof Error ? error.message : String(error),
          true,
        ));
        baselineRequired = true;
      }
      await reconnectDelay(signal);
    }
  }

  async #send<TOutput>(
    path: string,
    init: RequestInit,
    resultKey?: string,
  ): Promise<PortableTransportResult<TOutput>> {
    this.#assertOpen();
    try {
      const response = await this.#request(path, withAuthorization(init, this.#connection.apiKey));
      const body = await readJson(response);
      if (!response.ok) return { ok: false, error: serverError(body, response.status) };
      if (resultKey === undefined) return { ok: true, value: structuredClone(body) as TOutput };
      if (!isRecord(body) || !(resultKey in body)) {
        return {
          ok: false,
          error: typedError(
            'invalid_product_response',
            `Product route ${path} did not return ${resultKey}`,
            false,
          ),
        };
      }
      return { ok: true, value: structuredClone(body[resultKey]) as TOutput };
    } catch (error) {
      return {
        ok: false,
        error: typedError(
          'client_transport_error',
          error instanceof Error ? error.message : String(error),
          true,
        ),
      };
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('HTTP Product transport is closed');
  }
}

export class HttpProductTransportError extends Error {
  constructor(readonly error: PortableErrorEnvelope, readonly status: number) {
    super(error.message);
    this.name = 'HttpProductTransportError';
  }
}

interface ProductHttpRoute {
  path: string;
  resultKey?: string;
  method?: 'POST' | 'DELETE';
  body: Record<string, PortableJsonValue>;
}

function queryRoute(envelope: PortableQueryEnvelope): Omit<ProductHttpRoute, 'body'> {
  const input = recordInput(envelope.input, envelope.useCaseId);
  if (envelope.useCaseId === 'uc.admin.profile.read') return { path: '/admin/profile', resultKey: 'profile' };
  if (envelope.useCaseId === 'uc.admin.inventory.read') {
    return { path: withQuery('/admin/inventory', adminScopeQuery(input.scope)) , resultKey: 'inventory' };
  }
  if (envelope.useCaseId === 'uc.admin.action-catalog') return { path: '/admin/actions', resultKey: 'catalog' };
  if (envelope.useCaseId === 'uc.admin.diagnostics.read') return { path: '/admin/diagnostics', resultKey: 'diagnostics' };
  if (envelope.useCaseId === 'uc.admin.operation.read') {
    const operation = envelope.scopes.find((scope) => scope.type === 'operation');
    if (!operation) throw new Error('Admin Operation query requires an Operation scope');
    return { path: `/admin/operations/${encodeURIComponent(operation.id)}`, resultKey: 'operation' };
  }
  if (envelope.useCaseId === 'uc.product.projection') {
    return { path: '/product/projection', resultKey: 'projection' };
  }
  if (envelope.useCaseId === 'uc.session.projection') {
    return { path: `/product/sessions/${encodeURIComponent(inputId(input, 'sessionId'))}/projection`, resultKey: 'projection' };
  }
  if (envelope.useCaseId === 'uc.project.list') return { path: '/projects', resultKey: 'projects' };
  if (envelope.useCaseId === 'uc.project.read') {
    return { path: `/projects/${encodeURIComponent(inputId(input, 'projectId'))}`, resultKey: 'project' };
  }
  if (envelope.useCaseId === 'uc.session.list') {
    return { path: `/projects/${encodeURIComponent(inputId(input, 'projectId'))}/sessions`, resultKey: 'sessions' };
  }
  if (envelope.useCaseId === 'uc.session.read') {
    return { path: `/product/sessions/${encodeURIComponent(inputId(input, 'sessionId'))}`, resultKey: 'session' };
  }
  if (envelope.useCaseId === 'uc.child-session.list') {
    return { path: `/sessions/${encodeURIComponent(inputId(input, 'parentSessionId'))}/children`, resultKey: 'children' };
  }
  if (envelope.useCaseId === 'uc.child-session.context') {
    return { path: `/sessions/${encodeURIComponent(inputId(input, 'sessionId'))}/agent-context`, resultKey: 'context' };
  }
  if (envelope.useCaseId === 'uc.agent.action-catalog') {
    return { path: '/agent/actions', resultKey: 'catalog' };
  }
  const sessionId = envelope.scopes.find((scope) => scope.type === 'session')?.id;
  if (envelope.useCaseId === 'uc.orchestration.session-context' && sessionId) {
    return { path: `/sessions/${encodeURIComponent(sessionId)}/orchestration`, resultKey: 'context' };
  }
  if (envelope.useCaseId === 'uc.template.list') {
    return { path: withQuery('/templates', { projectId: input.projectId, q: input.query }) };
  }
  if (envelope.useCaseId === 'uc.workflow.list') {
    return { path: withQuery('/workflows', { projectId: input.projectId }) };
  }
  if (envelope.useCaseId === 'uc.automation.list') {
    return { path: `/projects/${encodeURIComponent(inputId(input, 'projectId'))}/automations` };
  }
  if (envelope.useCaseId === 'uc.workspace.list' && sessionId) {
    return { path: withQuery(`/sessions/${encodeURIComponent(sessionId)}/workspace`, input) };
  }
  if (envelope.useCaseId === 'uc.workspace.preview' && sessionId) {
    return { path: withQuery(`/sessions/${encodeURIComponent(sessionId)}/workspace/preview`, input) };
  }
  if (envelope.useCaseId === 'uc.workspace.download' && sessionId) {
    return { path: withQuery(`/sessions/${encodeURIComponent(sessionId)}/workspace/download`, input) };
  }
  if (envelope.useCaseId === 'uc.artifact.list' && sessionId) {
    return { path: `/sessions/${encodeURIComponent(sessionId)}/artifacts` };
  }
  const artifactId = envelope.scopes.find((scope) => scope.type === 'artifact')?.id;
  if (envelope.useCaseId === 'uc.artifact.preview' && artifactId) {
    return { path: `/artifacts/${encodeURIComponent(artifactId)}/preview` };
  }
  if (envelope.useCaseId === 'uc.artifact.download' && artifactId) {
    return { path: `/artifacts/${encodeURIComponent(artifactId)}/download` };
  }
  const projectId = envelope.scopes.find((scope) => scope.type === 'project')?.id;
  if (envelope.useCaseId === 'uc.knowledge.read' && projectId && sessionId) {
    return { path: withQuery(`/projects/${encodeURIComponent(projectId)}/knowledge`, { sessionId }) };
  }
  if (envelope.useCaseId === 'uc.search.scoped') {
    const { query, scopes, ...filters } = input;
    return {
      path: withQuery('/search', {
        ...filters,
        q: query,
        scope: Array.isArray(scopes) ? scopes.join(',') : undefined,
      }),
    };
  }
  if (envelope.useCaseId === 'uc.git.status' && sessionId) return { path: `/sessions/${encodeURIComponent(sessionId)}/git/status` };
  if (envelope.useCaseId === 'uc.git.branches' && sessionId) return { path: `/sessions/${encodeURIComponent(sessionId)}/git/branches` };
  if (envelope.useCaseId === 'uc.git.log' && sessionId) return { path: withQuery(`/sessions/${encodeURIComponent(sessionId)}/git/log`, input) };
  if ((envelope.useCaseId === 'uc.changes.diff' || envelope.useCaseId === 'uc.review.summary') && sessionId) {
    const scope = isRecord(input.scope) ? input.scope : {};
    const { scope: _scope, ...filters } = input;
    return {
      path: withQuery(`/sessions/${encodeURIComponent(sessionId)}/${envelope.useCaseId === 'uc.changes.diff' ? 'changes' : 'review'}`, {
        ...filters,
        scope: typeof scope.kind === 'string' ? scope.kind : 'workspace',
        turnId: typeof scope.turnId === 'string' ? scope.turnId : undefined,
        sessionId: typeof scope.sessionId === 'string' ? scope.sessionId : undefined,
      }),
    };
  }
  if (envelope.useCaseId === 'uc.process.list' && sessionId) {
    return { path: withQuery(`/sessions/${encodeURIComponent(sessionId)}/operations`, input) };
  }
  const operationId = envelope.scopes.find((scope) => scope.type === 'operation')?.id;
  if (envelope.useCaseId === 'uc.process.read' && sessionId && operationId) {
    return { path: withQuery(`/sessions/${encodeURIComponent(sessionId)}/operations/${encodeURIComponent(operationId)}`, input) };
  }
  throw new Error(`Unsupported Product query: ${envelope.useCaseId}`);
}

function subscriptionRoute(request: PortableTransportSubscription, cursor: string | undefined): string {
  const query = cursor ? `?after=${encodeURIComponent(cursor)}` : '';
  if (request.useCaseId === 'uc.product.feed') return `/product/feed${query}`;
  if (request.useCaseId === 'uc.session.feed') {
    const session = request.scopes.find((scope) => scope.type === 'session');
    if (!session) throw new Error('Session projection subscription requires a Session scope');
    return `/product/sessions/${encodeURIComponent(session.id)}/feed${query}`;
  }
  throw new Error(`Unsupported Product subscription: ${request.useCaseId}`);
}

async function consumeProjectionStream<TEvent extends PortableJsonValue>(
  body: ReadableStream<Uint8Array>,
  handlers: PortableStreamHandlers<TEvent>,
  signal: AbortSignal,
  setCursor: (cursor: string) => void,
): Promise<'ended' | 'reset'> {
  let outcome: 'ended' | 'reset' = 'ended';
  await consumeSse(body, (data) => {
    if (!data) return;
    const value = JSON.parse(data) as Record<string, unknown>;
    if (value.type === 'reset-required') {
      const cursor = typeof value.currentCursor === 'string' ? value.currentCursor : undefined;
      handlers.onReset?.(cursor);
      outcome = 'reset';
      return false;
    }
    if (value.type === 'projection-commit') {
      if (typeof value.cursor === 'string') setCursor(value.cursor);
      handlers.onEvent(value as TEvent);
    }
  }, signal);
  return outcome;
}

function reconnectDelay(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, 500);
    const onAbort = () => done();
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function withAuthorization(init: RequestInit, apiKey: string): RequestInit {
  const headers = new Headers(init.headers);
  if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return { ...init, headers };
}

function commandRoute(envelope: PortableCommandEnvelope): ProductHttpRoute {
  const input = recordInput(envelope.input, envelope.useCaseId);
  const body = { commandId: envelope.commandId, ...input };
  if (envelope.useCaseId.startsWith('uc.admin.')) {
    const action = envelope.useCaseId.slice('uc.admin.'.length);
    if (![
      'provider.configure', 'provider.validate', 'provider.secret.rotate', 'provider.secret.revoke',
      'capability.upsert', 'capability.enable', 'capability.disable', 'capability.delete',
      'plugin.lifecycle', 'setting.set', 'setting.reset',
    ].includes(action)) throw new Error(`Unsupported Admin command: ${envelope.useCaseId}`);
    const expectedRevision = Number(envelope.expected.value);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error(`${envelope.useCaseId} requires a positive Server profile revision`);
    }
    return {
      path: '/admin/commands',
      resultKey: 'result',
      body: { commandId: envelope.commandId, expectedRevision, action, input },
    };
  }
  if (envelope.useCaseId === 'uc.project.create') {
    return { path: '/projects', resultKey: 'project', body };
  }
  if (envelope.useCaseId === 'uc.session.register') {
    const projectId = inputId(input, 'projectId');
    return {
      path: `/projects/${encodeURIComponent(projectId)}/sessions`,
      resultKey: 'session',
      body: { ...body, expectedProjectRevision: expectedRevision(envelope, 'project') },
    };
  }
  if (envelope.useCaseId === 'uc.child-session.create') {
    const parentSessionId = scopeId(envelope, 'session');
    return {
      path: `/sessions/${encodeURIComponent(parentSessionId)}/children`,
      resultKey: 'result',
      body: { ...body, expectedRevision: expectedRevision(envelope, 'session') },
    };
  }
  if (envelope.useCaseId === 'uc.child-session.message' || envelope.useCaseId === 'uc.child-session.interrupt') {
    const parentSessionId = inputId(input, 'parentSessionId');
    const childSessionId = inputId(input, 'childSessionId');
    const action = envelope.useCaseId.endsWith('.message') ? 'messages' : 'interrupt';
    return {
      path: `/sessions/${encodeURIComponent(parentSessionId)}/children/${encodeURIComponent(childSessionId)}/${action}`,
      resultKey: 'session',
      body: { ...body, expectedRevision: expectedRevision(envelope, 'session') },
    };
  }

  const projectAction = projectCommandAction(envelope.useCaseId);
  if (projectAction) {
    return {
      path: `/projects/${encodeURIComponent(scopeId(envelope, 'project'))}/${projectAction}`,
      resultKey: 'project',
      body: { ...body, expectedRevision: expectedRevision(envelope, 'project') },
    };
  }

  const sessionAction = sessionCommandAction(envelope.useCaseId);
  if (sessionAction !== undefined) {
    const base = `/product/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}`;
    return {
      path: sessionAction ? `${base}/${sessionAction}` : base,
      resultKey: 'session',
      method: envelope.useCaseId === 'uc.session.remove' ? 'DELETE' : 'POST',
      body: { ...body, expectedRevision: expectedRevision(envelope, 'session') },
    };
  }
  const workspaceAction = workspaceCommandAction(envelope.useCaseId);
  if (workspaceAction) {
    return {
      path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/workspace/${workspaceAction}`,
      body,
    };
  }
  if (envelope.useCaseId === 'uc.artifact.create') {
    return {
      path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/artifacts`,
      body,
    };
  }
  const gitAction = gitCommandAction(envelope.useCaseId);
  if (gitAction) {
    return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/git/${gitAction}`, body };
  }
  if (envelope.useCaseId === 'uc.git.proposal.approve') {
    const proposalId = inputId(input, 'proposalId');
    return {
      path: `/action-proposals/${encodeURIComponent(proposalId)}/approve`,
      body: { commandId: envelope.commandId, expectedActionHash: inputId(input, 'expectedActionHash') },
    };
  }
  if (envelope.useCaseId === 'uc.process.start') {
    return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/processes`, body };
  }
  const processAction = processCommandAction(envelope.useCaseId);
  if (processAction) {
    return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/operations/${encodeURIComponent(scopeId(envelope, 'operation'))}/${processAction}`, body };
  }
  if (envelope.useCaseId === 'uc.browser-preview.create') {
    return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/browser-previews`, body: { ...body, operationId: scopeId(envelope, 'operation') } };
  }
  if (envelope.useCaseId === 'uc.goal.put') {
    return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/goals`, resultKey: 'goal', body };
  }
  const goalAction = ({ 'uc.goal.complete': 'complete', 'uc.goal.clear': 'clear' } as Record<string, string>)[envelope.useCaseId];
  if (goalAction) return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/goals/${encodeURIComponent(scopeId(envelope, 'goal'))}/${goalAction}`, resultKey: 'goal', body };
  if (envelope.useCaseId === 'uc.plan.put') return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/plans`, resultKey: 'plan', body };
  const planId = envelope.scopes.find((scope) => scope.type === 'plan')?.id;
  const planAction = ({
    'uc.plan.review.request-revision': 'request-revision',
    'uc.plan.review.approve': 'approve',
    'uc.plan.complete': 'complete',
  } as Record<string, string>)[envelope.useCaseId];
  if (planAction && planId) return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/plans/${encodeURIComponent(planId)}/${planAction}`, resultKey: 'plan', body };
  if ((envelope.useCaseId === 'uc.plan.step.update' || envelope.useCaseId === 'uc.plan.step.retry') && planId) {
    const suffix = envelope.useCaseId.endsWith('.retry') ? '/retry' : '';
    return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(inputId(input, 'stepId'))}${suffix}`, resultKey: 'plan', body };
  }
  if (envelope.useCaseId === 'uc.todo.put') return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/todos`, resultKey: 'todo', body };
  if (envelope.useCaseId === 'uc.template.create') return { path: '/templates', resultKey: 'template', body };
  if (envelope.useCaseId === 'uc.template.update') return { path: `/templates/${encodeURIComponent(scopeId(envelope, 'template'))}/update`, resultKey: 'template', body };
  if (envelope.useCaseId === 'uc.template.apply') return { path: `/templates/${encodeURIComponent(scopeId(envelope, 'template'))}/apply`, resultKey: 'application', body };
  if (envelope.useCaseId === 'uc.workflow.create') return { path: '/workflows', resultKey: 'workflow', body };
  if (envelope.useCaseId === 'uc.workflow.update') return { path: `/workflows/${encodeURIComponent(scopeId(envelope, 'workflow'))}/update`, resultKey: 'workflow', body };
  if (envelope.useCaseId === 'uc.workflow.run.start') return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/workflow-runs`, resultKey: 'workflowRun', body };
  if (envelope.useCaseId === 'uc.workflow.run.advance' || envelope.useCaseId === 'uc.workflow.run.control') {
    const action = envelope.useCaseId.endsWith('.advance') ? 'advance' : 'control';
    return { path: `/sessions/${encodeURIComponent(scopeId(envelope, 'session'))}/workflow-runs/${encodeURIComponent(scopeId(envelope, 'workflow-run'))}/${action}`, resultKey: 'workflowRun', body };
  }
  if (envelope.useCaseId === 'uc.automation.create') return { path: `/projects/${encodeURIComponent(scopeId(envelope, 'project'))}/automations`, resultKey: 'automation', body };
  const automationAction = ({
    'uc.automation.update': 'update',
    'uc.automation.activate': 'activate',
    'uc.automation.pause': 'pause',
    'uc.automation.run-now': 'run-now',
    'uc.automation.resume': 'resume',
  } as Record<string, string>)[envelope.useCaseId];
  if (automationAction) return { path: `/projects/${encodeURIComponent(scopeId(envelope, 'project'))}/automations/${encodeURIComponent(scopeId(envelope, 'automation'))}/${automationAction}`, resultKey: 'automation', body };
  throw new Error(`Unsupported Product command: ${envelope.useCaseId}`);
}

function projectCommandAction(useCaseId: string): string | undefined {
  return ({
    'uc.project.rename': 'rename',
    'uc.project.pin': 'pin',
    'uc.project.archive': 'archive',
    'uc.project.restore': 'restore',
    'uc.project.trash': 'trash',
  } as Record<string, string>)[useCaseId];
}

function sessionCommandAction(useCaseId: string): string | undefined {
  return ({
    'uc.session.rename': 'rename',
    'uc.session.pin': 'pin',
    'uc.session.duplicate': 'duplicate',
    'uc.session.fork': 'fork',
    'uc.session.archive': 'archive',
    'uc.session.restore': 'restore',
    'uc.session.trash': 'trash',
    'uc.session.remove': '',
  } as Record<string, string>)[useCaseId];
}

function workspaceCommandAction(useCaseId: string): string | undefined {
  return ({
    'uc.workspace.create': 'create',
    'uc.workspace.rename': 'rename',
    'uc.workspace.move': 'move',
    'uc.workspace.upload': 'upload',
    'uc.workspace.save': 'save',
    'uc.workspace.trash': 'trash',
  } as Record<string, string>)[useCaseId];
}

function gitCommandAction(useCaseId: string): string | undefined {
  return ({
    'uc.git.stage': 'stage',
    'uc.git.commit': 'commit',
    'uc.git.publish': 'publish',
    'uc.git.discard': 'discard',
    'uc.git.reset': 'reset',
  } as Record<string, string>)[useCaseId];
}

function processCommandAction(useCaseId: string): string | undefined {
  return ({
    'uc.process.background': 'background',
    'uc.process.input': 'input',
    'uc.process.cancel': 'cancel',
    'uc.process.retry': 'retry',
  } as Record<string, string>)[useCaseId];
}

function withQuery(path: string, input: Record<string, PortableJsonValue | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) value.forEach((item) => query.append(key, String(item)));
    else query.set(key, String(value));
  }
  const serialized = query.toString();
  return serialized ? `${path}?${serialized}` : path;
}

function adminScopeQuery(value: PortableJsonValue | undefined): Record<string, PortableJsonValue> {
  if (!isRecord(value)) return { scope: 'global' };
  if (value.type === 'global') return { scope: 'global' };
  if (value.type === 'project' && typeof value.projectId === 'string') {
    return { scope: 'project', projectId: value.projectId };
  }
  if (
    value.type === 'session' &&
    typeof value.projectId === 'string' &&
    typeof value.sessionId === 'string'
  ) {
    return { scope: 'session', projectId: value.projectId, sessionId: value.sessionId };
  }
  throw new Error('Admin inventory query requires a valid global, project, or session scope');
}

function scopeId(envelope: PortableCommandEnvelope, type: string): string {
  const scope = envelope.scopes.find((candidate) => candidate.type === type);
  if (!scope) throw new Error(`${envelope.useCaseId} requires a ${type} scope`);
  return scope.id;
}

function expectedRevision(envelope: PortableCommandEnvelope, type: string): number {
  const scopeRevision = envelope.scopes.find((scope) => scope.type === type)?.revision;
  const value = scopeRevision ?? envelope.expected.value;
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error(`${envelope.useCaseId} requires a positive ${type} revision`);
  }
  return revision;
}

function inputId(input: Record<string, PortableJsonValue>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be non-empty`);
  return value;
}

function recordInput(input: PortableJsonValue, useCaseId: string): Record<string, PortableJsonValue> {
  if (!isRecord(input)) throw new Error(`${useCaseId} requires a JSON object input`);
  return input as Record<string, PortableJsonValue>;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function serverError(body: unknown, status: number): PortableErrorEnvelope {
  if (isRecord(body) && isPortableError(body.error)) return structuredClone(body.error);
  return typedError('product_http_error', `Product route failed with HTTP ${status}`, status >= 500);
}

function isPortableError(value: unknown): value is PortableErrorEnvelope {
  if (!isRecord(value)) return false;
  return value.kind === 'error'
    && value.protocolVersion === PORTABLE_ENVELOPE_PROTOCOL_VERSION
    && typeof value.code === 'string'
    && typeof value.message === 'string'
    && typeof value.retryable === 'boolean';
}

function typedError(code: string, message: string, retryable: boolean): PortableErrorEnvelope {
  return {
    kind: 'error',
    protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
    code,
    message,
    retryable,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
