import { greeting } from './locales/zh-CN';
import { expect, test } from 'bun:test';
import { FetchSseTransport } from '../src/session/sse-transport.js';
import { RemoteRuntimeClient } from '../src/session/remote-runtime-client.js';
import { HttpProductTransport } from '../src/http/product-http-transport.js';
import { consumeSse, SSE_MAX_FRAME_BYTES } from '../src/http/sse-reader.js';

const encoder = new TextEncoder();
function response(chunks: Uint8Array[], onCancel = () => {}) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk); },
    cancel: onCancel,
  }));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for stream event')), 1000);
    })]);
  } finally { clearTimeout(timer); }
}

test('session transport handles split CRLF and UTF-8 without splitting a multiline frame', async () => {
  const frames: unknown[] = [];
  const delivered = deferred<void>();
  const bytes = encoder.encode(`data: {"text":\r\ndata: "${greeting}"}\r\n\r\n`);
  const transport = new FetchSseTransport('', '', async () => response([...bytes].map(byte => new Uint8Array([byte]))));
  const subscription = transport.connect('/events', { onFrame: value => { frames.push(value); delivered.resolve(); } });
  try { await within(delivered.promise); }
  finally { subscription.close(); await subscription.done; }
  expect(frames).toEqual([{ text: greeting }]);
});

test('session close before response cancels the late body once without opening or delivering it', async () => {
  const pending = deferred<Response>();
  let opens = 0;
  let cancels = 0;
  const frames: unknown[] = [];
  const transport = new FetchSseTransport('', '', () => pending.promise);
  const subscription = transport.connect('/events', { onOpen: () => { opens++; }, onFrame: value => frames.push(value) });
  subscription.close();
  pending.resolve(response([encoder.encode('data: {"late":true}\n\n')], () => { cancels++; }));
  await subscription.done;
  subscription.close();
  expect({ opens, cancels, frames }).toEqual({ opens: 0, cancels: 1, frames: [] });
});

test('session transport rejects an oversized unterminated UTF-8 frame and releases the body', async () => {
  let cancels = 0;
  const disconnected = deferred<unknown>();
  const transport = new FetchSseTransport('', '', async () => response([
    encoder.encode(`data: ${greeting[0]!.repeat(Math.ceil(SSE_MAX_FRAME_BYTES / 3))}`),
  ], () => { cancels++; }));
  const subscription = transport.connect('/events', { onFrame() {}, onDisconnect: disconnected.resolve });
  let error: unknown;
  try { error = await within(disconnected.promise); }
  finally { subscription.close(); await subscription.done; }
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain('byte limit');
  expect(cancels).toBe(1);
});

test('a near-limit legal multibyte input still fits after durable envelope wrapping', async () => {
  const message = greeting[0]!.repeat(Math.floor((1024 * 1024 - 30) / 3));
  expect(encoder.encode(JSON.stringify({ message })).byteLength).toBeLessThan(1024 * 1024);
  const frame = { type: 'durable-event', envelope: {
    sequence: 1, timestamp: 1, sessionId: 'session', runId: 1, runtimeIncarnation: 'runtime',
    event: { type: 'input_submitted', sessionId: 'session', source: 'prompt', message: { role: 'user', content: message } },
  } };
  const bytes = encoder.encode(`data: ${JSON.stringify(frame)}\n\n`);
  expect(bytes.byteLength).toBeGreaterThan(1024 * 1024);
  const delivered = deferred<unknown>();
  const transport = new FetchSseTransport('', '', async () => response([bytes]));
  const subscription = transport.connect('/events', { onFrame: delivered.resolve });
  try { expect(await within(delivered.promise)).toEqual(frame); }
  finally { subscription.close(); await subscription.done; }
});

