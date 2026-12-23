import { expect, spyOn, test } from 'bun:test';
import { FetchSseTransport, type SseHandlers } from '../src/session/sse-transport.js';
import { WebExtensionRuntime } from '../src/web-extension.js';
import { createHttpConnection } from '../src/http/http-client.js';

const empty = { extensions: [], commands: [], diagnostics: [] };
const connection = (fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response) => createHttpConnection('key', 'http://fixture.test', async (input, init) => fetcher(input, init));

test('an embedded host uses its own directory, event and command paths without URL rewriting', async () => {
  const basePath = '/v1/instances/instance-1/ui';
  const requests: string[] = [];
  const streams: string[] = [];
  const command = { name: '/status', description: 'Status', owner: 'ops', contributionId: 'status', generation: 1 };
  const connect = spyOn(FetchSseTransport.prototype, 'connect').mockImplementation(path => {
    streams.push(path);
    return { isOpen: true, ready: Promise.resolve(), done: Promise.resolve(), close() {} };
  });
  const runtime = new WebExtensionRuntime(connection((input, init) => {
    requests.push(String(input));
    if (init?.method === 'POST') return Response.json({ ok: true });
    return Response.json({ ...empty, commands: [command] });
  }), 'ignored-project', { basePath });
  try {
    runtime.start(); await runtime.refresh();
    await runtime.command('/status', 'check');
    expect(streams).toEqual([`${basePath}/events`]);
    expect(requests).toContain(`http://fixture.test${basePath}`);
    expect(requests.at(-1)).toBe(`http://fixture.test${basePath}/commands`);
    expect(requests.some(path => path.includes('/projects/'))).toBe(false);
  } finally { await runtime.close(); connect.mockRestore(); }
});

test('embedded paths reject ambiguous or off-origin routes before authenticated I/O', () => {
  for (const path of ['', '/', 'ui', '//other.test/ui', 'https://other.test/ui', '/ui?x=1', '/ui#fragment',
    '/ui\\escape', '/ui/../escape', '/ui/./escape', '/ui/%2e%2e', '/ui/%252e%252e', '/ui//assets', '/ui/', '/ui/\n', '/ui\n', '/ui\r', '/ui/%2f', '/ui/%5c']) {
    const http = connection(() => { throw new Error('must not fetch'); });
    expect(() => new WebExtensionRuntime(http, 'p', { basePath: path })).toThrow('Invalid UI host path');
    expect(() => new WebExtensionRuntime(http, 'p', { configurePath: path })).toThrow('Invalid UI host path');
  }
});

test('an embedded host rejects directory assets from the old project path before fetching them', async () => {
  let assetCalls = 0;
  const runtime = new WebExtensionRuntime(connection(input => {
    if (String(input).includes('/assets/')) assetCalls++;
    return Response.json({ ...empty, extensions: [{ owner: 'example', contributionId: 'web', generation: 1, entry: 'main',
      items: [], assets: [{ id: 'main', sha256: 'a'.repeat(64), bytes: 0, mediaType: 'text/javascript',
        path: `/projects/p/ui/assets/example/web/1/main/${'a'.repeat(64)}` }] }] });
  }), 'p', { basePath: '/v1/instances/instance-1/ui' });
  try {
    await runtime.refresh();
    expect(assetCalls).toBe(0);
    expect(runtime.getSnapshot().items).toEqual([]);
    expect(runtime.getSnapshot().diagnostics).toHaveLength(1);
  } finally { await runtime.close(); }
});

test('a command handle cannot be redirected to a new generation or same-name owner', async () => {
  let command = { name: '/fixture', description: 'Fixture', owner: 'first', contributionId: 'run', generation: 1 };
  const sent: unknown[] = [];
  const connect = spyOn(FetchSseTransport.prototype, 'connect').mockImplementation(() => ({ isOpen: true, ready: Promise.resolve(), done: Promise.resolve(), close() {} }));
  const runtime = new WebExtensionRuntime(connection((input, init) => {
    if (String(input).endsWith('/commands')) { sent.push(JSON.parse(String(init?.body))); return Response.json({}); }
    return Response.json({ ...empty, commands: [command] });
  }), 'p');
  try {
    runtime.start(); await runtime.refresh();
    const original = runtime.getSnapshot().commands[0]!;
    // The browser may still display this handle when the next directory publishes.
    command = { ...command, generation: 2 };
    await runtime.refresh();
    await expect(runtime.command(original, '')).rejects.toThrow('Command unavailable');
    const second = runtime.getSnapshot().commands[0]!;
    command = { ...command, owner: 'replacement' };
    await runtime.refresh();
    await expect(runtime.command(second, '')).rejects.toThrow('Command unavailable');
    expect(sent).toEqual([]);
    await runtime.command(runtime.getSnapshot().commands[0]!, 'current');
    expect(sent).toEqual([{ reference: 'replacement/run', generation: 2, args: 'current' }]);
  } finally { await runtime.close(); connect.mockRestore(); }
});

