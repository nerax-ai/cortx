import { liveDelta } from './locales/zh-CN';
import { expect, test } from 'bun:test';
import Ajv from 'ajv/dist/2020.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain, definePlugin } from '@nerax-ai/plugin';
import { CortxRuntime, FileDurableRunStore, ProjectDomain } from '@cortx-ai/runtime';
import {
  AGENT_TOOL,
  AGENT_EVENT_OBSERVER,
  defineContributionBinding,
} from '@cortx-ai/sdk';
import { createServerRuntime } from '../src/server.js';
import { generateLifecycleOpenApi, LIFECYCLE_HTTP_OPERATIONS } from '../../../scripts/generate-lifecycle-openapi.js';
import { generateOpenApi } from '../../../scripts/openapi.js';
import type { ServerConfig } from '../src/types.js';
import { CortxApiClient } from '../../client/src/session/api-client.js';
import { SessionController } from '../../client/src/session/controller.js';
import { FetchSseTransport, type SseHandlers, type SseSubscription } from '../../client/src/session/sse-transport.js';
import { RemoteRuntimeClient } from '../../client/src/session/remote-runtime-client.js';
import type { SessionFeedStreamPacket } from '../src/routes/event-contract.js';

const api = generateLifecycleOpenApi();
const ajv = new Ajv({ strict: false });
function validator(name: string) {
  return ajv.compile({ $ref: `#/components/schemas/${name}`, components: api.components });
}
const historyValid = validator('History');
const packetValid = validator('StreamPacket');
const errorValid = validator('Error');
const headers = { Authorization: 'Bearer local-test', 'Content-Type': 'application/json' };

test('lifecycle contract includes all thirteen operations including queued-input promotion and cancellation', () => {
  const actual = Object.entries(api.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map(method => `${method.toUpperCase()} ${path}`));
  expect(actual.sort()).toEqual([
    'GET /sessions/{id}', 'GET /sessions/feed/baseline', 'GET /sessions/feed',
    ...['prompt', 'resume', 'steer', 'follow-up', 'abort', 'answer'].map(action => `POST /sessions/{id}/${action}`),
    'POST /sessions/{id}/follow-up/{inputId}/cancel', 'POST /sessions/{id}/follow-up/{inputId}/steer',
    'GET /sessions/{id}/events/history', 'GET /sessions/{id}/events',
  ].sort());
  expect(validator('SessionBaseline')({})).toBe(false);
  const feed = validator('FeedPacket');
  expect(feed({ type: 'session-change', cursor: 'c', changeType: 'added', sessionId: 's' })).toBe(false);
  expect(feed({ type: 'session-change', cursor: 'c', changeType: 'removed', sessionId: 's' })).toBe(true);
  expect(feed({ type: 'session-change', cursor: 'c', changeType: 'invented', sessionId: 's' })).toBe(false);
  expect(feed({ type: 'reset-required', reason: 'invented', runtimeIncarnation: 'r' })).toBe(false);
  expect(api.paths['/sessions/feed'].get.responses['200'].content).toHaveProperty('text/event-stream');
});

test('generated lifecycle contract constrains real SDK events, not an empty event schema', () => {
  const packet = {
    type: 'durable-event',
    envelope: {
      sequence: 1,
      timestamp: 1,
      sessionId: 's',
      runId: 1,
      event: {
        type: 'tool_completed',
        sessionId: 's',
        toolCallId: 't',
        toolName: 'echo',
        disposition: 'executed',
        outcome: 'error',
      },
    },
  };
  expect(packetValid(packet)).toBe(true);
  expect(
    packetValid({
      ...packet,
      envelope: { ...packet.envelope, event: { ...packet.envelope.event, outcome: 'made-up' } },
    }),
  ).toBe(false);
  expect(packetValid({ type: 'durable-event', envelope: {} })).toBe(false);
  const binaryInput = JSON.parse(
    JSON.stringify({
      ...packet,
      envelope: {
        ...packet.envelope,
        event: {
          type: 'input_submitted',
          sessionId: 's',
          source: 'prompt',
          message: { role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: new Uint8Array([1, 2]) }] },
        },
      },
    }),
  );
  expect(packetValid(binaryInput), JSON.stringify(packetValid.errors)).toBe(true);
  expect(errorValid({ error: { kind: 'error', protocolVersion: 1, code: 'x', message: 'x', retryable: false } })).toBe(
    true,
  );
  expect(errorValid({ error: {} })).toBe(false);
  const frame = { kind: 'frame', sessionId: 's', runId: 1, runtimeIncarnation: 'r', offset: 1,
    timestamp: 1, afterSequence: 0, event: { type: 'text_delta', delta: 'x' } };
  expect(packetValid({ type: 'stream-frame', frame })).toBe(true);
  const { afterSequence: _after, ...missingAnchor } = frame;
  expect(packetValid({ type: 'stream-frame', frame: missingAnchor })).toBe(false);
  for (const afterSequence of [-1, 0.5]) expect(packetValid({ type: 'stream-frame', frame: { ...frame, afterSequence } })).toBe(false);
  expect(api.paths['/sessions/{id}/events'].get.responses['200'].content).toHaveProperty('text/event-stream');
});

