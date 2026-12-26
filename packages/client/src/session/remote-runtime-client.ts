import { forkPreviews } from './fork.js';
import { durablePage } from './durable-history.js';
import type { AgentEvent, RuntimeAgentEventEnvelope, RuntimeAgentStreamFrameEnvelope } from '@cortx-ai/sdk';
import { consumeSse } from '../http/sse-reader.js';
import { ClientCommandNotSentError, ClientCommandReceipts, type ClientCommandIntent } from '../profile/runtime.js';
import { isRuntimeEnvelope } from './api-client.js';
import type {
  WebAgentInfo,
  WebAgentLaunchRequest,
  WebCreateSessionRequest,
  WebRuntimeSessionInfo,
  WebAgentPluginInfo,
  WebAgentPluginInstallRequest,
  WebAgentPluginUpdateRequest,
  WebEventHistoryResponse,
} from './contracts.js';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface RemoteRuntimeClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: FetchLike;
}

export interface RemoteEventSubscription {
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export interface RemoteEventOptions {
  interaction?: 'finite-v1';
  signal?: AbortSignal;
  /** Clear the previous projection before bounded authoritative history replay. */
  onReset?(session: WebRuntimeSessionInfo): void;
  /** Fresh authoritative detail; projectionAsOfSequence fences queued old UI requests. */
  onReplayComplete?(session: WebRuntimeSessionInfo): void;
}
export type RemoteEventListener = (
  event: AgentEvent,
  source?: RuntimeAgentEventEnvelope | RuntimeAgentStreamFrameEnvelope,
) => void;

const MAX_REMOTE_HISTORY = 2_000;
const MAX_REMOTE_PENDING_FRAMES = 256;
interface RemoteEventCursor {
  session: WebRuntimeSessionInfo;
  sequence: number;
  history: RuntimeAgentEventEnvelope[];
  runId: number;
  offset: number;
  terminal: boolean;
  pending: RuntimeAgentStreamFrameEnvelope[];
}

export type RemoteAgentLaunchRequest = WebAgentLaunchRequest;
export type RemoteAgentInfo = WebAgentInfo;
export type RemoteAgentPluginInfo = WebAgentPluginInfo;
export type RemoteAgentPluginInstallRequest = WebAgentPluginInstallRequest;

export class RemoteRuntimeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly kind?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RemoteRuntimeError';
  }
}

export class RemoteRuntimeClient {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: FetchLike;
  readonly #subscriptions = new Set<RemoteEventSubscription>();
  readonly #eventControllers = new Map<string, AbortController>();
  readonly #receipts = new ClientCommandReceipts();
  #closed = false;
  #closeResult?: Promise<void>;

