import { expect, test } from 'bun:test';
import type { AgentEvent } from '@cortx-ai/sdk';
import { RemoteRuntimeClient } from '../src/session/remote-runtime-client.js';

const encoder = new TextEncoder();
const envelope = (sequence: number, event: AgentEvent, runId = 1) => ({ sequence, timestamp: sequence, sessionId: 's', runId, event });
const detail = (runtimeIncarnation = 'one', projectionAsOfSequence = 1) => ({ id: 's', runtimeIncarnation, projectionAsOfSequence, pendingInteraction: null });
const history = (runtimeIncarnation: string, events: ReturnType<typeof envelope>[]) => Response.json({
  runtimeIncarnation, events, retention: { oldestAvailableSequence: events[0]?.sequence ?? null, lastAvailableSequence: events.at(-1)?.sequence ?? 0 },
});
const wire = (value: unknown) => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('fixture timeout')), 2000); })]); }
  finally { clearTimeout(timer); }
}
function stream(packets: unknown[], cancelled = () => {}, closed = false): Response {
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (const packet of packets) controller.enqueue(wire(packet));
    if (closed) controller.close();
  }, cancel: cancelled }));
}
const frame = (runtimeIncarnation: string, afterSequence: number, delta: string, runId = 1) => ({ type: 'stream-frame', frame: {
  kind: 'frame', sessionId: 's', runtimeIncarnation, runId, offset: 1, afterSequence, timestamp: 1,
  event: { type: 'text_delta', delta },
} });

test('expired/reset history is replaced before new-incarnation frames; old connection bytes cannot reappear', async () => {
  const signal = new AbortController();
  const urls: string[] = [];
  const resets: string[] = [];
  const deltas: string[] = [];
  let epoch = 0;
  let cancellations = 0;
  const client = new RemoteRuntimeClient({ baseUrl: 'http://fixture.invalid', apiKey: 'key', fetch: async input => {
    const url = new URL(input); urls.push(url.toString());
    const incarnation = epoch ? 'two' : 'one';
    const sequence = epoch ? 8 : 1;
    if (url.pathname.endsWith('/history')) return history(incarnation, [envelope(sequence, { type: 'turn_start', iteration: 1 }, epoch ? 2 : 1)]);
    if (url.pathname.endsWith('/s')) return Response.json({ session: detail(incarnation, sequence) });
    if (epoch++ === 0) return stream([
      { type: 'reset-required', reason: 'history-truncated', runtimeIncarnation: 'two' },
      frame('one', 1, 'late old bytes'),
    ], () => { cancellations++; });
    return stream([frame('one', 8, 'wrong incarnation', 2), frame('two', 8, 'current', 2)], () => { cancellations++; });
  } });
  const subscription = await client.connectEvents('s', event => {
    if (event.type === 'text_delta') { deltas.push(event.delta); signal.abort(); }
  }, { signal: signal.signal, interaction: 'finite-v1', onReset(session) {
    resets.push(session.runtimeIncarnation);
    session.runtimeIncarnation = 'consumer mutation must not corrupt cursor';
  } });
  await within(subscription.closed);
  await client.close();
  expect(resets).toEqual(['one', 'two']);
  expect(deltas).toEqual(['current']);
  expect(cancellations).toBe(2);
  expect(urls.filter(url => url.includes('/events?')).every(url => url.includes('interaction=finite-v1'))).toBe(true);
});

test('external abort before a pending history response cancels it without resetting or replaying', async () => {
  const pending = deferred<Response>();
  const requested = deferred<void>();
  const signal = new AbortController();
  let resets = 0, cancels = 0, events = 0;
  const client = new RemoteRuntimeClient({ baseUrl: 'http://fixture.invalid', apiKey: 'key', fetch: async input => {
    if (new URL(input).pathname.endsWith('/history')) { requested.resolve(); return pending.promise; }
    return Response.json({ session: detail() });
  } });
  const connecting = client.connectEvents('s', () => { events++; }, { signal: signal.signal, onReset() { resets++; } }).catch(error => error);
  await requested.promise;
  signal.abort(new Error('caller closed'));
  pending.resolve(stream([], () => { cancels++; }));
  expect(await connecting).toBeInstanceOf(Error);
  await client.close();
  expect({ resets, cancels, events }).toEqual({ resets: 0, cancels: 1, events: 0 });
});

test('server deletion during EOF recovery terminates visibly instead of reviving the session', async () => {
  let baselineReads = 0, eventReads = 0;
  const errors: string[] = [];
  const client = new RemoteRuntimeClient({ baseUrl: 'http://fixture.invalid', apiKey: 'key', fetch: async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('/history')) return history('one', []);
    if (path.endsWith('/s')) return ++baselineReads === 1 ? Response.json({ session: detail() })
      : Response.json({ error: { code: 'session_not_found', message: 'Session deleted' } }, { status: 404 });
    eventReads++;
    return stream([], undefined, true);
  } });
  const subscription = await client.connectEvents('s', event => { if (event.type === 'error') errors.push(event.error.message); });
  await within(subscription.closed);
  await client.close();
  expect(errors).toEqual(['Session deleted']);
  expect({ baselineReads, eventReads }).toEqual({ baselineReads: 2, eventReads: 1 });
});