test('schema root aliases cannot overwrite compiler definitions with a self-reference', () => {
  const generated = generateOpenApi({
    typeFile: resolve(import.meta.dir, 'fixtures/openapi-collision-types.ts'),
    typeName: 'CollisionSchemas',
    title: 'collision fixture',
    operations: [{ method: 'GET', path: '/fixture', operationId: 'fixture', response: 'Payload' }],
  });
  const valid = new Ajv({ strict: false }).compile({
    $ref: '#/components/schemas/Nested',
    components: generated.components,
  });
  expect(valid({ value: { requiredValue: 'yes' } })).toBe(true);
  expect(valid({ value: {} })).toBe(false);
  const response = generated.paths['/fixture'].get.responses['200'].content;
  expect(response).toHaveProperty('application/json');
});

test('real HTTP/SSE transports lifecycle facts and live deltas with durable replay and idempotent input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-lifecycle-http-'));
  const project = new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `lifecycle:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('lifecycle-http'),
    }),
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  await project.register(
    definePlugin({
      manifest: {
        manifestVersion: 1,
        id: '@test/lifecycle',
        name: 'Lifecycle conformance',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: {
          [AGENT_TOOL]: [({ id: 'fail', executable: true })],
          [AGENT_EVENT_OBSERVER]: [({ id: 'slow', executable: true })],
        },
      },
      setup(ctx) {
        ctx.bind(
          defineContributionBinding(AGENT_TOOL, 'fail', () => ({
            name: 'fail',
            inputSchema: { type: 'object' },
            execute: async () => {
              throw new Error('fixture failure');
            },
          })),
        );
        ctx.bind(
          defineContributionBinding(AGENT_EVENT_OBSERVER, 'slow', () => ({
            onAgentEvent: () => new Promise<void>(() => {}),
          })),
        );
      },
    }),
  );
  const handle = createServerRuntime({
    apiKey: 'local-test',
    projectDomain: project,
    model: 'mock',
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    workspaceProviderRequired: false,
    approvalMode: 'full-access',
    toolMode: 'none',
    capabilities: { skills: false, subAgents: false, approval: false },
    contributions: [{ use: '@test/lifecycle/fail' }, { use: '@test/lifecycle/slow' }],
    language: {
      async *stream() {
        if (++requests === 1) {
          yield { type: 'text-delta', id: 't', delta: 'first' };
          yield { type: 'reasoning-delta', id: 'r', delta: 'working' };
          await gate;
          yield { type: 'tool-input-start', id: 'failed-call', toolName: 'fail' };
          yield { type: 'tool-input-delta', id: 'failed-call', delta: '{}' };
          yield { type: 'tool-input-end', id: 'failed-call' };
          yield { type: 'finish', finishReason: 'tool-calls' };
        } else {
          yield { type: 'text-delta', id: 'last', delta: 'finished' };
          yield { type: 'finish', finishReason: 'stop' };
        }
      },
    } as unknown as ServerConfig['language'],
  });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }),
  });
  const base = `http://127.0.0.1:${server.port}`;
  const request = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, { ...init, headers: { ...headers, ...init.headers } });
  let reader: ReturnType<typeof packets> | undefined;
  try {
    const created = await request('/sessions', { method: 'POST', body: '{}' });
    expect(created.status).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const response = await request(`/sessions/${sessionId}/events?format=envelope&protocol=frames`);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    reader = packets(response);
    const initial = await reader.until((p) => p.type === 'replay-complete');
    expect(initial.some((p) => p.type === 'durable-event' && p.envelope.event.type === 'session_lifecycle')).toBe(true);
    const prompt = { method: 'POST', body: JSON.stringify({ message: 'one input', commandId: 'command-once' }) };
    expect((await request(`/sessions/${sessionId}/prompt`, prompt)).status).toBe(200);
    expect((await request(`/sessions/${sessionId}/prompt`, prompt)).status).toBe(200);
    const live = await reader.until((p) => p.type === 'stream-frame' && p.frame.event.type === 'thinking_delta');
    expect(live.some((p) => p.type === 'stream-frame' && p.frame.event.type === 'text_delta')).toBe(true);
    expect(handle.runtime.getEventHistory(sessionId).some((e) => e.type === 'done')).toBe(false);
    release();
    const finished = await reader.until((p) => p.type === 'durable-event' && p.envelope.event.type === 'done');
    expect(
      finished.some(
        (p) =>
          p.type === 'durable-event' &&
          p.envelope.event.type === 'tool_completed' &&
          p.envelope.event.outcome === 'error',
      ),
    ).toBe(true);
    await reader.close();
    reader = undefined;
    const history = await (await request(`/sessions/${sessionId}/events/history?format=envelope`)).json();
    expect(historyValid(history), JSON.stringify(historyValid.errors)).toBe(true);
    const events = history.events as Array<{ sequence: number; event: { type: string; inputId?: string } }>;
    expect(events.filter((e) => e.event.type === 'input_submitted').map((e) => e.event.inputId)).toEqual([
      'command-once',
    ]);
    expect(events.some((e) => e.event.type.endsWith('_delta'))).toBe(false);
    expect(events.map((e) => e.sequence)).toEqual(events.map((_, i) => i + 1));
    const page = await (await request(`/sessions/${sessionId}/events/history?format=envelope&after=1&before=${events.at(-1)!.sequence}&limit=2`)).json();
    expect(historyValid(page), JSON.stringify(historyValid.errors)).toBe(true);
    expect(page.events.map((event: { sequence: number }) => event.sequence)).toEqual(events.slice(1, -1).slice(-2).map(event => event.sequence));
    const previous = await (await request(`/sessions/${sessionId}/events/history?format=envelope&before=${page.page.firstSequence}`)).json();
    expect(previous.events.map((event: { sequence: number }) => event.sequence)).toEqual(events.filter(event => event.sequence < page.page.firstSequence).map(event => event.sequence));
    expect(new Set([...previous.events, ...page.events].map(event => event.sequence)).size).toBe(previous.events.length + page.events.length);
    const after = events[1].sequence;
    const replay = await request(
      `/sessions/${sessionId}/events?format=envelope&protocol=frames&replay=false&after=${after}`,
    );
    reader = packets(replay);
    const replayed = await reader.until((p) => p.type === 'replay-complete');
    expect(replayed.filter((p) => p.type === 'durable-event').map((p) => p.envelope.sequence)).toEqual(
      events.filter((e) => e.sequence > after).map((e) => e.sequence),
    );
    expect(replayed.some((p) => p.type === 'stream-frame')).toBe(false);
    const bad = await request(`/sessions/${sessionId}/events/history?after=-1`);
    expect(bad.status).toBe(400);
    expect(errorValid(await bad.json())).toBe(true);
    const absent = await request('/sessions/not-here/events/history?format=envelope');
    expect(absent.status).toBe(404);
    expect(errorValid(await absent.json())).toBe(true);
  } finally {
    release();
    await reader?.close();
    await server.stop(true);
    await handle.close();
    await project.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test('real HTTP history and SSE explicitly reset an expired session sequence after retention', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-history-http-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: `history:${crypto.randomUUID()}`, root, secretsBackend: new MemoryPluginSecretsBackend('history-http') }) });
  const handle = createServerRuntime({ apiKey: 'local-test', projectDomain: project, model: 'mock',
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], workspaceProviderRequired: false,
    maxEventsPerSession: 4, toolMode: 'none', capabilities: { skills: false, subAgents: false, approval: false },
    language: { async *stream() { yield { type: 'text-delta', id: 'answer', delta: 'answer' }; yield { type: 'finish', finishReason: 'stop' }; } } as unknown as ServerConfig['language'],
  });
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const request = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${server.port}${path}`, { ...init, headers });
  let reader: ReturnType<typeof packets> | undefined;
  try {
    const { sessionId } = await (await request('/sessions', { method: 'POST', body: '{}' })).json();
    await request(`/sessions/${sessionId}/prompt`, { method: 'POST', body: JSON.stringify({ message: 'truncate history' }) });
    for (let attempt = 0; attempt < 200 && handle.runtime.getSession(sessionId).isRunning; attempt++) await Bun.sleep(1);
    const session = handle.runtime.getSession(sessionId);
    expect(session.isRunning).toBe(false);
    expect(session.eventRetention.oldestAvailableSequence).toBeGreaterThan(1);
    const baseline = await (await request(`/sessions/${sessionId}/events/history?format=envelope`)).json();
    expect(baseline.events.every((event: { sequence: number }) => event.sequence >= session.eventRetention.oldestAvailableSequence!)).toBe(true);
    const stale = await (await request(`/sessions/${sessionId}/events/history?format=envelope&after=0`)).json();
    expect(historyValid(stale), JSON.stringify(historyValid.errors)).toBe(true);
    expect(stale).toMatchObject({ events: [], resetRequired: true, replayComplete: false });
    reader = packets(await request(`/sessions/${sessionId}/events?format=envelope&protocol=frames&after=0`));
    const frames = await reader.until(packet => packet.type === 'reset-required');
    expect(frames).toEqual([expect.objectContaining({ type: 'reset-required', reason: 'history-truncated' })]);
    await reader.close(); reader = undefined;
    const boundary = session.eventRetention.oldestAvailableSequence! - 1;
    const valid = await (await request(`/sessions/${sessionId}/events/history?format=envelope&after=${boundary}&limit=2`)).json();
    expect(valid.resetRequired).toBe(false);
    expect(valid.events).toHaveLength(2);
    expect(valid.events.every((event: { sequence: number }) => event.sequence > boundary)).toBe(true);
    expect(valid.events.some((event: { event: { type: string } }) => event.event.type.endsWith('_delta'))).toBe(false);
  } finally {
    await reader?.close(); await server.stop(true); await handle.close(); await project.close(); await rm(root, { recursive: true, force: true });
  }
}, 15_000);

type Packet = import('../src/routes/event-contract.js').SessionEventStreamPacket;

for (const outcome of ['success', 'error', 'abort'] as const) {
  test(`real Runtime and Client preserve background child progress after parent ${outcome} without reopening parent text`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'cortx-background-client-'));
    const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: crypto.randomUUID(), root,
      secretsBackend: new MemoryPluginSecretsBackend('background-client') }) });
    let release!: () => void;
    const childGate = new Promise<void>(resolve => { release = resolve; });
    let spawned = false;
    let childWaiting = false;
    let parentWaiting = false;
    const language = { async *stream(request: { messages?: Array<{ role: string; content: unknown }>; abortSignal?: AbortSignal }) {
      if (request.messages?.some(message => message.role === 'system' && JSON.stringify(message.content).includes('You are a sub-agent'))) {
        childWaiting = true;
        await Promise.race([childGate, new Promise<void>((_, reject) => {
          if (request.abortSignal?.aborted) reject(new Error('child cancelled'));
          else request.abortSignal?.addEventListener('abort', () => reject(new Error('child cancelled')), { once: true });
        })]);
        yield { type: 'text-delta', id: 'child', delta: 'background finished' };
        yield { type: 'finish', finishReason: 'stop' };
      } else if (!spawned) {
        spawned = true;
        yield { type: 'tool-input-start', id: 'background-call', toolName: 'agent' };
        yield { type: 'tool-input-delta', id: 'background-call', delta: JSON.stringify({ prompt: 'child work', run_in_background: true }) };
        yield { type: 'tool-input-end', id: 'background-call' };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        if (outcome === 'error') throw new Error('parent failed');
        if (outcome === 'abort') {
          parentWaiting = true;
          await new Promise<void>(resolve => {
            if (request.abortSignal?.aborted) resolve();
            else request.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        yield { type: 'text-delta', id: 'parent', delta: 'parent finished' };
        yield { type: 'finish', finishReason: 'stop' };
      }
    } } as unknown as ServerConfig['language'];
    const handle = createServerRuntime({ apiKey: 'local-test', projectDomain: project, language, model: 'mock',
      defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], workspaceProviderRequired: false,
      toolMode: 'none', approvalMode: 'full-access', capabilities: { skills: false, subAgents: true, approval: false },
      automationSchedulerIntervalMs: false,
    });
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
    const url = `http://127.0.0.1:${server.port}`;
    const observed: Packet[] = [];
    let replayFrame: ((frame: Packet) => void) | undefined;
    class ObservedTransport extends FetchSseTransport {
      override connect(path: string, handlers: SseHandlers) {
        if (!path.includes('/events?')) return super.connect(path, handlers);
        replayFrame = frame => handlers.onFrame(frame);
        return super.connect(path, { ...handlers, onFrame(frame) { observed.push(frame as Packet); handlers.onFrame(frame); } });
      }
    }
    const api = new CortxApiClient('local-test', url);
    const controller = new SessionController({ api, transport: new ObservedTransport('local-test', url), createInitialSession: false });
    try {
      const session = await api.createSession();
      await controller.activate(session.id);
      await settled(() => controller.getSnapshot().connection.phase === 'live');
      await controller.send('start background child');
      await settled(() => childWaiting);
      if (outcome === 'abort') {
        await settled(() => parentWaiting);
        await api.abort(session.id, { commandId: crypto.randomUUID(), expectedRuntimeIncarnation: handle.runtime.runtimeIncarnation });
      }
      await settled(() => !handle.runtime.getSession(session.id).isRunning);
      await settled(() => observed.some(packet => packet.type === 'durable-event' && ['done', 'error'].includes(packet.envelope.event.type)));
      const terminalIndex = observed.findIndex(packet => packet.type === 'durable-event' && ['done', 'error'].includes(packet.envelope.event.type));
      release();
      await settled(() => controller.store.getState().agentSessions.get('background-call')?.status !== 'running');
      const child = controller.store.getState().agentSessions.get('background-call');
      expect(child).toBeDefined();
      if (outcome !== 'abort') {
        expect(child?.status).toBe('completed');
        expect(child?.progress).toContain('background finished');
        const index = observed.findIndex(packet => packet.type === 'stream-frame' && packet.frame.event.type === 'agent_progress' && packet.frame.event.text.includes('background finished'));
        expect(index).toBeGreaterThan(terminalIndex);
        const frame = observed[index];
        const state = controller.store.getState();
        replayFrame!(frame);
        // A duplicate durable packet flushes queued deltas synchronously, before
        // unrelated session projections can replace the store snapshot.
        replayFrame!(observed[terminalIndex]);
        expect(controller.store.getState()).toBe(state);
      } else {
        expect(child?.status).toBe('error');
        expect(observed.some(packet => packet.type === 'stream-frame' && packet.frame.event.type === 'agent_progress' && packet.frame.event.text.includes('background finished'))).toBe(false);
      }
      expect(controller.store.getState().messages.currentText).toBe('');
      expect(controller.store.getState().messages.turns.some(turn => turn.content.includes('background finished'))).toBe(false);
      const durable = handle.runtime.getEventEnvelopeHistory(session.id);
      for (const packet of observed) {
        expect(packetValid(packet), JSON.stringify(packetValid.errors)).toBe(true);
        if (packet.type === 'stream-frame') {
          expect(durable.some(envelope => envelope.sequence === packet.frame.afterSequence)).toBe(true);
          expect(packet.frame.afterSequence).toBeLessThanOrEqual(durable.at(-1)!.sequence);
        }
      }
    } finally {
      release(); controller.close(); await server.stop(true); await handle.close(); await project.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);
}