test('a first directory failure exposes a recoverable diagnostic instead of an empty invisible host', async () => {
  let failed = true;
  const runtime = new WebExtensionRuntime(connection(input => {
    if (String(input).endsWith('/events')) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(': ready\n\n')); },
    }));
    return failed ? new Response('unavailable', { status: 503 }) : Response.json(empty);
  }), 'p');
  try {
    runtime.start();
    await Bun.sleep(10);
    expect(runtime.getSnapshot().diagnostics.some(item => item.message.includes('retry'))).toBe(true);
    failed = false; runtime.retry();
    const deadline = Date.now() + 1000;
    while (!runtime.getSnapshot().connected && Date.now() < deadline) await Bun.sleep(1);
    expect(runtime.getSnapshot().connected).toBe(true);
    expect(runtime.getSnapshot().diagnostics).toEqual([]);
  } finally { await runtime.close(); }
});

test('late callbacks from a paused Extension stream cannot close its replacement', async () => {
  const callbacks: SseHandlers[] = [];
  let closed = 0;
  const connect = spyOn(FetchSseTransport.prototype, 'connect').mockImplementation((_path, handlers) => {
    callbacks.push(handlers);
    return { isOpen: true, ready: Promise.resolve(), done: Promise.resolve(), close() { closed++; } };
  });
  const runtime = new WebExtensionRuntime(connection(() => Response.json(empty)), 'p');
  try {
    runtime.start(); runtime.setLiveUpdates(false); runtime.setLiveUpdates(true);
    await runtime.refresh();
    const before = runtime.getSnapshot();
    callbacks[0]!.onDisconnect?.(new Error('old stream failed'));
    expect(runtime.getSnapshot()).toBe(before);
    expect(closed).toBe(1);
    runtime.setLiveUpdates(false);
  } finally { await runtime.close(); connect.mockRestore(); }
});

test('an explicit Extension retry restarts a rejected stream without a visibility toggle', async () => {
  let rejected = true;
  let streams = 0;
  const runtime = new WebExtensionRuntime(connection(input => {
    if (!String(input).endsWith('/events')) return Response.json(empty);
    streams++;
    return rejected ? new Response('', { status: 403 }) : new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(': ready\n\n')); },
    }));
  }), 'p');
  try {
    runtime.start();
    const deadline = Date.now() + 1000;
    while (!runtime.getSnapshot().diagnostics.length && Date.now() < deadline) await Bun.sleep(1);
    expect(runtime.getSnapshot().diagnostics.length).toBeGreaterThan(0);
    rejected = false; runtime.retry();
    while (!runtime.getSnapshot().connected && Date.now() < deadline) await Bun.sleep(1);
    expect(runtime.getSnapshot().connected).toBe(true);
    expect(streams).toBe(2);
  } finally { await runtime.close(); }
});

test('hidden UI hosts release their SSE and resume from the authoritative directory', async () => {
  let streams = 0;
  let directories = 0;
  let cancelled = 0;
  const runtime = new WebExtensionRuntime(connection(input => {
    if (String(input).endsWith('/events')) {
      streams++;
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(': ready\n\n')); }, cancel() { cancelled++; } }));
    }
    directories++;
    return Response.json(empty);
  }), 'p');
  const waitConnected = async () => {
    const deadline = Date.now() + 1000;
    while (!runtime.getSnapshot().connected && Date.now() < deadline) await Bun.sleep(1);
    expect(runtime.getSnapshot().connected).toBe(true);
  };
  try {
    runtime.start(); await waitConnected();
    runtime.setLiveUpdates(false);
    expect(runtime.getSnapshot().connected).toBe(false);
    runtime.start();
    expect(streams).toBe(1);
    runtime.setLiveUpdates(true); await waitConnected();
    expect(streams).toBe(2);
    expect(directories).toBe(2);
    expect(cancelled).toBe(1);
  } finally { await runtime.close(); }
});

