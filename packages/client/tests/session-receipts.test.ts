import { expect, test } from 'bun:test';
import { CortxApiClient } from '../src/session/api-client.js';
import { SessionController } from '../src/session/controller.js';
import { FetchSseTransport } from '../src/session/sse-transport.js';
import type { SseHandlers } from '../src/session/sse-transport.js';
import type { WebCommandMetadata, WebRuntimeSessionInfo } from '../src/session/contracts.js';
import { RemoteRuntimeClient } from '../src/session/remote-runtime-client.js';
import { interactionRequestKey } from '../src/session/interaction-request.js';

test('typed request keys normalize nested object order without erasing option order or content', () => {
  const request = { requestId: 'request', kind: 'interaction' as const, prompt: 'Region?',
    interaction: { kind: 'select' as const, prompt: 'Region?', options: [{ id: 'east', label: 'East' }, { id: 'west', label: 'West' }] },
    context: { sessionId: 'session', runId: 1 } };
  expect(interactionRequestKey(request)).toBe(interactionRequestKey({ ...request,
    context: { runId: 1, sessionId: 'session' }, interaction: { options: request.interaction.options.map(({ id, label }) => ({ label, id })), prompt: 'Region?', kind: 'select' } }));
  expect(interactionRequestKey(request)).not.toBe(interactionRequestKey({ ...request,
    interaction: { ...request.interaction, options: [...request.interaction.options].reverse() } }));
  expect(interactionRequestKey(request)).not.toBe(interactionRequestKey({ ...request, prompt: 'Changed' }));
  expect(interactionRequestKey(undefined)).not.toBe(interactionRequestKey(request));
});

function session(incarnation: string): WebRuntimeSessionInfo {
  return {
    id: 'session', createdAt: 1, lastActivityAt: 1, workingDirectory: '/repo', model: 'test',
    toolMode: 'none', approvalMode: 'interactive', runtimeIncarnation: incarnation,
    projectionAsOfSequence: 0, eventRetention: { oldestAvailableSequence: 0, lastAvailableSequence: 0 },
    runPhase: 'idle', sessionHealth: 'healthy', resumable: false, acceptsPrompt: true,
    pendingInteraction: null, queuedInputs: [], isRunning: false, eventCount: 0,
  };
}

for (const history of ['legacy-only', 'empty', 'answered'] as const) test(`authoritative Web replay restores current approval after ${history} history`, async () => {
  const request = { requestId: 'request', kind: 'approval' as const, prompt: 'Allow write?',
    runId: 3, runtimeIncarnation: 'same', createdAt: 10, allowedResponses: ['yes', 'no'], context: { toolName: 'write', sideEffects: 'write' as const, inputPreview: 'reviewed' } };
  const current: WebRuntimeSessionInfo = { ...session('same'), isRunning: true, projectionAsOfSequence: 12,
    pendingInteraction: history === 'answered' ? null : request };
  class Api extends CortxApiClient {
    override async getSession() { return structuredClone(current); }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: history === 'empty' ? [] : [{ sequence: 11, timestamp: 11, sessionId: 'session', runId: 3,
      event: { type: 'user_question' as const, toolCallId: 'request', question: 'Allow write?' } }], replayComplete: true, page: { hasMoreBefore: false } }; }
  }
  let stream!: SseHandlers;
  class Transport extends FetchSseTransport {
    override connect(path: string, handlers: SseHandlers) {
      if (path.includes('/events?')) stream = handlers;
      return { ready: Promise.resolve(), done: Promise.resolve(), close() {} };
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('session');
    if (history === 'answered') expect(controller.store.getState().pendingQuestion).toBeNull();
    else expect(controller.store.getState().pendingQuestion).toMatchObject({ toolCallId: 'request', kind: 'tool_approval',
      question: request.prompt, context: request.context, allowedResponses: request.allowedResponses,
      origin: { runId: 3, runtimeIncarnation: 'same', createdAt: 10 } });
    if (history === 'legacy-only') {
      stream.onFrame({ type: 'durable-event', envelope: { sequence: 12, timestamp: 12, sessionId: 'session', runId: 3,
        event: { type: 'user_answer', toolCallId: 'old', response: 'yes' } } });
      expect(controller.store.getState().pendingQuestion?.toolCallId).toBe('request');
      stream.onFrame({ type: 'durable-event', envelope: { sequence: 13, timestamp: 30, sessionId: 'session', runId: 4,
        event: { type: 'user_request', request: { ...request, kind: 'tool_approval', requestId: 'new' } } } });
      stream.onFrame({ type: 'replay-complete', lastSequence: 13, runtimeIncarnation: 'same' });
      await Bun.sleep(10);
      expect(controller.store.getState().pendingQuestion).toMatchObject({ toolCallId: 'new', origin: { runId: 4, createdAt: 30 } });
    }
  } finally { controller.close(); }
});