async function settled(predicate: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error('Lifecycle socket fixture did not settle');
}

// The Client still uses real fetch. Inspect clones at its transport boundary so
// both generated wire schemas and the actual Client's decoding are exercised.
async function lifecycleFixture() {
  const root = await mkdtemp(join(tmpdir(), 'cortx-lifecycle-client-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: crypto.randomUUID(), root, secretsBackend: new MemoryPluginSecretsBackend('lifecycle-client'),
  }) });
  const control = { mode: 'finish' as 'finish' | 'wait' | 'ask' | 'stream', waiting: false };
  const language: ServerConfig['language'] = {
    async *stream(request) {
      if (control.mode === 'stream') {
        yield { type: 'text-delta', id: 'live', delta: liveDelta };
        control.mode = 'wait';
      }
      if (control.mode === 'ask') {
        control.mode = 'finish';
        yield { type: 'tool-input-start', id: 'question-call', toolName: 'question' };
        yield { type: 'tool-input-delta', id: 'question-call', delta: '{}' };
        yield { type: 'tool-input-end', id: 'question-call' };
        yield { type: 'finish', finishReason: 'tool-calls' };
        return;
      }
      if (control.mode === 'wait') {
        control.waiting = true;
        await new Promise<void>(resolve => {
          if (request.abortSignal?.aborted) resolve();
          else request.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
        control.waiting = false;
      }
      yield { type: 'finish', finishReason: 'stop' };
    },
  } as ServerConfig['language'];
  let store = new FileDurableRunStore(join(root, 'runs'));
  function start() {
    const runtime = new CortxRuntime({ language: language!, model: 'mock', projectDomain: project,
      defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none', durableStore: store,
      capabilities: { skills: false, subAgents: false, approval: false },
      tools: [{ name: 'question', inputSchema: { type: 'object' }, execute: async (_input, ctx) => ({ success: true, output: await ctx.askUser!('Continue?') }) }],
    });
    const handle = createServerRuntime({ apiKey: 'local-test', projectDomain: project, language, model: 'mock',
      runtime: { value: runtime, ownership: 'owned' }, defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
      workspaceProviderRequired: false, automationSchedulerIntervalMs: false,
      toolMode: 'none', approvalMode: 'full-access', capabilities: { skills: false, subAgents: false, approval: false },
      sessionFeeds: { maxConnectionsPerPrincipal: 2 },
    });
    const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
    return { handle, socket };
  }
  let running = start();
  const successful = new Set<string>();
  const errors = new Map<string, Set<number>>();
  const inspect: typeof fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const operation = LIFECYCLE_HTTP_OPERATIONS.find(op => op.method === method && op.path === url.pathname) ??
      LIFECYCLE_HTTP_OPERATIONS.find(op => op.method === method &&
      new RegExp(`^${op.path.replace(/:[A-Za-z]+/g, '[^/]+')}$`).test(url.pathname));
    if (operation?.request && init?.body && typeof init.body === 'string') {
      const valid = validator(operation.request);
      expect(valid(JSON.parse(init.body)), JSON.stringify(valid.errors)).toBe(true);
    }
    const response = await fetch(input, init);
    if (operation && !response.headers.get('content-type')?.includes('text/event-stream')) {
      const body = await response.clone().json();
      const valid = validator(response.ok ? operation.response : 'Error');
      expect(valid(body), `${operation.operationId}: ${JSON.stringify(valid.errors)}`).toBe(true);
      if (response.ok) successful.add(operation.operationId);
      else errors.set(operation.operationId, new Set([...(errors.get(operation.operationId) ?? []), response.status]));
    }
    return response;
  }, { preconnect: fetch.preconnect });
  return {
    root, control, successful, errors, inspect,
    get handle() { return running.handle; }, get store() { return store; },
    get url() { return `http://127.0.0.1:${running.socket.port}`; },
    async disconnectSockets() {
      const port = running.socket.port;
      await running.socket.stop(true);
      running.socket = Bun.serve({ hostname: '127.0.0.1', port,
        fetch: request => running.handle.app.fetch(request, { remoteAddress: '127.0.0.1' }),
      });
    },
    client() { return new CortxApiClient('local-test', this.url, inspect); },
    async restart(nextStore: FileDurableRunStore) {
      await running.socket.stop(true); await running.handle.close();
      store = nextStore; store.releaseOwnership(); running = start();
      await running.handle.runtime.restoreDurableSessions();
    },
    async close() {
      await running.socket.stop(true); await running.handle.close(); await project.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('remote lost-response retry observes the same receipt and an explicit new intent executes once more', async () => {
  const f = await lifecycleFixture();
  const session = await f.client().createSession();
  const bodies: Array<Record<string, unknown>> = [];
  let loseResponse = true;
  const remote = new RemoteRuntimeClient({ baseUrl: f.url, apiKey: 'local-test', fetch: async (input, init) => {
    if (String(input).endsWith('/prompt')) bodies.push(JSON.parse(String(init?.body)));
    const response = await f.inspect(input, init);
    if (String(input).endsWith('/prompt') && loseResponse) {
      loseResponse = false;
      await response.arrayBuffer();
      throw new Error('response lost after acceptance');
    }
    return response;
  } });
  try {
    await expect(remote.prompt(session.id, 'intent')).rejects.toThrow('response lost');
    await settled(() => !f.handle.runtime.getSession(session.id).isRunning);
    await remote.prompt(session.id, 'intent');
    expect(bodies[0]?.commandId).toEqual(expect.any(String));
    expect(bodies[1]).toMatchObject({ commandId: bodies[0]!.commandId, expectedRuntimeIncarnation: session.runtimeIncarnation, retryOnly: true });
    expect(f.handle.runtime.getEventHistory(session.id).filter(event => event.type === 'input_submitted')).toHaveLength(1);
    await remote.prompt(session.id, 'intent', { newIntent: true });
    await settled(() => !f.handle.runtime.getSession(session.id).isRunning);
    expect(bodies[2]?.commandId).not.toBe(bodies[0]!.commandId);
    expect(f.handle.runtime.getEventHistory(session.id).filter(event => event.type === 'input_submitted')).toHaveLength(2);
  } finally { await remote.close(); await f.close(); }
});

test('SessionController restart keeps an unknown intent fenced until explicit user confirmation', async () => {
  const f = await lifecycleFixture();
  const session = await f.client().createSession();
  const bodies: Array<Record<string, unknown>> = [];
  let loseResponse = true;
  const fetcher = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const path = input instanceof Request ? input.url : String(input);
    if (path.endsWith('/prompt')) bodies.push(JSON.parse(String(init?.body)));
    const response = await f.inspect(`${f.url}${path}`, init);
    if (path.endsWith('/prompt') && loseResponse) {
      loseResponse = false;
      await response.arrayBuffer();
      throw new Error('response lost');
    }
    return response;
  }, { preconnect: fetch.preconnect });
  class NoStream extends FetchSseTransport {
    override connect() { return { close() {}, done: Promise.resolve() }; }
  }
  const controller = new SessionController({ api: new CortxApiClient('local-test', '', fetcher), transport: new NoStream() });
  try {
    await controller.activate(session.id);
    await expect(controller.send('restart intent')).rejects.toThrow('response lost');
    await settled(() => !f.handle.runtime.getSession(session.id).isRunning);
    await f.restart(f.store);
    await controller.activate(session.id);
    await expect(controller.send('restart intent')).rejects.toThrow('Runtime incarnation changed');
    const recovery = controller.getSnapshot().commandRecovery;
    expect(recovery).toMatchObject({ sessionId: session.id, command: { action: 'prompt', message: 'restart intent' } });
    expect(bodies[1]).toMatchObject({ commandId: bodies[0]!.commandId, expectedRuntimeIncarnation: session.runtimeIncarnation, retryOnly: true });
    expect(f.handle.runtime.getEventHistory(session.id).filter(event => event.type === 'input_submitted')).toHaveLength(1);
    await controller.recoverCommand(recovery!, 'new-confirmed');
    await settled(() => !f.handle.runtime.getSession(session.id).isRunning);
    expect(bodies[2]?.commandId).not.toBe(bodies[0]!.commandId);
    expect(bodies[2]?.expectedRuntimeIncarnation).toBe(f.handle.runtime.runtimeIncarnation);
    expect(f.handle.runtime.getEventHistory(session.id).filter(event => event.type === 'input_submitted')).toHaveLength(2);
  } finally { controller.close(); await f.close(); }
});