test('shared framing flushes an EOF tail once and cancels a reader when its callback throws', async () => {
  const frames: string[] = [];
  const bytes = encoder.encode(`:comment\rdata: first\r\ndata:  second\n\ndata: ${greeting}`);
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
    controller.close();
  } });
  await consumeSse(body, value => { frames.push(value); }, new AbortController().signal);
  expect(frames).toEqual(['first\n second', greeting]);
  let cancels = 0;
  const throwingBody = response([encoder.encode('data: one\n\ndata: two\n\n')], () => { cancels++; }).body!;
  await expect(consumeSse(throwingBody, () => { throw new Error('consumer failure'); }, new AbortController().signal)).rejects.toThrow('consumer failure');
  expect(cancels).toBe(1);
  expect(throwingBody.locked).toBe(false);
});

test('shared framing bounds a many-line frame, including CRLF wire bytes', async () => {
  let cancels = 0;
  const bytes = encoder.encode('data:x\r\n'.repeat(Math.floor(SSE_MAX_FRAME_BYTES / 8) + 1));
  await expect(consumeSse(response([bytes], () => { cancels++; }).body!, () => {}, new AbortController().signal)).rejects.toThrow('byte limit');
  expect(cancels).toBe(1);
});

test('projection consumes the same split framing and stops at reset before later frames', async () => {
  const events: unknown[] = [];
  const resets: unknown[] = [];
  let cancels = 0;
  const values = [
    { type: 'projection-commit', cursor: 'cursor-1', text: greeting },
    { type: 'reset-required', currentCursor: 'cursor-2' },
    { type: 'projection-commit', cursor: 'must-not-deliver' },
  ];
  const bytes = encoder.encode(values.map(value => `data: ${JSON.stringify(value)}\r\n\r\n`).join(''));
  const transport = new HttpProductTransport({ request: async () => response([...bytes].map(byte => new Uint8Array([byte])), () => { cancels++; }) });
  const subscription = transport.subscribe({ subscriptionId: 'test', useCaseId: 'uc.product.feed', scopes: [] }, {
    onEvent: value => events.push(value), onReset: value => resets.push(value),
  });
  await within(subscription.done);
  transport.close();
  expect(events).toEqual([values[0]]);
  expect(resets).toEqual(['cursor-2']);
  expect(cancels).toBe(1);
});

test('projection close cancels an idle reader and a late response without callbacks', async () => {
  for (const pendingResponse of [false, true]) {
    const pending = deferred<Response>();
    const requested = deferred<void>();
    let cancels = 0;
    const events: unknown[] = [];
    const body = response([], () => { cancels++; });
    const transport = new HttpProductTransport({ request: async () => {
      requested.resolve();
      return pendingResponse ? pending.promise : body;
    } });
    const subscription = transport.subscribe({ subscriptionId: 'test', useCaseId: 'uc.product.feed', scopes: [] }, {
      onEvent: value => events.push(value), onReset: value => events.push(value),
    });
    await requested.promise;
    if (!pendingResponse) for (let i = 0; i < 5; i++) await Promise.resolve();
    subscription.close();
    transport.close();
    pending.resolve(body);
    await within(subscription.done);
    expect(cancels).toBe(1);
    expect(events).toEqual([]);
  }
});

test('remote client close owns pending event fetch and cancels a late response without events', async () => {
  const pending = deferred<Response>();
  let signal: AbortSignal | undefined;
  let cancels = 0;
  const events: unknown[] = [];
  const client = new RemoteRuntimeClient({ baseUrl: 'http://example.invalid', apiKey: 'test', fetch: (_url, init) => {
    signal = init?.signal ?? undefined;
    return pending.promise;
  } });
  const connecting = client.connectEvents('s', value => events.push(value));
  const closed = client.close();
  const abortedBeforeResponse = signal?.aborted;
  pending.resolve(response([encoder.encode('data: {"type":"text_delta","text":"late"}\n\n')], () => { cancels++; }));
  const result = await connecting.catch(error => error);
  await closed;
  if (result && typeof result.close === 'function') await result.close();
  expect(abortedBeforeResponse).toBe(true);
  expect(cancels).toBe(1);
  expect(events).toEqual([]);
});