test('invalid and duplicate directory identities fail before any asset can execute', async () => {
  const sha256 = 'a'.repeat(64);
  const asset = { id: 'main', sha256, bytes: 1, mediaType: 'text/javascript', path: `/projects/p/ui/assets/example/web/1/main/${sha256}` };
  const extension = { owner: 'example', contributionId: 'web', generation: 1, entry: 'main', items: [], assets: [asset] };
  for (const extensions of [
    [extension, extension], [{ ...extension, generation: 0 }],
    [{ ...extension, assets: [{ ...asset, path: 'https://untrusted.test/code.js' }] }],
    [{ ...extension, assets: [{ ...asset, mediaType: 'text/html' }] }],
    [{ ...extension, assets: [asset, asset] }],
  ]) {
    let requests = 0;
    const runtime = new WebExtensionRuntime(connection(() => { requests++; return Response.json({ ...empty, extensions }); }), 'p');
    await runtime.refresh();
    expect(runtime.getSnapshot().connected).toBe(false);
    expect(requests).toBe(1);
    await runtime.close();
  }
});

test('invalid suppression declarations reject the live directory before module loading', async () => {
  for (const suppressedItemIds of [['same', 'same'], ['../escape'], ['a'.repeat(81)], null, 'panel', ['panel'], Array.from({ length: 100 }, (_, index) => `item${index}`), Array.from({ length: 101 }, (_, index) => `item${index}`)]) {
    let assets = 0; let directories = 0;
    const sha256 = 'a'.repeat(64);
    const runtime = new WebExtensionRuntime(connection(input => {
      if (String(input).endsWith('/events')) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(': ready\n\n')); } }));
      if (String(input).includes('/assets/')) { assets++; return new Response('x'); }
      directories++;
      return Response.json({ ...empty, extensions: [{ owner: 'example', contributionId: 'web', generation: 1, entry: 'main',
        items: [{ id: 'panel', title: 'Panel', kind: 'panel', scope: 'application' }], suppressedItemIds,
        assets: [{ id: 'main', sha256, bytes: 1, mediaType: 'text/javascript', path: `/projects/p/ui/assets/example/web/1/main/${sha256}` }] }] });
    }), 'p');
    try { runtime.start(); await Bun.sleep(20); expect(directories).toBe(1); expect(runtime.getSnapshot().connected).toBe(false); expect(assets).toBe(0); }
    finally { await runtime.close(); }
  }
});

test('suppression does not admit unknown, duplicate or invalid factory registrations', async () => {
  for (const registration of ["host.register('unknown', factory)", "host.register('panel', factory); host.register('panel', factory)", "host.register('report', factory); host.register('report', factory)", "host.register('report', null)"]) {
    const source = `export function activate(host) { const factory = () => ({ dispose() {} }); ${registration}; }`;
    const bytes = new TextEncoder().encode(source);
    const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    let loads = 0;
    const runtime = new WebExtensionRuntime(connection(input => {
      if (String(input).endsWith('/events')) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(': ready\n\n')); } }));
      if (String(input).includes('/assets/')) { loads++; return new Response(bytes, { headers: { 'Content-Type': 'text/javascript' } }); }
      return Response.json({ ...empty, extensions: [{ owner: 'example', contributionId: 'web', generation: 1, entry: 'main',
        items: [{ id: 'panel', title: 'Panel', kind: 'panel', scope: 'application' }], suppressedItemIds: ['report'],
        assets: [{ id: 'main', sha256, bytes: bytes.byteLength, mediaType: 'text/javascript', path: `/projects/p/ui/assets/example/web/1/main/${sha256}` }] }] });
    }), 'p');
    try { runtime.start(); const deadline = Date.now() + 1000; while (!runtime.getSnapshot().diagnostics.length && Date.now() < deadline) await Bun.sleep(5);
      expect(loads).toBe(1); expect(runtime.getSnapshot().connected).toBe(true); expect(runtime.getSnapshot().items).toEqual([]); expect(runtime.getSnapshot().diagnostics[0]?.message).toBe('UI bundle failed to activate');
    } finally { await runtime.close(); }
  }
});