test('fresh replay watermark fences answered queued requests without dropping history or a newer request', async () => {
  const refreshStarted = deferred<void>();
  const refreshed = deferred<Response>();
  const delivered = deferred<void>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let baselineReads = 0;
  let watermark = 0;
  const pending = new Set<string>();
  const observed: string[] = [];
  const request = (requestId: string): AgentEvent => ({ type: 'user_request', request: { requestId, kind: 'question', prompt: 'choose' } });
  const client = new RemoteRuntimeClient({ baseUrl: 'http://fixture.invalid', apiKey: 'key', fetch: async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('/history')) return history('one', [envelope(1, { type: 'turn_start', iteration: 1 }), envelope(2, request('history')), envelope(3, { type: 'user_answer', toolCallId: 'history', response: 'done' })]);
    if (path.endsWith('/s')) {
      if (++baselineReads === 1) return Response.json({ session: detail('one', 1) });
      refreshStarted.resolve(); return refreshed.promise;
    }
    return new Response(new ReadableStream<Uint8Array>({ start(value) {
      controller = value;
      controller.enqueue(wire({ type: 'replay-complete', runtimeIncarnation: 'one', lastSequence: 3 }));
    } }));
  } });
  const subscription = await client.connectEvents('s', (event, source) => {
    if (event.type === 'user_request') observed.push(event.request.requestId);
    if (source && 'sequence' in source && source.sequence > watermark) {
      if (event.type === 'user_request') pending.add(event.request.requestId);
      if (event.type === 'user_answer') pending.delete(event.toolCallId);
    }
    if (event.type === 'user_request' && event.request.requestId === 'new') delivered.resolve();
  }, { onReset() { pending.clear(); watermark = 0; }, onReplayComplete(session) {
    watermark = session.projectionAsOfSequence;
    pending.clear(); // fresh baseline has no live pending interaction
  } });
  await within(refreshStarted.promise);
  controller.enqueue(wire({ type: 'durable-event', envelope: envelope(4, request('answered-during-refresh')) }));
  controller.enqueue(wire({ type: 'durable-event', envelope: envelope(5, { type: 'user_answer', toolCallId: 'answered-during-refresh', response: 'done' }) }));
  refreshed.resolve(Response.json({ session: detail('one', 5) }));
  controller.enqueue(wire({ type: 'durable-event', envelope: envelope(6, request('new')) }));
  await within(delivered.promise);
  await subscription.close(); await client.close();
  expect(watermark).toBe(5);
  expect([...pending]).toEqual(['new']);
  expect(observed).toEqual(['history', 'answered-during-refresh', 'new']);
});

test('successful live epochs reset the consecutive failure budget and recovery includes failed baseline fetch', async () => {
  const signal = new AbortController();
  let baselines = 0, connections = 0;
  let recovered = false;
  const client = new RemoteRuntimeClient({ baseUrl: 'http://fixture.invalid', apiKey: 'key', fetch: async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('/history')) return history('one', []);
    if (path.endsWith('/s')) {
      if (++baselines === 2) throw new TypeError('temporary connection refused');
      return Response.json({ session: detail() });
    }
    connections++;
    if (connections === 5) return stream([frame('one', 0, 'after four disconnects')]);
    return stream([{ type: 'replay-complete', runtimeIncarnation: 'one', lastSequence: 0 }], undefined, true);
  } });
  const subscription = await client.connectEvents('s', event => {
    if (event.type === 'text_delta') { recovered = true; signal.abort(); }
  }, { signal: signal.signal });
  await within(subscription.closed);
  await client.close();
  expect(recovered).toBe(true);
  expect(connections).toBe(5);
  expect(baselines).toBe(6);
});

test('continuous failures without replay completion exhaust a finite retry budget', async () => {
  let connections = 0;
  const errors: string[] = [];
  const client = new RemoteRuntimeClient({ baseUrl: 'http://fixture.invalid', apiKey: 'key', fetch: async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('/history')) return history('one', []);
    if (path.endsWith('/s')) return Response.json({ session: detail() });
    connections++;
    return stream([], undefined, true);
  } });
  const subscription = await client.connectEvents('s', event => { if (event.type === 'error') errors.push(event.error.message); });
  await within(subscription.closed);
  await client.close();
  expect(connections).toBe(3);
  expect(errors).toEqual(['Remote event stream exhausted bounded recovery']);
});

test('the TUI never resets a usable projection with a partial baseline', async () => {
  const seen: number[] = [];
  let attempts = 0;
  const client = new RemoteRuntimeClient({ baseUrl: 'http://fixture.invalid', apiKey: 'key', fetch: async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('/s')) return Response.json({ session: detail('one', 3) });
    if (path.endsWith('/history')) return history('one', (++attempts === 1 ? [1, 3] : [1, 2, 3])
      .map(iteration => envelope(iteration, { type: 'turn_start', iteration })));
    return stream([]);
  } });
  try {
    const subscription = await client.connectEvents('s', event => {
      if (event.type === 'turn_start') seen.push(event.iteration);
    }, { onReset() { seen.push(0); } });
    expect(seen).toEqual([0, 1, 2, 3]);
    await subscription.close();
  } finally { await client.close(); }
});