for (const terminal of ['done', 'error'] as const) test(`an older run's delayed ${terminal} commits its text without clearing the authoritative new approval`, async () => {
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  const pendingInteraction = { requestId: 'new', kind: 'approval' as const, prompt: 'New approval', runId: 2,
    runtimeIncarnation: 'same', createdAt: 12 };
  let stream!: SseHandlers;
  class Api extends CortxApiClient {
    override async getSession() { return { ...session('same'), isRunning: true, projectionAsOfSequence: 12, pendingInteraction, usage }; }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [{ sequence: 10, timestamp: 10, sessionId: 'session', runId: 1,
      event: { type: 'text' as const, content: 'Previous response' } }], replayComplete: true, page: { hasMoreBefore: false } }; }
  }
  class Transport extends FetchSseTransport {
    override connect(path: string, handlers: SseHandlers) {
      if (path.includes('/events?')) stream = handlers;
      return { ready: Promise.resolve(), done: Promise.resolve(), close() {} };
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('session');
    const seen: Array<string | undefined> = [];
    const unsubscribe = controller.store.onChange(() => seen.push(controller.store.getState().pendingQuestion?.toolCallId));
    stream.onFrame({ type: 'durable-event', envelope: { sequence: 11, timestamp: 11, sessionId: 'session', runId: 1,
      event: terminal === 'done' ? { type: 'done', usage } : { type: 'error', error: { message: 'previous error' } } } });
    stream.onFrame({ type: 'durable-event', envelope: { sequence: 12, timestamp: 12, sessionId: 'session', runId: 2,
      event: { type: 'user_request', request: { requestId: 'new', kind: 'tool_approval', prompt: 'New approval' } } } });
    expect(controller.store.getState().pendingQuestion?.toolCallId).toBe('new');
    expect(controller.store.getState().status).toBe('awaiting_user');
    expect(seen.every(id => id === 'new')).toBe(true);
    expect(controller.store.getState().messages.turns).toContainEqual(expect.objectContaining({ content: 'Previous response' }));
    expect(controller.store.getState().tokenUsage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    unsubscribe();
  } finally { controller.close(); }
});

for (const change of ['same', 'input', 'visible-stale', 'old-occurrence', 'consumed', 'restart', 'switched'] as const) {
  test(`new answer intent rechecks the pending request before sending: ${change}`, async () => {
    let latest = { ...session('same'), pendingInteraction: { requestId: 'request', kind: 'approval' as const,
      prompt: 'Allow write?', runId: 1, runtimeIncarnation: 'same', createdAt: 1, context: { inputPreview: 'original' } }, isRunning: true } as WebRuntimeSessionInfo;
    let sends = 0;
    let wait = false;
    const readStarted = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    class Api extends CortxApiClient {
      override async getSession() { if (wait) { readStarted.resolve(); await gate.promise; } return structuredClone(latest); }
      override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
      override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
      override async answer() { sends++; return structuredClone(latest); }
    }
    const controller = new SessionController({ api: new Api(), transport: new SilentTransport() });
    try {
      await controller.activate('session');
      controller.store.dispatch({ type: 'user_request', request: { requestId: 'request', kind: 'tool_approval', prompt: 'Allow write?', context: { inputPreview: change === 'visible-stale' ? 'old visible parameters' : 'original' } } }, 1,
        { runId: change === 'old-occurrence' ? 0 : 1, runtimeIncarnation: 'same', createdAt: 1 });
      if (change === 'input') latest.pendingInteraction!.context = { inputPreview: 'different' };
      if (change === 'consumed') latest.pendingInteraction = null;
      if (change === 'restart') latest.runtimeIncarnation = 'new';
      if (change === 'switched') wait = true;
      const pending = controller.answer('request', 'yes', { newIntent: true }).catch(error => error);
      if (change === 'switched') {
        // Do not wait forever if the implementation never performs the required read.
        await Promise.race([readStarted.promise, pending]);
        controller.deactivate(); gate.resolve();
      }
      const result = await pending;
      expect(sends).toBe(change === 'same' ? 1 : 0);
      if (change !== 'same') expect(result).toBeInstanceOf(Error);
      if (change === 'input') expect(controller.store.getState().pendingQuestion?.context?.inputPreview).toBe('different');
      if (change === 'visible-stale') expect(controller.store.getState().pendingQuestion?.context?.inputPreview).toBe('original');
      if (change === 'consumed') expect(controller.store.getState().pendingQuestion).toBeNull();
    } finally { controller.close(); gate.resolve(); }
  });
}