  constructor(options: RemoteRuntimeClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    if (!options.apiKey.trim()) throw new Error('Remote Runtime API key is required');
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  async createSession(request: WebCreateSessionRequest = {}): Promise<WebRuntimeSessionInfo> {
    const data = await this.#request<{ session: WebRuntimeSessionInfo }>('/sessions', {
      method: 'POST',
      body: JSON.stringify(request),
    });
    return data.session;
  }

  async changeHistory(sessionId: string, before?: number, limit = 500) {
    const query = new URLSearchParams({ format: 'envelope', limit: String(limit) });
    if (before !== undefined) query.set('before', String(before));
    const page = await this.#request<WebEventHistoryResponse>(
      '/sessions/' + encodeURIComponent(sessionId) + '/events/history?' + query,
    );
    return { events: page.events, resetRequired: page.resetRequired, hasMoreBefore: page.page?.hasMoreBefore, runtimeIncarnation: page.runtimeIncarnation };
  }

  async forkPreviews(sessionId: string) {
    const profile = await this.#request<{ session: { revision: number } }>('/product/sessions/' + encodeURIComponent(sessionId))
      .catch(error => {
        if (error instanceof RemoteRuntimeError && error.status === 404 && error.kind === 'session_not_found') return undefined;
        throw error;
      });
    const list = await forkPreviews(await this.getSession(sessionId), (before, limit) => this.changeHistory(sessionId, before, limit));
    return list.map(item => ({ ...item, productRevision: profile?.session.revision }));
  }

  async forkAt(sessionId: string, preview: import('./fork.js').ForkPreview): Promise<string> {
    const { commandId, point } = preview;
    if (preview.productRevision !== undefined) {
      const target = await this.#request<{ session: { sessionId: string } }>('/product/sessions/' + encodeURIComponent(sessionId) + '/fork', {
        method: 'POST', body: JSON.stringify({ commandId, point, expectedRevision: preview.productRevision, title: 'Fork · run ' + preview.runId }),
      });
      return target.session.sessionId;
    }
    const response = await this.#request<{ sessionId: string }>('/sessions/' + encodeURIComponent(sessionId) + '/fork-at', {
      method: 'POST', body: JSON.stringify({ commandId, point }),
    });
    return response.sessionId;
  }

  async getSession(sessionId: string): Promise<WebRuntimeSessionInfo> {
    const data = await this.#request<{ session: WebRuntimeSessionInfo }>(`/sessions/${encodeURIComponent(sessionId)}`);
    return data.session;
  }

  async listSessions(): Promise<WebRuntimeSessionInfo[]> {
    return (await this.#request<{ sessions: WebRuntimeSessionInfo[] }>('/sessions')).sessions;
  }

  async launchAgent(request: RemoteAgentLaunchRequest): Promise<WebRuntimeSessionInfo> {
    return (
      await this.#request<{ session: WebRuntimeSessionInfo }>('/agents/launch', {
        method: 'POST',
        body: JSON.stringify(request),
      })
    ).session;
  }

  async listAgents(): Promise<RemoteAgentInfo[]> {
    return (await this.#request<{ agents: RemoteAgentInfo[] }>('/agents')).agents;
  }

  async listAgentPlugins(): Promise<RemoteAgentPluginInfo[]> {
    return (await this.#request<{ plugins: RemoteAgentPluginInfo[] }>('/agent-plugins')).plugins;
  }

  async installAgentPlugin(request: RemoteAgentPluginInstallRequest): Promise<RemoteAgentPluginInfo> {
    return (
      await this.#request<{ plugin: RemoteAgentPluginInfo }>('/agent-plugins/install', {
        method: 'POST',
        body: JSON.stringify(request),
      })
    ).plugin;
  }

  prompt(sessionId: string, message: string, intent: ClientCommandIntent = {}): Promise<void> {
    return this.#command(sessionId, 'prompt', { message }, intent);
  }

  async manageAgentPlugin(id: string, change: import('@cortx-ai/sdk').AgentPluginChange): Promise<RemoteAgentPluginInfo> {
    return (
      await this.#request<{ plugin: RemoteAgentPluginInfo }>(`/agent-plugins/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(change),
      })
    ).plugin;
  }
  async updateAgentPlugin(id: string, source: WebAgentPluginUpdateRequest = {}): Promise<RemoteAgentPluginInfo> {
    return (
      await this.#request<{ plugin: RemoteAgentPluginInfo }>(`/agent-plugins/${encodeURIComponent(id)}/update`, {
        method: 'POST',
        body: JSON.stringify(source),
      })
    ).plugin;
  }
  async uninstallAgentPlugin(id: string): Promise<{ id: string; cleanupPending: boolean }> {
    return this.#request(`/agent-plugins/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  changeInput(sessionId: string, inputId: string, action: 'steer' | 'cancel', expectedRunId?: number): Promise<void> {
    return this.#command(sessionId, `follow-up/${encodeURIComponent(inputId)}/${action}`, {}, { expectedRunId });
  }

  steer(sessionId: string, message: string, intent: ClientCommandIntent = {}): Promise<void> {
    return this.#command(sessionId, 'steer', { message }, intent);
  }

  followUp(sessionId: string, message: string, intent: ClientCommandIntent = {}): Promise<void> {
    return this.#command(sessionId, 'follow-up', { message }, intent);
  }

  resume(sessionId: string, intent: ClientCommandIntent = {}): Promise<void> {
    return this.#command(sessionId, 'resume', {}, intent);
  }

  answer(sessionId: string, toolCallId: string, response: string, expectedRequest: NonNullable<WebRuntimeSessionInfo['pendingInteraction']>, intent: ClientCommandIntent = {}): Promise<void> {
    return this.#command(sessionId, 'answer', { toolCallId, response, expectedRequest }, intent);
  }

  answerInteraction(sessionId: string, requestId: string, answer: import('@cortx-ai/sdk').InteractionAnswer, intent: ClientCommandIntent = {}): Promise<void> {
    return this.#command(sessionId, 'answer', { requestId, answer }, intent);
  }

  abort(sessionId: string, intent: ClientCommandIntent = {}): Promise<void> {
    return this.#command(sessionId, 'abort', {}, intent);
  }

  async connectEvents(
    sessionId: string,
    onEvent: RemoteEventListener,
    options: RemoteEventOptions = {},
  ): Promise<RemoteEventSubscription> {
    this.#assertOpen();
    this.#eventControllers.get(sessionId)?.abort(new Error('Remote event subscription replaced'));
    const controller = new AbortController();
    this.#eventControllers.set(sessionId, controller);
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    const releaseController = () => {
      options.signal?.removeEventListener('abort', onAbort);
      if (this.#eventControllers.get(sessionId) === controller) this.#eventControllers.delete(sessionId);
    };
    try {
      let cursor = await this.#restoreEvents(sessionId, onEvent, options, controller.signal);
      let response: Response | undefined = await this.#eventResponse(
        sessionId,
        cursor.sequence,
        options,
        controller.signal,
      );
      let closeResult: Promise<void> | undefined;
      const closed = (async () => {
        // Recovery is bounded; a continuously invalid/truncated stream is a
        // visible failure, not an unbounded reconnect loop.
        let failures = 0;
        while (!controller.signal.aborted) {
          let streamFailure: unknown;
          try {
            if (!response) {
              cursor = await this.#restoreEvents(sessionId, onEvent, options, controller.signal);
              response = await this.#eventResponse(sessionId, cursor.sequence, options, controller.signal);
            }
            await consumeSse(
              response.body!,
              async (data) => {
                let packet: Record<string, unknown>;
                try {
                  packet = JSON.parse(data);
                } catch {
                  return;
                }
                if (!packet || typeof packet !== 'object') return;
                if (
                  packet.type === 'reset-required' ||
                  (packet.type === 'replay-complete' &&
                    (packet.runtimeIncarnation !== cursor.session.runtimeIncarnation ||
                      packet.lastSequence !== cursor.sequence))
                ) {
                  return false;
                }
                if (packet.type === 'replay-complete') {
                  if (options.onReplayComplete) {
                    const { session } = await this.#request<{ session: WebRuntimeSessionInfo }>(
                      `/sessions/${encodeURIComponent(sessionId)}`,
                      { signal: controller.signal },
                    );
                    if (session.id !== sessionId || session.runtimeIncarnation !== cursor.session.runtimeIncarnation ||
                      session.projectionAsOfSequence < cursor.sequence) return false;
                    options.onReplayComplete(session);
                  }
                  failures = 0;
                }
                if (packet.type === 'durable-event' && isRuntimeEnvelope(packet.envelope)) {
                  const envelope = packet.envelope;
                  if (envelope.sessionId !== sessionId || envelope.sequence <= cursor.sequence) return;
                  if (envelope.sequence !== cursor.sequence + 1) return false;
                  acceptDurable(cursor, envelope, onEvent);
                  for (const frame of cursor.pending.splice(0)) acceptTransient(cursor, frame, onEvent);
                } else if (packet.type === 'stream-frame' && isRemoteFrame(packet.frame)) {
                  acceptTransient(cursor, packet.frame, onEvent);
                }
              },
              controller.signal,
            );
          } catch (error) {
            streamFailure = error;
          }
          if (controller.signal.aborted) return;
          if (streamFailure instanceof RemoteRuntimeError && streamFailure.status < 500 && streamFailure.status !== 429)
            throw streamFailure;
          if (++failures >= 3)
            throw new Error('Remote event stream exhausted bounded recovery', { cause: streamFailure });
          // EOF is a disconnected live stream, not successful completion of
          // the Runtime session. This adapter is the sole reconnect owner.
          await reconnectDelay(controller.signal, 100 * 2 ** (failures - 1));
          response = undefined;
        }
      })().catch((error) => {
        if (controller.signal.aborted || isAbortError(error)) return;
        onEvent({ type: 'error', error: asError(error), code: 'stream_error' });
      });
      const subscription: RemoteEventSubscription = {
        closed,
        close() {
          closeResult ??= (async () => {
            controller.abort(new Error('Remote event subscription closed'));
            await closed;
          })();
          return closeResult;
        },
      };
      this.#subscriptions.add(subscription);
      const release = () => {
        this.#subscriptions.delete(subscription);
        releaseController();
      };
      void closed.then(release, release);
      return subscription;
    } catch (error) {
      releaseController();
      throw error;
    }
  }

  close(): Promise<void> {
    if (this.#closeResult) return this.#closeResult;
    this.#closed = true;
    this.#receipts.clear();
    for (const controller of this.#eventControllers.values())
      controller.abort(new Error('Remote Runtime client closed'));
    this.#closeResult = closeSubscriptions(this.#subscriptions);
    return this.#closeResult;
  }

  async #restoreEvents(
    sessionId: string,
    onEvent: RemoteEventListener,
    options: RemoteEventOptions,
    signal: AbortSignal,
  ): Promise<RemoteEventCursor> {
    const path = `/sessions/${encodeURIComponent(sessionId)}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { session } = await this.#request<{ session: WebRuntimeSessionInfo }>(path, { signal });
      const history = await this.#request<WebEventHistoryResponse>(
        `${path}/events/history?format=envelope&limit=${MAX_REMOTE_HISTORY}`,
        { signal },
      );
      if (history.resetRequired || history.runtimeIncarnation !== session.runtimeIncarnation) continue;
      const envelopes = durablePage(history.events, sessionId)?.slice(-MAX_REMOTE_HISTORY);
      if (session.id !== sessionId || !envelopes) continue;
      const cursor: RemoteEventCursor = {
        session,
        sequence: envelopes[0] ? envelopes[0].sequence - 1 : (history.retention?.lastAvailableSequence ?? 0),
        history: [],
        runId: 0,
        offset: 0,
        terminal: false,
        pending: [],
      };
      signal.throwIfAborted();
      options.onReset?.(structuredClone(session));
      for (const envelope of envelopes) {
        signal.throwIfAborted();
        acceptDurable(cursor, envelope, onEvent);
      }
      return cursor;
    }
    throw new Error('Remote baseline incarnation or durable history did not stabilize');
  }

  async #eventResponse(
    sessionId: string,
    sequence: number,
    options: RemoteEventOptions,
    signal: AbortSignal,
  ): Promise<Response> {
    signal.throwIfAborted();
    const params = new URLSearchParams({
      format: 'envelope',
      protocol: 'frames',
      replay: 'false',
      after: String(sequence),
    });
    if (options.interaction) params.set('interaction', options.interaction);
    const response = await this.#fetch(`${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/events?${params}`, {
      method: 'GET',
      headers: this.#headers({ Accept: 'text/event-stream' }),
      signal,
    });
    if (signal.aborted) {
      await response.body?.cancel().catch(() => undefined);
      throw signal.reason;
    }
    if (!response.ok) throw await remoteError(response);
    if (!response.body) throw new RemoteRuntimeError('Event stream response has no body', response.status);
    return response;
  }

  async #command(
    sessionId: string,
    action: string,
    payload: Record<string, unknown>,
    intent: ClientCommandIntent,
  ): Promise<void> {
    const key = JSON.stringify([sessionId, action, payload]);
    // An ambiguous old intent keeps its original runtime fence even if the
    // server restarted. Only an explicitly new intent reads a fresh fence.
    let fence: string;
    let command: ReturnType<ClientCommandReceipts['command']>;
    try {
      this.#assertOpen();
      const pending = this.#receipts.pending(key);
      fence = !intent.newIntent && pending ? pending.fence : (await this.getSession(sessionId)).runtimeIncarnation;
      this.#assertOpen();
      command = this.#receipts.command(key, fence, intent);
    } catch (error) {
      throw new ClientCommandNotSentError(error);
    }
    await this.#request(`/sessions/${encodeURIComponent(sessionId)}/${action}`, {
      method: 'POST',
      body: JSON.stringify({ ...payload, ...command, expectedRuntimeIncarnation: fence }),
    });
    this.#receipts.settle(key, command.commandId);
  }

  async #request<T = { ok: boolean }>(path: string, init: RequestInit = {}): Promise<T> {
    this.#assertOpen();
    init.signal?.throwIfAborted();
    const headers = this.#headers(init.headers);
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const response = await this.#fetch(`${this.baseUrl}${path}`, { ...init, headers });
    if (init.signal?.aborted) {
      await response.body?.cancel().catch(() => undefined);
      throw init.signal.reason;
    }
    if (!response.ok) throw await remoteError(response);
    const value = (await response.json()) as T;
    init.signal?.throwIfAborted();
    this.#assertOpen();
    return value;
  }

  #headers(input?: HeadersInit): Headers {
    const headers = new Headers(input);
    headers.set('Authorization', `Bearer ${this.#apiKey}`);
    return headers;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('Remote Runtime client is closed');
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('Remote Runtime baseUrl must be an absolute HTTP(S) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Remote Runtime baseUrl must use HTTP(S)');
  }
  if (url.username || url.password) throw new Error('Remote Runtime baseUrl must not contain credentials');
  if (url.search || url.hash) throw new Error('Remote Runtime baseUrl must not contain query parameters or fragments');
  return url.toString().replace(/\/+$/, '');
}

async function remoteError(response: Response): Promise<RemoteRuntimeError> {
  let body: {
    error?: string | { code?: string; message?: string; details?: Record<string, unknown> };
  } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    /* response status remains authoritative */
  }
  const typed = typeof body.error === 'object' && body.error !== null ? body.error : undefined;
  return new RemoteRuntimeError(
    typed?.message ?? (typeof body.error === 'string' ? body.error : `Request failed: ${response.status}`),
    response.status,
    typed?.code,
    typed?.details,
  );
}

function acceptDurable(
  cursor: RemoteEventCursor,
  envelope: RuntimeAgentEventEnvelope,
  onEvent: RemoteEventListener,
): void {
  cursor.sequence = envelope.sequence;
  cursor.history.push(envelope);
  if (cursor.history.length > MAX_REMOTE_HISTORY) cursor.history.shift();
  if (envelope.runId > cursor.runId) {
    cursor.runId = envelope.runId;
    cursor.offset = 0;
    cursor.terminal = false;
  }
  if (envelope.runId === cursor.runId && ['done', 'error'].includes(envelope.event.type)) cursor.terminal = true;
  const source = structuredClone(envelope);
  source.event = serializeEvent(source.event);
  onEvent(source.event, source);
}

function acceptTransient(
  cursor: RemoteEventCursor,
  frame: RuntimeAgentStreamFrameEnvelope,
  onEvent: RemoteEventListener,
): void {
  if (
    frame.sessionId !== cursor.session.id ||
    frame.runtimeIncarnation !== cursor.session.runtimeIncarnation ||
    frame.runId < cursor.runId ||
    (frame.runId === cursor.runId && frame.offset <= cursor.offset)
  )
    return;
  if (frame.afterSequence > cursor.sequence) {
    if (cursor.pending.some((value) => value.runId === frame.runId && value.offset === frame.offset)) return;
    if (cursor.pending.length >= MAX_REMOTE_PENDING_FRAMES) throw new Error('Remote causal frame buffer exceeded');
    cursor.pending.push(frame);
    return;
  }
  const anchor = cursor.history.find((value) => value.sequence === frame.afterSequence);
  if (anchor ? anchor.runId !== frame.runId : frame.afterSequence !== 0 || cursor.history.length > 0) return;
  const event = frame.event;
  if (event.type === 'agent_progress') {
    const latest = lastToolEvent(cursor.history, event.toolCallId, ['agent_started', 'agent_completed']);
    if (latest?.type !== 'agent_started' || (cursor.terminal && !latest.isBackground)) return;
  } else {
    if (cursor.terminal) return;
    if (event.type === 'tool_progress') {
      const latest = lastToolEvent(cursor.history, event.toolCallId, ['tool_use', 'tool_result']);
      if (latest?.type !== 'tool_use') return;
    } else {
      const completed = event.type === 'text_delta' ? 'text' : 'thinking';
      if (anchor && [completed, 'done', 'error', 'turn_end'].includes(anchor.event.type)) return;
      if (
        cursor.history.some(
          (value) =>
            value.sequence > frame.afterSequence &&
            (value.runId !== frame.runId ||
              [completed, 'user_message', 'turn_start', 'turn_end', 'tool_use', 'done', 'error'].includes(
                value.event.type,
              )),
        )
      )
        return;
    }
  }
  cursor.runId = frame.runId;
  cursor.offset = frame.offset;
  onEvent(event, frame);
}

function isRemoteFrame(value: unknown): value is RuntimeAgentStreamFrameEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as RuntimeAgentStreamFrameEnvelope;
  return (
    frame.kind === 'frame' &&
    typeof frame.sessionId === 'string' &&
    typeof frame.runtimeIncarnation === 'string' &&
    Number.isSafeInteger(frame.runId) &&
    frame.runId > 0 &&
    Number.isSafeInteger(frame.offset) &&
    frame.offset > 0 &&
    Number.isSafeInteger(frame.afterSequence) &&
    frame.afterSequence >= 0 &&
    typeof frame.timestamp === 'number' &&
    typeof frame.event === 'object' &&
    frame.event !== null &&
    ['text_delta', 'thinking_delta', 'tool_progress', 'agent_progress'].includes(frame.event.type)
  );
}

function lastToolEvent(
  history: RuntimeAgentEventEnvelope[],
  toolCallId: string,
  types: string[],
): AgentEvent | undefined {
  for (let index = history.length - 1; index >= 0; index--) {
    const event = history[index]!.event;
    if (types.includes(event.type) && 'toolCallId' in event && event.toolCallId === toolCallId) return event;
  }
  return undefined;
}

function serializeEvent(event: AgentEvent): AgentEvent {
  if (event.type !== 'error') return event;
  return { ...event, error: asError(event.error) };
}

async function closeSubscriptions(subscriptions: Set<RemoteEventSubscription>): Promise<void> {
  const failures: unknown[] = [];
  for (const subscription of [...subscriptions]) {
    try {
      await subscription.close();
    } catch (error) {
      failures.push(error);
    }
  }
  subscriptions.clear();
  if (failures.length > 0) throw new AggregateError(failures, 'Remote Runtime client close failed');
}

function reconnectDelay(signal: AbortSignal, milliseconds: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener('abort', done, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function asError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === 'object' && value !== null && 'message' in value) return new Error(String(value.message));
  return new Error(String(value));
}