test('HTTP unknown receipts are nonretryable and generated command schemas expose retryOnly', async () => {
  const f = await lifecycleFixture();
  try {
    const session = await f.client().createSession();
    const response = await f.inspect(`${f.url}/sessions/${session.id}/prompt`, { method: 'POST', headers,
      body: JSON.stringify({ message: 'never sent', commandId: 'unknown', expectedRuntimeIncarnation: session.runtimeIncarnation, retryOnly: true }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { retryable: false, details: { reason: 'command_receipt_unavailable' } } });
    expect(f.handle.runtime.getEventHistory(session.id).filter(event => event.type === 'input_submitted')).toHaveLength(0);
    expect(JSON.stringify(api.components.schemas)).toContain('retryOnly');
    const malformed = await fetch(`${f.url}/sessions/${session.id}/abort`, { method: 'POST', headers,
      body: JSON.stringify({ commandId: 'invalid', expectedRuntimeIncarnation: session.runtimeIncarnation, retryOnly: 'true' }),
    });
    expect(malformed.status).toBe(400);
  } finally { await f.close(); }
});

test('Remote frames deliver live inner text deltas over a real server before model completion', async () => {
  const f = await lifecycleFixture();
  const session = await f.client().createSession();
  const events: Array<{ type: string; delta?: string }> = [];
  const remote = new RemoteRuntimeClient({ baseUrl: f.url, apiKey: 'local-test' });
  let resets = 0;
  const subscription = await remote.connectEvents(session.id, event => events.push(event), { onReset() { resets++; } });
  try {
    f.control.mode = 'stream';
    await remote.prompt(session.id, 'stream now');
    await settled(() => f.control.waiting);
    await settled(() => events.some(event => event.type === 'text_delta'));
    expect(events).toContainEqual({ type: 'text_delta', delta: liveDelta });
    expect(f.handle.runtime.getSession(session.id).isRunning).toBe(true);
    expect(events.some(event => ['durable-event', 'stream-frame', 'replay-complete'].includes(event.type))).toBe(false);
    await f.disconnectSockets();
    await settled(() => resets >= 2);
    await remote.abort(session.id);
    f.control.mode = 'stream';
    await remote.prompt(session.id, 'after disconnect');
    await settled(() => events.filter(event => event.type === 'text_delta').length === 2);
    await remote.abort(session.id);
    await subscription.close();
    const closedCount = events.length;
    f.control.mode = 'finish';
    await f.handle.runtime.prompt(session.id, 'after subscription close');
    await settled(() => !f.handle.runtime.getSession(session.id).isRunning);
    expect(events).toHaveLength(closedCount);
  } finally {
    await remote.abort(session.id);
    await subscription.close();
    await remote.close();
    await f.close();
  }
});

test('real Client validates lifecycle detail and all seven commands including queued cancellation, interrupted resume and question answer', async () => {
  const f = await lifecycleFixture();
  let client = f.client();
  let interactionReader: ReturnType<typeof packets> | undefined;
  try {
    const session = await client.createSession();
    const id = session.id;
    const mounted = new Set(f.handle.app.routes.map(({ method, path }) => `${method} ${path}`));
    for (const operation of LIFECYCLE_HTTP_OPERATIONS) expect(mounted.has(`${operation.method} ${operation.path}`)).toBe(true);
    const command = () => ({ commandId: crypto.randomUUID(), expectedRuntimeIncarnation: f.handle.runtime.runtimeIncarnation });
    expect((await client.getSession(id)).id).toBe(id);
    f.control.mode = 'wait';
    await client.prompt(id, 'Work and wait', command());
    await settled(() => f.control.waiting);
    await client.steer(id, 'Keep read-only', command());
    await client.followUp(id, 'Then summarize', 'queued', command());
    await client.cancelFollowUp(id, 'queued', command());
    const target = (await client.getSession(id)).runId!;
    await client.followUp(id, 'Focus on risks', 'urgent', command());
    await expect(client.promoteFollowUp(id, 'urgent', { ...command(), expectedRunId: target + 1 })).rejects.toMatchObject({ status: 409 });
    const upgrade = { ...command(), expectedRunId: target };
    await client.promoteFollowUp(id, 'urgent', upgrade);
    const updated = await client.promoteFollowUp(id, 'urgent', { ...upgrade, retryOnly: true });
    expect(updated.inputReceipts?.filter(item => item.inputId === 'urgent')).toMatchObject([{ mode: 'steer' }]);
    expect((await client.getSession(id)).queuedInputs).toEqual([]);
    await client.followUp(id, 'Then summarize', 'queued-after-cancel', command());
    const snapshot = await f.store.loadRuntimeSession(id);
    const checkpoint = await f.store.loadCheckpoint(id);
    expect(checkpoint?.state.terminal).toBe(false);
    const restored = new FileDurableRunStore(join(f.root, 'crash-copy'));
    await restored.saveRuntimeSession(snapshot!); await restored.saveCheckpoint(checkpoint!);
    for (const envelope of await f.store.listEventEnvelopes(id)) await restored.saveEventEnvelope(envelope);
    f.control.mode = 'finish';
    await client.abort(id, command());
    await f.restart(restored); client = f.client();
    expect((await client.getSession(id)).resumable).toBe(true);
    await client.resume(id, command());
    await settled(() => !f.handle.runtime.getSession(id).isRunning);
    // Answering is an explicit host capability, not implied by reading Session metadata.
    const interactionResponse = await fetch(`${f.url}/sessions/${id}/events?format=envelope&protocol=frames&interaction=finite-v1`, { headers });
    expect(interactionResponse.status).toBe(200);
    interactionReader = packets(interactionResponse);
    await interactionReader.until(packet => packet.type === 'replay-complete');
    f.control.mode = 'ask';
    await client.prompt(id, 'Ask me', command());
    await settled(() => Boolean(f.handle.runtime.getSession(id).pendingInteraction));
    expect((await client.getSession(id)).runPhase).toBe('waiting_user');
    const expectedRequest = f.handle.runtime.getSession(id).pendingInteraction!;
    await client.answer(id, expectedRequest.requestId, 'yes', command(), expectedRequest);
    await settled(() => !f.handle.runtime.getSession(id).isRunning);
    expect((await client.getSession(id)).isRunning).toBe(false);
    await client.getEventHistory(id, { limit: 2 });
    await expect(client.resume(id, command())).rejects.toMatchObject({ status: 409 });
    await expect(client.answer(id, 'absent', 'yes', command(), expectedRequest)).rejects.toMatchObject({ status: 409 });
    await expect(client.getSession('absent')).rejects.toMatchObject({ status: 404 });
    expect([...f.successful].sort()).toEqual(['getSession', 'getEventHistory', 'promptSession', 'steerSession', 'followUpSession', 'promoteFollowUp', 'cancelFollowUp', 'abortSession', 'resumeSession', 'answerSession'].sort());
    for (const operation of LIFECYCLE_HTTP_OPERATIONS) {
      const path = operation.path.replace(':id', id).replace(':inputId', 'queued-after-cancel');
      const response = await f.inspect(`${f.url}${path}`, { method: operation.method, headers: { Authorization: 'Bearer invalid-test-key' } });
      expect(response.status, operation.operationId).toBe(401);
      expect(f.errors.get(operation.operationId)?.has(401)).toBe(true);
      if (operation.request) {
        const malformed = { message: 'input', toolCallId: 'question', response: 'yes', commandId: 12 };
        expect(validator(operation.request)(malformed), operation.operationId).toBe(false);
        const invalid = await fetch(`${f.url}${path}`, { method: operation.method, headers, body: JSON.stringify(malformed) });
        expect(invalid.status, operation.operationId).toBe(400);
        expect(errorValid(await invalid.json()), JSON.stringify(errorValid.errors)).toBe(true);
        const generated = api.paths[operation.path.replace(/:([A-Za-z]+)/g, '{$1}')].post;
        expect(generated.parameters.map(parameter => parameter.name)).toEqual([
          'id', ...(['cancelFollowUp', 'promoteFollowUp'].includes(operation.operationId) ? ['inputId'] : []),
          'Idempotency-Key', 'If-Runtime-Incarnation',
        ]);
      }
    }
  } finally { await interactionReader?.close(); await f.close(); }
}, 20_000);

test('real Client baseline and SSE feed cover live changes, reconnect replay, tombstones and cursor reset', async () => {
  const f = await lifecycleFixture();
  const client = f.client();
  const subscriptions: SseSubscription[] = [];
  const valid = validator('FeedPacket');
  const connect = (path: string) => {
    const frames: SessionFeedStreamPacket[] = [];
    const errors: unknown[] = [];
    const subscription = new FetchSseTransport('local-test', f.url, f.inspect).connect(path, {
      onFrame: frame => frames.push(frame as SessionFeedStreamPacket), onDisconnect: error => { if (error) errors.push(error); },
    });
    subscriptions.push(subscription);
    return { frames, errors, subscription };
  };
  try {
    const baseline = await client.getSessionBaseline();
    const live = connect(`/sessions/feed?after=${encodeURIComponent(baseline.cursor)}`);
    await settled(() => live.frames.some(frame => frame.type === 'replay-complete'));
    const session = await client.createSession();
    await settled(() => live.frames.some(frame => frame.type === 'session-change' && frame.sessionId === session.id));
    const current = await client.getSessionBaseline();
    expect(current.sessions.some(summary => summary.id === session.id)).toBe(true);
    expect(JSON.stringify(current)).not.toMatch(/creatorPrincipalId|workingDirectory/);
    await client.deleteSession(session.id);
    await settled(() => live.frames.some(frame => frame.type === 'session-change' && frame.changeType === 'removed'));
    live.subscription.close(); await live.subscription.done;
    const replay = connect(`/sessions/feed?after=${encodeURIComponent(baseline.cursor)}`);
    await settled(() => replay.frames.some(frame => frame.type === 'replay-complete'));
    const changes = replay.frames.filter(frame => frame.type === 'session-change');
    expect(changes.some(frame => frame.changeType === 'added' && frame.sessionId === session.id)).toBe(true);
    expect(changes.some(frame => frame.changeType === 'removed' && frame.sessionId === session.id)).toBe(true);
    expect(changes).toEqual(live.frames.filter(frame => frame.type === 'session-change'));
    const expired = connect('/sessions/feed?after=other-incarnation:0');
    await expired.subscription.done;
    expect(expired.frames).toEqual([expect.objectContaining({ type: 'reset-required', reason: 'cursor-expired' })]);
    expect(expired.errors).toEqual([]);
    for (const stream of [live, replay, expired]) for (const frame of stream.frames) {
      expect(valid(frame), JSON.stringify(valid.errors)).toBe(true);
      expect(JSON.stringify(frame)).not.toMatch(/creatorPrincipalId|workingDirectory/);
    }
    const events: Packet[] = [];
    const eventSub = new FetchSseTransport('local-test', f.url, f.inspect).connect(`/sessions/${(await client.createSession()).id}/events?format=envelope&protocol=frames`, { onFrame: frame => events.push(frame as Packet) });
    subscriptions.push(eventSub);
    await settled(() => events.some(frame => frame.type === 'replay-complete'));
    for (const frame of events) expect(packetValid(frame), JSON.stringify(packetValid.errors)).toBe(true);
    expect(f.successful.has('getSessionBaseline')).toBe(true);
    // Two open streams exhaust this principal's shared feed/event limiter.
    const limited = await f.inspect(`${f.url}/sessions/feed`, { headers });
    expect(limited.status).toBe(429);
    expect(f.errors.get('streamSessionFeed')?.has(429)).toBe(true);
  } finally {
    for (const subscription of subscriptions) subscription.close();
    await Promise.all(subscriptions.map(subscription => subscription.done));
    await f.close();
  }
}, 20_000);

function packets(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const pending: Packet[] = [];
  let buffer = '';
  return {
    async until(done: (packet: Packet) => boolean): Promise<Packet[]> {
      const found: Packet[] = [];
      while (true) {
        while (pending.length) {
          const packet = pending.shift()!;
          found.push(packet);
          if (done(packet)) return found;
        }
        const next = await reader.read();
        if (next.done) throw new Error('SSE ended before expected packet');
        buffer += decoder.decode(next.value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          const data = block
            .split('\n')
            .find((line) => line.startsWith('data:'))
            ?.slice(5)
            .trim();
          if (!data) continue;
          const packet = JSON.parse(data) as Packet;
          expect(packetValid(packet), JSON.stringify(packetValid.errors)).toBe(true);
          const id = block
            .split('\n')
            .find((line) => line.startsWith('id:'))
            ?.slice(3)
            .trim();
          if (packet.type === 'durable-event') expect(id).toBe(`e:${packet.envelope.sequence}`);
          if (packet.type === 'stream-frame') expect(id).toBe(`f:${packet.frame.runId}:${packet.frame.offset}`);
          pending.push(packet);
        }
      }
    },
    close: () => reader.cancel(),
  };
}