test('a question arriving before its summary can recover by reviewing an authoritative refresh', async () => {
  let latest = { ...session('same'), isRunning: true };
  let reads = 0;
  let sends = 0;
  class Api extends CortxApiClient {
    override async getSession() { reads++; return structuredClone(latest); }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async answer() { sends++; return structuredClone(latest); }
  }
  const controller = new SessionController({ api: new Api(), transport: new SilentTransport() });
  try {
    await controller.activate('session');
    controller.store.dispatch({ type: 'user_request', request: { requestId: 'request', kind: 'question', prompt: 'Which region?' } });
    latest = { ...latest, pendingInteraction: { requestId: 'request', kind: 'question', prompt: 'Which region?', runId: 1, runtimeIncarnation: 'same', createdAt: 1 } };
    const before = reads;
    await expect(controller.answer('request', 'west', { newIntent: true })).rejects.toThrow('review');
    expect(reads).toBe(before + 1);
    expect(sends).toBe(0);
    expect(controller.getSnapshot().session?.pendingInteraction?.requestId).toBe('request');
    expect(controller.store.getState().pendingQuestion?.question).toBe('Which region?');
    await controller.answer('request', 'west', { newIntent: true });
    expect(sends).toBe(1);
  } finally { controller.close(); }
});

test('pausing live updates releases streams without losing an ambiguous command or resending it', async () => {
  let prompts = 0;
  const connections: Array<{ path: string; closed: boolean }> = [];
  class Api extends CortxApiClient {
    override async getSession() { return session('same'); }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async prompt(): Promise<WebRuntimeSessionInfo> { prompts++; throw new Error('response lost'); }
  }
  class Transport extends FetchSseTransport {
    override connect(path: string) {
      const state = { path, closed: false }; connections.push(state);
      return { ready: Promise.resolve(), done: Promise.resolve(), close() { state.closed = true; } };
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('session');
    await expect(controller.send('original')).rejects.toThrow('lost');
    const receipt = controller.getSnapshot().commandRecovery;
    await controller.recover();
    expect(controller.getSnapshot().commandRecovery).toEqual(receipt);
    await controller.setLiveUpdates(false);
    expect(connections.every(item => item.closed)).toBe(true);
    expect(controller.getSnapshot().commandRecovery).toEqual(receipt);
    await controller.setLiveUpdates(true);
    expect(connections.filter(item => !item.closed)).toHaveLength(2);
    expect(controller.getSnapshot().commandRecovery).toEqual(receipt);
    expect(prompts).toBe(1);
  } finally { controller.close(); }
});

test('resume obtains a new durable baseline after a Runtime restart without clearing the old command receipt', async () => {
  let incarnation = 'old';
  let historyReads = 0;
  const paths: string[] = [];
  class Api extends CortxApiClient {
    override async getSession() { return session(incarnation); }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: incarnation }; }
    override async getEventHistory() { historyReads++; return { runtimeIncarnation: incarnation,
      events: incarnation === 'old' ? [{ sequence: 90, timestamp: 1, sessionId: 'session', runId: 1, event: { type: 'done' as const } }] : [],
      replayComplete: true, page: { hasMoreBefore: false } }; }
    override async prompt(): Promise<WebRuntimeSessionInfo> { throw new Error('response lost'); }
  }
  class Transport extends FetchSseTransport {
    override connect(path: string) { paths.push(path); return { ready: Promise.resolve(), done: Promise.resolve(), close() {} }; }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('session');
    await expect(controller.send('uncertain')).rejects.toThrow('lost');
    const receipt = controller.getSnapshot().commandRecovery;
    await controller.setLiveUpdates(false);
    incarnation = 'new';
    await controller.setLiveUpdates(true);
    expect(historyReads).toBe(2);
    expect(controller.getSnapshot().runtimeIncarnation).toBe('new');
    expect(controller.getSnapshot().commandRecovery).toEqual(receipt);
    expect(paths.filter(path => path.includes('/events?'))).toHaveLength(2);
    expect(new URL(paths.filter(path => path.includes('/events?'))[0]!, 'http://fixture').searchParams.get('after')).toBe('90');
    expect(new URL(paths.at(-1)!, 'http://fixture').searchParams.has('after')).toBe(false);
  } finally { controller.close(); }
});

