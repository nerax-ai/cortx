import type { AgentLanguageClient, LanguageMessage } from '@cortx-ai/sdk';
import type { CortxRuntime } from '@cortx-ai/runtime';

type FaultMode = 'response-loss' | 'request-loss' | 'delayed-failure';
interface ArmedFault { mode: FaultMode; sessionId: string }
interface PromptAttempt {
  id: number; sessionId: string; message: string; commandId?: string; expectedRuntimeIncarnation?: string; retryOnly?: boolean;
  fault?: FaultMode; forwarded: boolean; upstreamStatus?: number; returnedStatus?: number; receivedAt: number; respondedAt?: number;
}

/** Test-only fault seam around the real Server; never included in its API. */
export function createRecoveryBrowserControls(key: string) {
  const attempts: PromptAttempt[] = [];
  const effects: Array<{ index: number; input: string; at: number }> = [];
  let sequence = 0;
  let armed: ArmedFault | undefined;
  let held: { requestId: number; sessionId: string; release(): void } | undefined;
  const syntheticFailure = () => Response.json({ error: { code: 'fixture_unknown_result',
    message: 'Fixture synthetic 503: command result unknown', retryable: false } }, { status: 503 });
  const language: AgentLanguageClient = { async *stream(request) {
    const input = textContent(request.messages.filter(message => message.role === 'user').at(-1));
    const effect = { index: effects.length + 1, input, at: Date.now() };
    effects.push(effect);
    yield { type: 'text-delta', id: 'fixture-effect', delta: `Fixture effect ${effect.index}: ` };
    await Bun.sleep(40);
    yield { type: 'text-delta', id: 'fixture-effect', delta: input };
    yield { type: 'finish', finishReason: 'stop', usage: {
      inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 1, reasoning: undefined },
    } };
  } };

  return {
    language,
    close() { armed = undefined; held?.release(); },
    async handle(request: Request, runtime: CortxRuntime, forward: (request: Request) => Response | Promise<Response>): Promise<Response | undefined> {
      const path = new URL(request.url).pathname;
      if (path.startsWith('/__recovery/')) {
        if (request.headers.get('Authorization') !== `Bearer ${key}`) return new Response(null, { status: 401 });
        if (path === '/__recovery/status' && request.method === 'GET') return Response.json({
          simulation: 'synthetic HTTP 503, not a physical socket disconnect', armed: armed ?? null,
          held: held ? { requestId: held.requestId, sessionId: held.sessionId } : null, attempts, effects,
          sessions: runtime.listSessions().map(session => ({ id: session.id, runPhase: session.runPhase, isRunning: session.isRunning, promptHistory: session.promptHistory,
            inputs: runtime.getEventHistory(session.id).filter(event => event.type === 'input_submitted') })),
        });
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        let body: Record<string, unknown>;
        try {
          const value = await request.json();
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required');
          body = value as Record<string, unknown>;
        } catch { return Response.json({ error: 'Expected a JSON object' }, { status: 400 }); }
        if (path === '/__recovery/arm') {
          if (armed || held) return Response.json({ error: 'A fault is already armed or held' }, { status: 409 });
          if (typeof body.mode !== 'string' || !['response-loss', 'request-loss', 'delayed-failure'].includes(body.mode) || typeof body.sessionId !== 'string'
            || Object.keys(body).some(key => !['mode', 'sessionId'].includes(key))) return Response.json({ error: 'Expected mode and sessionId only' }, { status: 400 });
          try { runtime.getSession(body.sessionId); } catch { return Response.json({ error: 'Session does not exist' }, { status: 404 }); }
          armed = { mode: body.mode as FaultMode, sessionId: body.sessionId };
          return Response.json({ armed });
        }
        if (path === '/__recovery/release') {
          if (!held || body.requestId !== held.requestId || Object.keys(body).some(key => key !== 'requestId'))
            return Response.json({ error: 'Expected the current held requestId' }, { status: 409 });
          const requestId = held.requestId;
          held.release();
          return Response.json({ released: requestId });
        }
        return new Response(null, { status: 404 });
      }
      const match = /^\/sessions\/([^/]+)\/prompt$/.exec(path);
      // An unauthenticated request cannot consume an armed fault or enter the log.
      if (!match || request.method !== 'POST' || request.headers.get('Authorization') !== `Bearer ${key}`) return undefined;
      let body: Record<string, unknown>;
      try { body = await request.clone().json() as Record<string, unknown>; } catch { return undefined; }
      if (!body || typeof body.message !== 'string' || typeof body.commandId !== 'string') return undefined;
      const sessionId = decodeURIComponent(match[1]!);
      const fault = armed?.sessionId === sessionId ? armed.mode : undefined;
      if (fault) armed = undefined;
      const attempt: PromptAttempt = { id: ++sequence, sessionId, message: body.message, commandId: body.commandId,
        expectedRuntimeIncarnation: typeof body.expectedRuntimeIncarnation === 'string' ? body.expectedRuntimeIncarnation : undefined,
        retryOnly: typeof body.retryOnly === 'boolean' ? body.retryOnly : undefined,
        fault, forwarded: false, receivedAt: Date.now() };
      attempts.push(attempt);
      let response: Response;
      if (fault === 'delayed-failure') {
        await new Promise<void>(resolve => {
          const release = () => { clearTimeout(timer); request.signal.removeEventListener('abort', release); held = undefined; resolve(); };
          const timer = setTimeout(release, 120_000);
          held = { requestId: attempt.id, sessionId, release };
          request.signal.addEventListener('abort', release, { once: true });
          if (request.signal.aborted) release();
        });
        response = syntheticFailure();
      } else if (fault === 'request-loss') response = syntheticFailure();
      else {
        attempt.forwarded = true;
        response = await forward(request);
        attempt.upstreamStatus = response.status;
        if (fault === 'response-loss' && response.ok) { await response.arrayBuffer(); response = syntheticFailure(); }
      }
      attempt.returnedStatus = response.status;
      attempt.respondedAt = Date.now();
      return response;
    },
  };
}

function textContent(message?: LanguageMessage): string {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  return message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
}