test('directory timeout bounds missing headers and missing EOF and permits a fresh refresh', async () => {
  for (const missing of ['headers', 'eof']) {
    let requests = 0; let cancelled = false;
    const runtime = new WebExtensionRuntime(connection((_input, init) => {
      requests++;
      if (requests > 1) return Response.json(empty);
      init?.signal?.addEventListener('abort', () => { cancelled = true; });
      return missing === 'headers' ? new Promise<Response>(() => {}) : new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); }, cancel() { cancelled = true; } }));
    }), 'p');
    await runtime.refresh();
    expect(cancelled).toBe(true);
    expect(runtime.getSnapshot().connected).toBe(false);
    await runtime.refresh();
    expect(requests).toBe(2);
    // A successful GET repairs the fetch queue, not the absent live authority.
    expect(runtime.getSnapshot().connected).toBe(false);
    await runtime.close();
  }
}, 25_000);

test('closing interrupts a hung directory instead of retaining the serial refresh queue', async () => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const runtime = new WebExtensionRuntime(connection(() => { started(); return new Promise<Response>(() => {}); }), 'p');
  const pending = runtime.refresh(); await ready;
  await runtime.close(); await pending;
  expect(runtime.getSnapshot().connected).toBe(false);
});

test('permanent SSE authorization failure does not reconnect', async () => {
  for (const status of [401, 403, 404]) {
    let calls = 0;
    const runtime = new WebExtensionRuntime(connection(() => { calls++; return new Response(null, { status }); }), 'p');
    runtime.start(); await Bun.sleep(20); runtime.start();
    await Bun.sleep(1050);
    expect(calls).toBe(1);
    expect(runtime.getSnapshot().diagnostics[0]?.message).toContain('reconnect stopped');
    await runtime.close();
  }
});

test('close waits for the original SSE reader cleanup', async () => {
  let release!: () => void; let cancelled = false;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const runtime = new WebExtensionRuntime(connection(input => String(input).endsWith('/events')
    ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(': ready\n\n')); }, async cancel() { cancelled = true; await cleanup; } }), { headers: { 'Content-Type': 'text/event-stream' } })
    : Response.json(empty)), 'p');
  runtime.start(); await Bun.sleep(20);
  let closed = false; const closing = runtime.close().then(() => { closed = true; });
  await Bun.sleep(20); expect(cancelled).toBe(true); expect(closed).toBe(false);
  release(); await closing; expect(closed).toBe(true);
});

test('a delayed successful directory refresh cannot restore command authority after permanent SSE rejection', async () => {
  let reader!: ReadableStreamDefaultController<Uint8Array>; let streams = 0;
  let deliver!: (response: Response) => void;
  let delay = false; let calls = 0;
  const directory = { ...empty, commands: [{ owner: 'one', contributionId: 'command', generation: 1, name: '/one', description: 'One' }] };
  const runtime = new WebExtensionRuntime(connection(input => {
    if (String(input).endsWith('/events')) {
      if (++streams > 1) return new Response(null, { status: 401 });
      return new Response(new ReadableStream({ start(controller) { reader = controller; } }));
    }
    if (String(input).endsWith('/commands')) { calls++; return Response.json({ ok: true }); }
    return delay ? new Promise<Response>(resolve => { deliver = resolve; }) : Response.json(directory);
  }), 'p');
  try {
    runtime.start(); await Bun.sleep(20); expect(runtime.getSnapshot().connected).toBe(true);
    await runtime.command('/one'); expect(calls).toBe(1);
    delay = true; const pending = runtime.refresh(); await Bun.sleep(5);
    reader.error(new Error('Disconnected')); await Bun.sleep(1050);
    deliver(Response.json(directory)); await pending;
    expect(runtime.getSnapshot().connected).toBe(false);
    await expect(runtime.command('/one')).rejects.toThrow('disconnected');
    delay = false; await runtime.refresh();
    expect(runtime.getSnapshot().connected).toBe(false); expect(calls).toBe(1);
  } finally { await runtime.close(); }
});