for (const advance of [0, 1]) test(`resume under continuous same-Runtime feed updates retains the newer projection (sequence +${advance})`, async () => {
  let feed!: SseHandlers;
  let streams = 0;
  let historyReads = 0;
  let latest = { ...session('same'), toolProfile: 'none', pluginGeneration: 'current', isRunning: true, acceptsPrompt: false };
  class Api extends CortxApiClient {
    override async getSession() { return structuredClone(latest); }
    override async getSessionBaseline() { return { sessions: [latest], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() {
      if (++historyReads > 1) {
        // Each read races a settlement. Admission and cleanup can also share a sequence.
        latest = { ...latest, isRunning: false, acceptsPrompt: true, projectionAsOfSequence: advance };
        feed.onFrame({ type: 'session-change', sessionId: 'session', changeType: 'updated', summary: latest });
      }
      return { runtimeIncarnation: 'same', events: [], replayComplete: true, page: { hasMoreBefore: false } };
    }
  }
  class Transport extends FetchSseTransport {
    override connect(path: string, handlers: SseHandlers) {
      if (path.includes('/feed?')) feed = handlers;
      if (path.includes('/events?')) streams++;
      return { ready: Promise.resolve(), done: Promise.resolve(), close() {} };
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('session');
    await controller.recover();
    expect(historyReads).toBe(2);
    expect(streams).toBe(2);
    expect(controller.getSnapshot().session).toMatchObject({ isRunning: false, acceptsPrompt: true, projectionAsOfSequence: advance });
    expect(controller.getSnapshot().connection.phase).toBe('replaying');
  } finally { controller.close(); }
});

test('a baseline crossing a Runtime restart is reread before applying its history', async () => {
  let reads = 0;
  class Api extends CortxApiClient {
    override async getSession() { return session(reads++ === 0 ? 'old' : 'new'); }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'new' }; }
    override async getEventHistory() { return { runtimeIncarnation: 'new', events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
  }
  const controller = new SessionController({ api: new Api(), transport: new SilentTransport() });
  try {
    await controller.activate('session');
    expect(reads).toBe(2);
    expect(controller.getSnapshot().runtimeIncarnation).toBe('new');
  } finally { controller.close(); }
});

for (const type of ['replay-complete', 'reset-required']) test(`a new incarnation in ${type} cannot join old history or discard the unknown command`, async () => {
  let incarnation = 'old';
  const handlers: SseHandlers[] = [];
  class Api extends CortxApiClient {
    override async getSession() { return session(incarnation); }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: incarnation }; }
    override async getEventHistory() { return { runtimeIncarnation: incarnation, events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async prompt(): Promise<WebRuntimeSessionInfo> { throw new Error('lost response'); }
  }
  class Transport extends FetchSseTransport {
    override connect(path: string, callbacks: SseHandlers) {
      if (path.includes('/events?')) handlers.push(callbacks);
      return { ready: Promise.resolve(), done: Promise.resolve(), close() {} };
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('session');
    await expect(controller.send('uncertain')).rejects.toThrow('lost');
    const receipt = controller.getSnapshot().commandRecovery;
    incarnation = 'new';
    handlers[0]!.onFrame({ type, runtimeIncarnation: 'new', lastSequence: 0 });
    const deadline = Date.now() + 1000;
    while (handlers.length < 2 && Date.now() < deadline) await Bun.sleep(1);
    expect(handlers).toHaveLength(2);
    expect(controller.getSnapshot().session?.runtimeIncarnation).toBe('new');
    expect(controller.getSnapshot().commandRecovery).toEqual(receipt);
  } finally { controller.close(); }
});

test('a failed foreground refresh can be retried without creating duplicate feeds', async () => {
  let rejectBaseline = false;
  let connections = 0;
  class Api extends CortxApiClient {
    override async getSession() { return session('same'); }
    override async getSessionBaseline() { if (rejectBaseline) throw new Error('offline'); return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
  }
  class Transport extends FetchSseTransport {
    override connect() { connections++; return { ready: Promise.resolve(), done: Promise.resolve(), close() {} }; }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('session');
    await controller.setLiveUpdates(false);
    rejectBaseline = true;
    await expect(controller.setLiveUpdates(true)).rejects.toThrow('offline');
    rejectBaseline = false;
    await controller.setLiveUpdates(true);
    expect(connections).toBe(4);
  } finally { controller.close(); }
});

test('Web confirmation cannot send when a synchronous observer deactivates its owner', async () => {
  let prompts = 0;
  class Api extends CortxApiClient {
    override async getSession() { return session('same'); }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async prompt(): Promise<WebRuntimeSessionInfo> { prompts++; throw new Error('response lost'); }
  }
  const controller = new SessionController({ api: new Api(), transport: new SilentTransport() });
  try {
    await controller.activate('session');
    await expect(controller.send('original')).rejects.toThrow('lost');
    const pending = controller.getSnapshot().commandRecovery!;
    let armed = true;
    const unsubscribe = controller.subscribe(() => {
      if (armed && !controller.getSnapshot().commandRecovery) { armed = false; controller.deactivate(); }
    });
    await expect(controller.recoverCommand(pending, 'new-confirmed')).rejects.toThrow('changed');
    expect(prompts).toBe(1);
    expect(controller.getSnapshot().commandRecovery).toBeUndefined();
    unsubscribe();
  } finally { controller.close(); }
});

for (const action of ['send', 'resume'] as const) for (const timing of ['notification', 'ready-window'] as const) {
  test(`Web ${action} recovery rejects a newer same-session command during ${timing}`, async () => {
    const attempts: string[] = [];
    let failed = false;
    class Api extends CortxApiClient {
      override async getSession() { return session('same'); }
      override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
      override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
      execute(name: string) { attempts.push(name); if (!failed) { failed = true; throw new Error('response lost'); } return session('same'); }
      override async prompt() { return this.execute('prompt'); }
      override async resume() { return this.execute('resume'); }
      override async steer() { return this.execute('steer'); }
    }
    const stream = { ready: Promise.resolve(), close() {}, done: Promise.resolve() };
    class Transport extends FetchSseTransport {
      override connect(path: string) { return path.includes('/events?') ? stream : { close() {}, done: Promise.resolve() }; }
    }
    const controller = new SessionController({ api: new Api(), transport: new Transport() });
    try {
      await controller.activate('session');
      await expect(action === 'send' ? controller.send('original') : controller.resume()).rejects.toThrow('lost');
      const pending = controller.getSnapshot().commandRecovery!;
      const gate = deferred<void>();
      let newer: Promise<void> | undefined;
      let armed = true;
      const unsubscribe = controller.subscribe(() => {
        if (timing === 'notification' && armed && !controller.getSnapshot().commandRecovery) {
          armed = false; newer = controller.steer('newer command');
        }
      });
      if (timing === 'ready-window') stream.ready = gate.promise;
      const retry = controller.recoverCommand(pending, 'new-confirmed').catch(error => error);
      if (timing === 'ready-window') { await Bun.sleep(0); newer = controller.steer('newer command'); gate.resolve(); }
      await newer;
      const result = await retry;
      expect(attempts).toEqual([action === 'send' ? 'prompt' : 'resume', 'steer']);
      expect(result).toBeInstanceOf(Error);
      unsubscribe();
    } finally { controller.close(); }
  });
}

for (const invalid of [undefined, null, '', '  ']) test(`Remote commands fail closed without a valid incarnation: ${String(invalid)}`, async () => {
  let mutations = 0;
  let incarnation: unknown = invalid;
  const client = new RemoteRuntimeClient({ baseUrl: 'https://fixture.test', apiKey: 'fixture-key', fetch: async (_url, init) => {
    if (init?.method === 'POST') { mutations++; return Response.json({ ok: true }); }
    return Response.json({ session: { ...session('good'), runtimeIncarnation: incarnation } });
  } });
  try {
    await expect(client.prompt('session', 'hello')).rejects.toThrow('runtime incarnation');
    await expect(client.answerInteraction('session', 'request', { status: 'answered', value: true })).rejects.toThrow('runtime incarnation');
    expect(mutations).toBe(0);
    incarnation = 'good';
    await client.prompt('session', 'hello');
    expect(mutations).toBe(1);
  } finally { await client.close(); }
});

test('typed Web answer retries a lost response with the original receipt and only newIntent creates another', async () => {
  const commands: WebCommandMetadata[] = [];
  const request = { requestId: 'request', kind: 'interaction' as const, prompt: 'Continue?', interaction: { kind: 'confirm' as const, prompt: 'Continue?' }, context: { sessionId: 'session', runId: 1 } };
  class Api extends CortxApiClient {
    override async getSession() { return { ...session('same'), isRunning: true, pendingRequests: [request] }; }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async answerInteraction(_sessionId: string, _requestId: string, _answer: import('@cortx-ai/sdk').InteractionAnswer, command: WebCommandMetadata) {
      commands.push(command);
      if (commands.length < 3) throw new Error('response lost');
      return session('same');
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new SilentTransport() });
  try {
    await controller.activate('session');
    const answer = { status: 'answered' as const, value: true };
    await expect(controller.answerInteraction('request', answer)).rejects.toThrow('lost');
    await expect(controller.answerInteraction('request', answer)).rejects.toThrow('lost');
    expect(commands[1]).toEqual({ ...commands[0], retryOnly: true });
    await controller.answerInteraction('request', answer, { newIntent: true });
    expect(commands[2]!.commandId).not.toBe(commands[0]!.commandId);
  } finally { controller.close(); }
});

for (const change of ['same', 'reordered', 'input', 'consumed', 'restart', 'switched'] as const) test(`typed new answer intent rechecks its current request: ${change}`, async () => {
  const request = { requestId: 'request', kind: 'interaction' as const, prompt: 'Continue?', interaction: { kind: 'confirm' as const, prompt: 'Continue?' }, context: { sessionId: 'session', runId: 1 } };
  let latest: WebRuntimeSessionInfo = { ...session('same'), isRunning: true, pendingRequests: [request] };
  let wait = false;
  let sends = 0;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class Api extends CortxApiClient {
    override async getSession() { if (wait) { started.resolve(); await release.promise; } return structuredClone(latest); }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async answerInteraction() { sends++; return structuredClone(latest); }
  }
  const controller = new SessionController({ api: new Api(), transport: new SilentTransport() });
  try {
    await controller.activate('session');
    if (change === 'reordered') latest = { ...latest, pendingRequests: [{ ...request,
      interaction: { prompt: 'Continue?', kind: 'confirm' }, context: { runId: 1, sessionId: 'session' } }] };
    if (change === 'input') latest = { ...latest, pendingRequests: [{ ...request, interaction: { kind: 'confirm', prompt: 'Different action?' } }] };
    if (change === 'consumed') latest = { ...latest, pendingRequests: [] };
    if (change === 'restart') latest = { ...latest, runtimeIncarnation: 'new' };
    if (change === 'switched') wait = true;
    const pending = controller.answerInteraction('request', { status: 'answered', value: true }, { newIntent: true }).catch(error => error);
    if (wait) { await Promise.race([started.promise, pending]); controller.deactivate(); release.resolve(); }
    const result = await pending;
    const unchanged = change === 'same' || change === 'reordered';
    expect(sends).toBe(unchanged ? 1 : 0);
    if (!unchanged) expect(result).toBeInstanceOf(Error);
  } finally { release.resolve(); controller.close(); }
});

test('typed Remote answer uses the same bounded command receipt path', async () => {
  const commands: Array<Record<string, unknown>> = [];
  const client = new RemoteRuntimeClient({ baseUrl: 'https://fixture.test', apiKey: 'fixture-key', fetch: async (_url, init) => {
    if (init?.method === 'POST') { commands.push(JSON.parse(String(init.body))); if (commands.length < 3) throw new Error('response lost'); return Response.json({ ok: true, session: session('same') }); }
    return Response.json({ session: session('same') });
  } });
  try {
    await client.getSession('session');
    const answer = { status: 'answered' as const, value: 'east' };
    await expect(client.answerInteraction('session', 'request', answer)).rejects.toThrow('lost');
    await expect(client.answerInteraction('session', 'request', answer)).rejects.toThrow('lost');
    expect(commands[1]).toEqual({ ...commands[0], retryOnly: true });
    await client.answerInteraction('session', 'request', answer, { newIntent: true });
    expect(commands[2]!.commandId).not.toBe(commands[0]!.commandId);
    expect(commands[2]).toMatchObject({ requestId: 'request', answer });
  } finally { await client.close(); }
});

test('activate then immediate send waits for the real stream readiness boundary and rejects old-session late readiness', async () => {
  const streams: Array<ReturnType<typeof deferred<void>>> = [];
  let prompts = 0;
  class Transport extends FetchSseTransport {
    override connect(path: string) {
      if (!path.includes('/events?')) return { close() {}, done: Promise.resolve() };
      const state = deferred<void>(); streams.push(state);
      void state.promise.catch(() => undefined);
      return { ready: state.promise, close() { state.reject(new Error('stream closed')); }, done: Promise.resolve() };
    }
  }
  class Api extends CortxApiClient {
    override async getSession(id: string) { return { ...session('same'), id }; }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async prompt(id: string) { prompts++; return { ...session('same'), id }; }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('one');
    const first = controller.send('hello');
    await Bun.sleep(0); expect(prompts).toBe(0);
    streams[0]!.resolve(); await first; expect(prompts).toBe(1);
    await controller.activate('two');
    const stale = controller.send('do not send').catch(error => error);
    await controller.activate('three');
    streams[1]!.resolve();
    expect(await stale).toBeInstanceOf(Error); expect(prompts).toBe(1);
    const failed = controller.send('no unauthorized send').catch(error => error);
    streams[2]!.reject(new Error('HTTP 403'));
    expect((await failed).message).toBe('HTTP 403'); expect(prompts).toBe(1);
    await controller.activate('four');
    const justReady = controller.send('do not redirect after ready').catch(error => error);
    streams[3]!.resolve();
    const switched = deferred<void>();
    queueMicrotask(() => { void controller.activate('five').then(() => switched.resolve()); });
    expect(await justReady).toBeInstanceOf(Error);
    await switched.promise;
    expect(prompts).toBe(1);
  } finally { controller.close(); }
});

test('a newer done tail clears stale pending without changing Runtime-owned running settlement', async () => {
  const request = { requestId: 'old', kind: 'interaction' as const, prompt: 'Old', interaction: { kind: 'confirm' as const, prompt: 'Old' }, context: { sessionId: 'session' } };
  let reads = 0; let headers!: SseHandlers;
  class Transport extends FetchSseTransport {
    override connect(path: string, handlers: SseHandlers) { if (path.includes('/events?')) headers = handlers; return { close() {}, done: Promise.resolve() }; }
  }
  class Api extends CortxApiClient {
    override async getSession() { reads++; return { ...session('same'), pendingRequests: [request], projectionAsOfSequence: 1, runPhase: 'running' as const, acceptsPrompt: false, isRunning: true }; }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [
      { sequence: 1, timestamp: 1, sessionId: 'session', runId: 1, event: { type: 'user_request' as const, request } },
      { sequence: 2, timestamp: 2, sessionId: 'session', runId: 1, event: { type: 'done' as const } },
    ], replayComplete: true, page: { hasMoreBefore: false } }; }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('session');
    headers.onFrame({ type: 'replay-complete', lastSequence: 2, runtimeIncarnation: 'same' });
    while (reads < 2) await Bun.sleep(0);
    await Bun.sleep(0);
    expect(controller.getSnapshot().agent.pendingRequests).toEqual([]);
    expect(controller.getSnapshot().agent.status).toBe('running');
    expect(controller.getSnapshot().session).toMatchObject({ isRunning: true, acceptsPrompt: false });
  } finally { controller.close(); }
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

for (const outcome of ['ready', 'failed', 'switched', 'closed'] as const) test(`Web Agent idle creation preserves fixed-session readiness: ${outcome}`, async () => {
  const gate = deferred<void>();
  void gate.promise.catch(() => undefined);
  const prompts: string[] = [];
  let creates = 0;
  class Api extends CortxApiClient {
    override async createSession(request: import('../src/session/contracts.js').WebCreateSessionRequest = {}) {
      creates++; expect(request.agent).toEqual({ plugin: 'ops', id: 'inspect' });
      return { ...session('same'), id: 'agent' };
    }
    override async getSession(id: string) { return { ...session('same'), id }; }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async prompt(id: string) { prompts.push(id); return { ...session('same'), id }; }
  }
  let attached = false;
  class Transport extends FetchSseTransport {
    override connect(path: string) {
      if (!path.includes('/sessions/agent/events?')) return { close() {}, done: Promise.resolve() };
      attached = true;
      return { ready: gate.promise, close() { gate.reject(new Error('closed')); }, done: Promise.resolve() };
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    const launch = controller.launchAgent({ plugin: 'ops', agent: 'inspect', prompt: 'Read' }).catch(error => error);
    while (!attached) await Bun.sleep(0);
    expect(prompts).toEqual([]);
    if (outcome === 'switched') await controller.activate('other');
    if (outcome === 'closed') controller.close();
    if (outcome === 'failed') gate.reject(new Error('ready failed')); else gate.resolve();
    const result = await launch;
    expect(creates).toBe(1);
    expect(prompts).toEqual(outcome === 'ready' ? ['agent'] : []);
    if (outcome !== 'ready') expect(result).toBeInstanceOf(Error);
    if (outcome !== 'closed') expect(controller.getSnapshot().activeSessionId).toBe(outcome === 'switched' ? 'other' : 'agent');
  } finally { controller.close(); }
});
class SilentTransport extends FetchSseTransport {
  override connect() { return { close() {}, done: Promise.resolve() }; }
}

for (const action of ['send', 'resume'] as const) test(`${action}: a cached-session switch after the helper fence cannot redirect a ready command`, async () => {
  const ready = deferred<void>();
  const calls: string[] = [];
  const schedule: string[] = [];
  class Api extends CortxApiClient {
    override async getSession(id: string) { return { ...session('same'), id }; }
    override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: 'same' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async prompt(id: string) { calls.push(id); schedule.push(`prompt:${id}`); return { ...session('same'), id }; }
    override async resume(id: string) { calls.push(id); schedule.push(`resume:${id}`); return { ...session('same'), id }; }
  }
  class Transport extends FetchSseTransport {
    override connect(path: string) {
      return { ready: path.includes('/sessions/original/events?') ? ready.promise : Promise.resolve(), close() {}, done: Promise.resolve() };
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    // Unlike an unseen Session, a cached Session is synchronously available
    // in activate() before its asynchronous projection refresh completes.
    await controller.activate('cached');
    await controller.activate('original');
    const pending = (action === 'send' ? controller.send('belongs to original') : controller.resume()).catch(error => error);
    ready.resolve(); // Queue helper continuation first: its last fence passes.
    const switched = deferred<void>();
    queueMicrotask(() => {
      schedule.push('switch');
      void controller.activate('cached').then(() => switched.resolve());
    }); // Runs before the caller resumes from that already-passed helper.
    const outcome = await pending;
    await switched.promise;
    expect(calls, JSON.stringify(schedule)).toEqual([]);
    expect(outcome).toBeInstanceOf(Error);
    expect(controller.getSnapshot().activeSessionId).toBe('cached');
  } finally { controller.close(); }
});
for (const action of ['send', 'steer'] as const) {
  test(`${action}: an old incarnation success cannot settle the newer retry receipt`, async () => {
    const old = deferred<WebRuntimeSessionInfo>();
    const current = deferred<WebRuntimeSessionInfo>();
    const commands: WebCommandMetadata[] = [];
    class Api extends CortxApiClient {
      current = session('old');
      override async getSession() { return this.current; }
      override async getSessionBaseline() { return { sessions: [], cursor: 'cursor', runtimeIncarnation: this.current.runtimeIncarnation }; }
      override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
      execute(command: WebCommandMetadata) {
        commands.push(command);
        if (commands.length === 1) return old.promise;
        if (commands.length === 2) return current.promise;
        return Promise.resolve(this.current);
      }
      override prompt(_id: string, _message: string, command: WebCommandMetadata) { return this.execute(command); }
      override steer(_id: string, _message: string, command: WebCommandMetadata) { return this.execute(command); }
    }
    const api = new Api();
    const controller = new SessionController({ api, transport: new SilentTransport() });
    try {
      await controller.activate('session');
      const first = controller[action]('same input');
      // Wait until the first request actually entered transport; send now waits
      // for the finite interaction stream before publishing a new prompt.
      while (!commands.length) await Bun.sleep(0);
      api.current = session('new');
      await controller.activate('session');
      const second = controller[action]('same input', { newIntent: true }).catch(error => error);
      old.resolve(session('old'));
      await first;
      current.reject(new Error('response lost'));
      expect(await second).toBeInstanceOf(Error);
      await controller[action]('same input');
      expect(commands).toHaveLength(3);
      expect(commands[0]!.commandId).not.toBe(commands[1]!.commandId);
      expect(commands[2]).toEqual({ ...commands[1], retryOnly: true });
      expect(controller.getSnapshot().runtimeIncarnation).toBe('new');
    } finally { controller.close(); }
  });
}
