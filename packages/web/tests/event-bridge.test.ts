import { afterEach, describe, expect, test } from 'bun:test';
import type { RuntimeAgentEventEnvelope } from '@cortx-ai/sdk';
import { CortxApiClient, FetchSseTransport, SessionController, resolveComposerPrimaryAction } from '@cortx-ai/client';
import type { SseHandlers, SseSubscription } from '@cortx-ai/client';
import type {
  WebCommandMetadata,
  WebCreateSessionRequest,
  WebEventHistoryResponse,
  WebRuntimeSessionInfo,
  WebSessionBaseline,
} from '@cortx-ai/client';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('SessionController', () => {
  test('keeps approval and question responses outside normal composer submission precedence', () => {
    expect(resolveComposerPrimaryAction(session('a'), true)).toBe('send');
    expect(resolveComposerPrimaryAction({ ...session('a'), runPhase: 'running', isRunning: true }, true)).toBe('queue');
    expect(resolveComposerPrimaryAction({ ...session('a'), runPhase: 'running', isRunning: true }, false)).toBe('abort');
    expect(resolveComposerPrimaryAction({
      ...session('a'),
      runPhase: 'waiting_approval',
      pendingInteraction: {
        requestId: 'approval-1',
        kind: 'approval',
        prompt: 'Allow write?',
        runId: 1,
        runtimeIncarnation: 'runtime-1',
        createdAt: 1,
      },
    }, true)).toBe('approval');
    expect(resolveComposerPrimaryAction({
      ...session('a'),
      runPhase: 'waiting_user',
      pendingInteraction: {
        requestId: 'question-1',
        kind: 'question',
        prompt: 'Which file?',
        runId: 1,
        runtimeIncarnation: 'runtime-1',
        createdAt: 1,
      },
    }, true)).toBe('answer');
    expect(resolveComposerPrimaryAction({
      ...session('a'),
      runPhase: 'interrupted',
      resumable: true,
      acceptsPrompt: true,
    }, false)).toBe('resume');
    expect(resolveComposerPrimaryAction({
      ...session('a'),
      runPhase: 'interrupted',
      resumable: true,
      acceptsPrompt: true,
    }, true)).toBe('resume');
  });

  test('can defer empty-session creation and activation to the Product workspace coordinator', async () => {
    const api = new FakeApi([]);
    const transport = new FakeTransport();
    const controller = new SessionController({
      api,
      transport,
      createInitialSession: false,
      activateInitialSession: false,
    });

    await controller.start();

    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      activeSessionId: null,
      session: null,
      sessions: [],
    });
    expect(api.sessions.size).toBe(0);
    controller.close();
  });

  test('uses the first enabled tool profile when a caller creates a Session without toolMode', async () => {
    const api = new FakeApi([session('a')]);
    const controller = new SessionController({ api, transport: new FakeTransport() });
    await controller.start();

    await controller.createSession({ workingDirectory: '/repo/new-task' });

    expect(api.createRequests).toEqual([{
      workingDirectory: '/repo/new-task',
      toolMode: '@cortx-ai/workspace-tools/coding',
    }]);
    controller.close();
  });

  test('retries one transient Session deletion failure before updating local state', async () => {
    const api = new FakeApi([session('a'), session('b')]);
    api.failDeleteAttempts = 1;
    const controller = new SessionController({ api, transport: new FakeTransport() });
    await controller.start();

    await controller.deleteSession('b');

    expect(api.deleteCalls).toBe(2);
    expect(api.sessions.has('b')).toBe(false);
    expect(controller.getSnapshot().sessions.map((item) => item.id)).toEqual(['a']);
    controller.close();
  });

  test('lets the Product workspace own fallback activation after deleting its active Session', async () => {
    const api = new FakeApi([session('a'), session('b')]);
    api.getSessionOverride = async (id) => {
      if (id === 'b') throw new Error('fallback activation should be Product-owned');
      return api.require(id);
    };
    const controller = new SessionController({ api, transport: new FakeTransport() });
    await controller.start();

    await controller.deleteSession('a', { activateFallback: false });

    expect(api.deleteCalls).toBe(1);
    expect(controller.getSnapshot()).toMatchObject({
      activeSessionId: null,
      session: null,
    });
    expect(controller.getSnapshot().sessions.map((item) => item.id)).toEqual(['b']);
    controller.close();
  });

  test('reopening and duplicate live delivery add only usage newer than the snapshot', async () => {
    const api = new FakeApi([session('a', { usage: { inputTokens: 10, outputTokens: 4 } })]);
    const first = envelope('a', 1, { type: 'done', usage: { inputTokens: 3, outputTokens: 1 } });
    const last = { ...envelope('a', 2, { type: 'done', usage: { inputTokens: 2, outputTokens: 1 } }), runId: 2 };
    api.history = () => history([first, last]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    try {
      await controller.start();
      transport.emitSession('a', { type: 'durable-event', envelope: last });
      expect(controller.store.getState().tokenUsage).toEqual({ inputTokens: 12, outputTokens: 5 });
    } finally { controller.close(); }
  });

  test('foreign durable frames cannot consume a local sequence or leak into chat', async () => {
    const transport = new FakeTransport();
    const controller = new SessionController({ api: new FakeApi([session('a')]), transport });
    await controller.start();
    for (const id of ['other', 'a', 'a']) transport.emitSession('a', {
      type: 'durable-event', envelope: envelope(id, 1, { type: 'text_delta', delta: id }),
    });
    expect(controller.getSnapshot().agent.messages.currentText).toBe('a');
    controller.close();
  });

  test('replay watermark detects a missing last event even without further live traffic', async () => {
    const transport = new FakeTransport();
    const api = new FakeApi([session('a')]);
    api.history = (_, options) => history([envelope('a', options.after ? 2 : 1, { type: 'text_delta', delta: 'x' })]);
    const controller = new SessionController({ api, transport });
    await controller.start();
    transport.emitSession('a', { type: 'replay-complete', lastSequence: 2 });
    await waitFor(() => controller.getSnapshot().history.lastSequence === 2);
    expect(controller.getSnapshot().agent.messages.currentText).toBe('xx');
    controller.close();
  });

  test('fills durable sequence gaps before applying buffered live frames', async () => {
    const api = new FakeApi([session('a')]);
    api.history = (sessionId, options) => {
      if (sessionId !== 'a') return history([]);
      if (options.after === 1) return history([envelope('a', 2, { type: 'text_delta', delta: 'two' })]);
      return history([envelope('a', 1, { type: 'user_message', message: 'start', source: 'prompt' })]);
    };
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });

    await controller.start();
    transport.emitSession('a', { type: 'replay-complete', lastSequence: 1 });
    transport.emitSession('a', {
      type: 'durable-event',
      envelope: envelope('a', 3, { type: 'text_delta', delta: 'three' }),
    });
    await waitFor(() => controller.getSnapshot().history.lastSequence === 3);

    expect(controller.getSnapshot().connection.phase).toBe('live');
    expect(controller.getSnapshot().agent.messages.currentText).toBe('twothree');
    expect(api.historyCalls).toContainEqual({ sessionId: 'a', options: { after: 1, limit: 2000 } });
    controller.close();
  });

  test('batches transient text deltas so streaming does not notify the Markdown surface per token', async () => {
    const transport = new FakeTransport();
    const controller = new SessionController({ api: new FakeApi([session('a')]), transport });
    await controller.start();
    let notifications = 0;
    const unsubscribe = controller.subscribe(() => notifications++);

    for (let offset = 1; offset <= 64; offset++) {
      transport.emitSession('a', {
        type: 'stream-frame',
        frame: {
          kind: 'frame',
          offset,
          afterSequence: 0,
          timestamp: 1_000 + offset,
          sessionId: 'a',
          runId: 1,
          runtimeIncarnation: 'runtime-1',
          event: { type: 'text_delta', delta: 'x' },
        },
      });
    }

    expect(notifications).toBeLessThan(8);
    await waitFor(() => controller.getSnapshot().agent.messages.currentText.length === 64);
    expect(controller.getSnapshot().agent.messages.currentText).toBe('x'.repeat(64));
    unsubscribe();
    controller.close();
  });

  test('deduplicates transient offsets and ignores older offsets without persisting frames', async () => {
    const transport = new FakeTransport();
    const controller = new SessionController({ api: new FakeApi([session('a')]), transport });
    try {
      await controller.start();
      for (const [offset, delta] of [[1, 'a'], [1, 'duplicate'], [3, 'c'], [2, 'late'], [4, 'd']] as const) {
        transport.emitSession('a', transient('a', 1, offset, delta));
      }
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('acd');
      expect(controller.getSnapshot().history.loadedEvents).toBe(0);
    } finally { controller.close(); }
  });

  test('transient run boundaries reject late prior-run frames and frames after durable terminal facts', async () => {
    const api = new FakeApi([session('a')]);
    api.history = () => history([{ ...envelope('a', 1, { type: 'done' }), runId: 1 }]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    try {
      await controller.start();
      transport.emitSession('a', transient('a', 1, 99, 'old baseline run'));
      transport.emitSession('a', { type: 'durable-event', envelope: { ...envelope('a', 2, { type: 'user_message', message: 'next' }), runId: 2 } });
      transport.emitSession('a', transient('a', 2, 1, 'current', 'runtime-1', 2));
      transport.emitSession('a', transient('a', 1, 100, 'old run'));
      transport.emitSession('a', { type: 'durable-event', envelope: { ...envelope('a', 3, { type: 'done' }), runId: 2 } });
      transport.emitSession('a', transient('a', 2, 2, 'after done'));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('');
      expect(controller.getSnapshot().agent.messages.turns.filter(turn => turn.role === 'assistant').map(turn => turn.content)).toEqual(['current']);
      transport.emitSession('a', { type: 'durable-event', envelope: { ...envelope('a', 4, { type: 'user_message', message: 'third' }), runId: 3 } });
      transport.emitSession('a', transient('a', 3, 1, 'first legal frame', 'runtime-1', 4));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('first legal frame');
    } finally { controller.close(); }
  });

  test('transient cursors survive reconnect but reset for session activation and reject retired connection callbacks', async () => {
    const transport = new FakeTransport();
    const controller = new SessionController({ api: new FakeApi([session('a'), session('b')]), transport });
    try {
      await controller.start();
      const old = transport.connections.at(-1)!;
      transport.emitSession('a', transient('a', 1, 2, 'a'));
      await Bun.sleep(25);
      old.handlers.onDisconnect?.();
      await waitFor(() => transport.connections.at(-1) !== old, 1200);
      old.handlers.onFrame(transient('a', 1, 3, 'closed connection'));
      transport.emitSession('a', transient('a', 1, 2, 'repeated'));
      transport.emitSession('a', transient('a', 1, 3, 'new'));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('anew');
      const reconnect = transport.connections.at(-1)!;
      await controller.activate('b');
      reconnect.handlers.onFrame(transient('a', 1, 4, 'wrong session'));
      transport.emitSession('b', transient('b', 1, 1, 'b'));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('b');
      await controller.activate('a');
      reconnect.handlers.onFrame(transient('a', 1, 5, 'old activation'));
      transport.emitSession('a', transient('a', 1, 1, 'fresh activation'));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('fresh activation');
    } finally { controller.close(); }
  });

  test('holds a future-run first transient frame until its durable run boundary instead of finalizing it into the prior run', async () => {
    const api = new FakeApi([session('a')]);
    api.history = () => history([envelope('a', 1, { type: 'user_message', message: 'first' })]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    try {
      await controller.start();
      transport.emitSession('a', transient('a', 1, 1, 'old text', 'runtime-1', 1));
      transport.emitSession('a', transient('a', 2, 1, 'new first', 'runtime-1', 5));
      transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 2, { type: 'done' }) });
      transport.emitSession('a', { type: 'durable-event', envelope: { ...envelope('a', 3, { type: 'user_message', message: 'second' }), runId: 2 } });
      transport.emitSession('a', { type: 'durable-event', envelope: { ...envelope('a', 4, {
        type: 'input_submitted', sessionId: 'a', runId: 2, source: 'prompt',
        message: { role: 'user', content: [{ type: 'text', text: 'second' }] },
      }), runId: 2 } });
      transport.emitSession('a', { type: 'durable-event', envelope: { ...envelope('a', 5, { type: 'turn_start', iteration: 1 }), runId: 2 } });
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.turns.filter(turn => turn.role === 'assistant').map(turn => turn.content)).toEqual(['old text']);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('new first');
      transport.emitSession('a', transient('a', 2, 1, 'duplicate first', 'runtime-1', 5));
      transport.emitSession('a', { type: 'durable-event', envelope: { ...envelope('a', 6, { type: 'text', content: 'new first completed' }), runId: 2 } });
      transport.emitSession('a', { type: 'durable-event', envelope: { ...envelope('a', 7, { type: 'error', error: new Error('stopped'), code: 'user_abort' }), runId: 2 } });
      transport.emitSession('a', transient('a', 2, 2, 'after error'));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('');
      expect(controller.getSnapshot().agent.messages.turns.filter(turn => turn.role === 'assistant').map(turn => turn.content)).toEqual(['old text', 'new first completed']);
    } finally { controller.close(); }
  });

  test('a baseline with completed durable text rejects older transient text but permits the next model turn in the same run', async () => {
    const api = new FakeApi([session('a', { isRunning: true, runPhase: 'running' })]);
    api.history = () => history([
      envelope('a', 1, { type: 'user_message', message: 'start' }),
      envelope('a', 2, { type: 'input_submitted', sessionId: 'a', runId: 1, source: 'prompt', message: { role: 'user', content: [{ type: 'text', text: 'start' }] } }),
      envelope('a', 3, { type: 'turn_start', iteration: 1 }),
      envelope('a', 4, { type: 'text', content: 'completed model response' }),
    ]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    try {
      await controller.start();
      transport.emitSession('a', transient('a', 1, 1, 'old prefix', 'runtime-1', 3));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('completed model response');
      transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 5, { type: 'turn_start', iteration: 2 }) });
      transport.emitSession('a', transient('a', 1, 2, 'next response', 'runtime-1', 5));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('next response');
      expect(controller.getSnapshot().agent.messages.turns.filter(turn => turn.role === 'assistant').map(turn => turn.content)).toEqual(['completed model response']);
    } finally { controller.close(); }
  });

  test('causal sequence barriers separate reordered model turns within the same run', async () => {
    const api = new FakeApi([session('a')]);
    api.history = () => history([envelope('a', 1, { type: 'turn_start', iteration: 1 })]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    try {
      await controller.start();
      transport.emitSession('a', transient('a', 1, 2, 'second prefix', 'runtime-1', 4));
      transport.emitSession('a', transient('a', 1, 1, 'first prefix', 'runtime-1', 1));
      transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 2, { type: 'text', content: 'first complete' }) });
      transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 3, { type: 'turn_end', iteration: 1, toolCallCount: 0 }) });
      transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 4, { type: 'turn_start', iteration: 2 }) });
      transport.emitSession('a', transient('a', 1, 3, 'late prior-turn suffix', 'runtime-1', 1));
      transport.emitSession('a', transient('a', 1, 4, ' continued', 'runtime-1', 4));
      await Bun.sleep(25);
      expect(controller.store.getState().messages.turns.filter(turn => turn.role === 'assistant').map(turn => turn.content)).toEqual(['first complete']);
      expect(controller.store.getState().messages.currentText).toBe('second prefix continued');
    } finally { controller.close(); }
  });

  for (const outcome of ['success', 'error', 'abort'] as const) {
    test(`causal buffer overflow is bounded and ${outcome} never fabricates dropped transient history`, async () => {
      const api = new FakeApi([session('a')]);
      api.history = () => history([envelope('a', 1, { type: 'turn_start', iteration: 1 })]);
      const transport = new FakeTransport();
      const controller = new SessionController({ api, transport });
      try {
        await controller.start();
        for (let offset = 1; offset <= 260; offset++) transport.emitSession('a', transient('a', 1, offset, 'x', 'runtime-1', 4));
        expect(controller.store.getState().messages.currentText).toBe('');
        expect(controller.getSnapshot().connection.message).toContain('excess deltas dropped');
        transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 2, { type: 'text', content: 'first' }) });
        transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 3, { type: 'turn_end', iteration: 1, toolCallCount: 0 }) });
        transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 4, { type: 'turn_start', iteration: 2 }) });
        await Bun.sleep(25);
        expect(controller.store.getState().messages.currentText).toBe('x'.repeat(256));
        if (outcome === 'success') {
          transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 5, { type: 'text', content: 'x'.repeat(260) }) });
          transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 6, { type: 'done' }) });
        } else {
          transport.emitSession('a', { type: 'durable-event', envelope: envelope('a', 5, { type: 'error', error: new Error('ended'), code: outcome === 'abort' ? 'user_abort' : 'stream_error' }) });
        }
        expect(controller.store.getState().messages.currentText).toBe('');
        expect(controller.store.getState().messages.turns.at(-1)?.content).toBe('x'.repeat(outcome === 'success' ? 260 : 256));
        expect(controller.getSnapshot().history.loadedEvents).toBe(outcome === 'success' ? 6 : 5);
      } finally { controller.close(); }
    });
  }

  test('missing invalid and truncated causal anchors are ignored; unknown future anchors do not bypass durable history', async () => {
    const api = new FakeApi([session('a')]);
    api.history = () => history([envelope('a', 5, { type: 'turn_start', iteration: 2 })]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    try {
      await controller.start();
      const missing = transient('a', 1, 1, 'missing');
      const { afterSequence: _removed, ...frame } = missing.frame;
      transport.emitSession('a', { ...missing, frame });
      for (const after of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 3, 1000]) {
        transport.emitSession('a', transient('a', 1, 1, 'invalid', 'runtime-1', after));
      }
      transport.emitSession('a', transient('a', 1, 2, 'current', 'runtime-1', 5));
      await Bun.sleep(25);
      expect(controller.store.getState().messages.currentText).toBe('current');
      expect(controller.getSnapshot().history.loadedEvents).toBe(1);
    } finally { controller.close(); }
  });

  test('transient incarnation reset fences old frames while loading a new baseline and permits the new run first offset', async () => {
    const api = new FakeApi([session('a')]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    try {
      await controller.start();
      const old = transport.connections.at(-1)!;
      transport.emitSession('a', transient('a', 9, 10, 'old runtime'));
      await Bun.sleep(25);
      const baseline = deferred<WebEventHistoryResponse>();
      api.history = () => baseline.promise;
      api.sessions.set('a', session('a', { runtimeIncarnation: 'runtime-2' }));
      transport.emitSummary({ type: 'session-change', changeType: 'updated', sessionId: 'a', summary: {
        ...api.require('a'),
      } });
      expect(old.closed).toBe(true);
      old.handlers.onFrame(transient('a', 9, 11, 'late old runtime'));
      baseline.resolve(history([{ ...envelope('a', 1, { type: 'user_message', message: 'new' }), runId: 1 }]));
      await waitFor(() => transport.connections.at(-1) !== old);
      transport.emitSession('a', transient('a', 9, 12, 'wrong incarnation'));
      transport.emitSession('a', transient('a', 1, 1, 'new runtime', 'runtime-2', 1));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('new runtime');
      expect(controller.getSnapshot().history.lastSequence).toBe(1);
    } finally { controller.close(); }
  });

  test('a terminal resync baseline discards buffered transient frames instead of replaying them after durable content', async () => {
    const api = new FakeApi([session('a')]);
    api.history = () => history([envelope('a', 1, { type: 'user_message', message: 'start' })]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    try {
      await controller.start();
      transport.emitSession('a', transient('a', 1, 1, 'partial', 'runtime-1', 1));
      const repair = deferred<WebEventHistoryResponse>();
      api.history = () => repair.promise;
      transport.emitSession('a', { type: 'reset-required', reason: 'history-truncated' });
      transport.emitSession('a', transient('a', 1, 2, 'buffered late', 'runtime-1', 1));
      repair.resolve(history([
        envelope('a', 1, { type: 'user_message', message: 'start' }),
        envelope('a', 2, { type: 'text', content: 'durable answer' }),
        envelope('a', 3, { type: 'done' }),
      ]));
      await waitFor(() => controller.getSnapshot().connection.phase === 'live');
      transport.emitSession('a', transient('a', 1, 3, 'after baseline', 'runtime-1', 1));
      await Bun.sleep(25);
      expect(controller.getSnapshot().agent.messages.currentText).toBe('');
      expect(controller.getSnapshot().agent.messages.turns.filter(turn => turn.role === 'assistant').map(turn => turn.content)).toEqual(['durable answer']);
      expect(controller.getSnapshot().history.loadedEvents).toBe(3);
    } finally { controller.close(); }
  });

  test('transient high-water marks are local to each active controller, not shared between concurrent sessions', async () => {
    const transports = [new FakeTransport(), new FakeTransport()];
    const controllers = ['a', 'b'].map((id, index) => new SessionController({ api: new FakeApi([session(id)]), transport: transports[index] }));
    try {
      await Promise.all(controllers.map(controller => controller.start()));
      transports[0].emitSession('a', transient('a', 1, 8, 'a'));
      transports[1].emitSession('b', transient('b', 1, 1, 'b'));
      for (const offset of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        transports[1].emitSession('b', transient('b', 1, offset, 'invalid'));
      }
      transports[1].emitSession('b', transient('b', 1, 2, 'current', 'retired-runtime'));
      transports[1].emitSession('b', transient('b', 1, 2, '2'));
      await Bun.sleep(25);
      expect(controllers.map(controller => controller.getSnapshot().agent.messages.currentText)).toEqual(['a', 'b2']);
    } finally { controllers.forEach(controller => controller.close()); }
  });

  test('a retired resync baseline cannot block the new active session baseline or its transient first frame', async () => {
    const api = new FakeApi([session('a'), session('b')]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    const oldRepair = deferred<WebEventHistoryResponse>();
    try {
      await controller.start();
      api.history = id => id === 'a' ? oldRepair.promise : history([]);
      transport.emitSession('a', { type: 'reset-required' });
      await controller.activate('b');
      transport.emitSession('b', { type: 'reset-required' });
      transport.emitSession('b', transient('b', 1, 1, 'b'));
      await waitFor(() => controller.getSnapshot().connection.phase === 'live');
      oldRepair.resolve(history([envelope('a', 1, { type: 'done' })]));
      await Bun.sleep(25);
      expect(controller.getSnapshot().activeSessionId).toBe('b');
      expect(controller.getSnapshot().agent.messages.currentText).toBe('b');
      expect(api.historyCalls.filter(call => call.sessionId === 'b')).toHaveLength(2);
    } finally { oldRepair.resolve(history([])); controller.close(); }
  });

  test('falls back to a full replay when one tail repair cannot close the live gap', async () => {
    const api = new FakeApi([session('a')]);
    api.history = (sessionId, options) => {
      if (sessionId !== 'a') return history([]);
      if (options.after === 1) return history([envelope('a', 2, { type: 'text_delta', delta: 'two' })]);
      if (options.limit === 2000) {
        return history([
          envelope('a', 1, { type: 'user_message', message: 'start', source: 'prompt' }),
          envelope('a', 2, { type: 'text_delta', delta: 'two' }),
          envelope('a', 3, { type: 'text_delta', delta: 'three' }),
        ]);
      }
      return history([envelope('a', 1, { type: 'user_message', message: 'start', source: 'prompt' })]);
    };
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });

    await controller.start();
    transport.emitSession('a', { type: 'replay-complete', lastSequence: 1 });
    transport.emitSession('a', {
      type: 'durable-event',
      envelope: envelope('a', 4, { type: 'text_delta', delta: 'four' }),
    });
    await waitFor(() => controller.getSnapshot().history.lastSequence === 4);

    expect(controller.getSnapshot().agent.messages.currentText).toBe('twothreefour');
    expect(api.historyCalls).toContainEqual({ sessionId: 'a', options: { limit: 2000 } });
    controller.close();
  });

  test('uses an activation generation fence so a late session cannot replace the current one', async () => {
    const api = new FakeApi([session('a'), session('b')]);
    const pendingB = deferred<WebRuntimeSessionInfo>();
    api.getSessionOverride = (id) => (id === 'b' ? pendingB.promise : Promise.resolve(api.require(id)));
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    await controller.start();

    const switchToB = controller.activate('b');
    const switchBackToA = controller.activate('a');
    await switchBackToA;
    pendingB.resolve(api.require('b'));
    await switchToB;

    expect(controller.getSnapshot().activeSessionId).toBe('a');
    expect(controller.getSnapshot().session?.id).toBe('a');
    controller.close();
  });

  test('ignores older-history responses after the active session changes', async () => {
    const api = new FakeApi([session('a'), session('b')]);
    const olderA = deferred<WebEventHistoryResponse>();
    api.history = (sessionId, options) => {
      if (sessionId === 'a' && options.before === 2) return olderA.promise;
      if (sessionId === 'a') return history([envelope('a', 2, { type: 'text', content: 'current-a' })]);
      return history([envelope('b', 1, { type: 'text', content: 'current-b' })]);
    };
    const controller = new SessionController({ api, transport: new FakeTransport() });
    await controller.start();

    const loadingOlder = controller.loadOlderHistory();
    await waitFor(() => controller.getSnapshot().history.loadingOlder);
    await controller.activate('b');
    olderA.resolve(history([envelope('a', 1, { type: 'text', content: 'older-a' })]));
    await loadingOlder;

    expect(controller.getSnapshot().activeSessionId).toBe('b');
    expect(controller.getSnapshot().history).toMatchObject({ sessionId: 'b', firstSequence: 1, lastSequence: 1 });
    expect(controller.getSnapshot().agent.messages.currentText).toBe('current-b');
    controller.close();
  });

  test('hydrates sessions that appear in the atomic baseline but not the initial list', async () => {
    const api = new FakeApi([session('a'), session('b')]);
    api.listSessionsOverride = async () => [api.require('a')];
    const controller = new SessionController({ api, transport: new FakeTransport() });

    await controller.start();

    expect(controller.getSnapshot().sessions.map((value) => value.id).sort()).toEqual(['a', 'b']);
    controller.close();
  });

  test('falls back when the active session is removed and ignores its late projection', async () => {
    const api = new FakeApi([session('a'), session('b')]);
    const lateA = deferred<WebRuntimeSessionInfo>();
    let delayA = false;
    api.getSessionOverride = (id) => delayA && id === 'a' ? lateA.promise : Promise.resolve(api.require(id));
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    await controller.start();

    delayA = true;
    transport.emitSummary({
      type: 'session-change',
      changeType: 'updated',
      sessionId: 'a',
      summary: { ...session('a'), lastActivityAt: 3 },
    });
    transport.emitSummary({ type: 'session-change', changeType: 'removed', sessionId: 'a' });
    await waitFor(() => controller.getSnapshot().activeSessionId === 'b');

    lateA.resolve(session('a', { lastActivityAt: 4 }));
    await Bun.sleep(0);
    expect(controller.getSnapshot().session?.id).toBe('b');
    expect(controller.getSnapshot().sessions.map((value) => value.id)).toEqual(['b']);
    controller.close();
  });

  test('submits running input to the Runtime queue and cancels it through the command boundary', async () => {
    const running = session('run', {
      isRunning: true,
      runPhase: 'running',
      acceptsPrompt: false,
    });
    const api = new FakeApi([running]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    await controller.start();

    await controller.send('next input');
    const followUp = api.followUps[0];
    expect(followUp.message).toBe('next input');
    expect(followUp.inputId).toBe(followUp.command.commandId);
    expect(followUp.command.expectedRuntimeIncarnation).toBe('runtime-1');
    expect(controller.getSnapshot().session?.queuedInputs).toEqual([
      expect.objectContaining({ inputId: followUp.inputId, message: 'next input', state: 'queued' }),
    ]);

    await controller.cancelFollowUp(followUp.inputId);
    expect(api.cancelledInputs).toEqual([followUp.inputId]);
    expect(controller.getSnapshot().session?.queuedInputs).toEqual([]);
    controller.close();
  });

  test('terminal content and an older projection cannot clear Runtime cleanup ownership', async () => {
    const running = session('a', { isRunning: true, runPhase: 'running', projectionAsOfSequence: 5 });
    const api = new FakeApi([running]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    await controller.start();
    // An older HTTP query can race a newer summary; sequence protection applies
    // within one incarnation, independently from the UI's request generation.
    api.getSessionOverride = async () => session('a', { projectionAsOfSequence: 4 });
    transport.emitSummary({ type: 'session-change', changeType: 'updated', sessionId: 'a', summary: running });
    await Bun.sleep(0);
    expect(controller.getSnapshot().session?.isRunning).toBe(true);
    expect(controller.store.getState().status).toBe('running');
    controller.close();
  });

  for (const wasRunning of [true, false]) {
    test(`a delayed same-sequence ${wasRunning ? 'running' : 'idle'} read cannot overwrite a newer summary`, async () => {
      const old = session('a', { isRunning: wasRunning, runPhase: wasRunning ? 'running' : 'idle', projectionAsOfSequence: 5 });
      const latest = session('a', { isRunning: !wasRunning, runPhase: wasRunning ? 'idle' : 'running', projectionAsOfSequence: 5 });
      const api = new FakeApi([old]);
      const transport = new FakeTransport();
      const controller = new SessionController({ api, transport });
      await controller.start();
      const delayed = deferred<WebRuntimeSessionInfo>();
      const detail = deferred<WebRuntimeSessionInfo>();
      api.getSessionOverride = () => delayed.promise;
      transport.emitSession('a', { type: 'replay-complete' });
      api.getSessionOverride = () => detail.promise;
      transport.emitSummary({ type: 'session-change', changeType: 'updated', sessionId: 'a', summary: latest });
      // Summary settlement is usable without waiting for a detail GET.
      expect(controller.getSnapshot().session?.isRunning).toBe(!wasRunning);
      delayed.resolve(old);
      await Bun.sleep(0);
      expect(controller.getSnapshot().session?.isRunning).toBe(!wasRunning);
      expect(controller.store.getState().status).toBe(wasRunning ? 'idle' : 'running');
      detail.resolve(latest);
      controller.close();
    });
  }

  test('a delayed reconnect baseline cannot clear same-sequence prompt admission', async () => {
    const idle = session('a', { projectionAsOfSequence: 5 });
    const running = session('a', { projectionAsOfSequence: 5, isRunning: true, runPhase: 'running' });
    const api = new FakeApi([idle]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    await controller.start();
    const baseline = deferred<WebSessionBaseline>();
    api.getSessionBaselineOverride = () => baseline.promise;
    transport.emitSummary({ type: 'reset-required' });
    api.prompt = async () => running;
    await controller.send('new prompt');
    expect(controller.getSnapshot().session?.isRunning).toBe(true);
    baseline.resolve({ runtimeIncarnation: 'runtime-1', cursor: 'delayed', sessions: [idle] });
    await Bun.sleep(0);
    expect(controller.getSnapshot().session?.isRunning).toBe(true);
    expect(controller.store.getState().status).toBe('running');
    controller.close();
  });

  test('a baseline missing-session read cannot overwrite a session activated while hydration waits', async () => {
    const api = new FakeApi([session('a')]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    await controller.start();
    const delayed = deferred<WebRuntimeSessionInfo>();
    let hydrating = false;
    api.getSessionBaselineOverride = async () => ({ runtimeIncarnation: 'runtime-1', cursor: 'missing', sessions: [session('a'), session('created')] });
    api.getSessionOverride = async (id) => {
      if (id === 'created' && !hydrating) { hydrating = true; return delayed.promise; }
      return api.require(id);
    };
    transport.emitSummary({ type: 'reset-required' });
    await waitFor(() => hydrating);
    await controller.createSession({});
    api.prompt = async () => session('created', { isRunning: true, runPhase: 'running' });
    await controller.send('new prompt');
    delayed.resolve(session('created'));
    await Bun.sleep(0);
    expect(controller.getSnapshot().session?.id).toBe('created');
    expect(controller.getSnapshot().session?.isRunning).toBe(true);
    expect(controller.store.getState().status).toBe('running');
    controller.close();
  });


  test('keeps command metadata stable in typed mutation payloads and submits canonical profile use', async () => {
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input), 'http://web');
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ path: url.pathname, body });
      return jsonResponse({
        session: session('api', {
          toolMode: '@cortx-ai/workspace-tools/coding',
          toolProfile: '@cortx-ai/workspace-tools/coding',
        }),
      });
    }) as typeof fetch;
    const api = new CortxApiClient('secret');
    const command = { commandId: 'command-1', expectedRuntimeIncarnation: 'runtime-1' };

    await api.updateSession('api', { toolMode: '@cortx-ai/workspace-tools/coding' }, command);
    await api.prompt('api', 'hello', command);

    expect(calls[0]).toEqual({
      path: '/sessions/api',
      body: {
        toolMode: '@cortx-ai/workspace-tools/coding',
        commandId: 'command-1',
        expectedRuntimeIncarnation: 'runtime-1',
      },
    });
    expect(calls[1].body).toMatchObject(command);
  });

  test('reuses the original input command when an accepted response is lost', async () => {
    const api = new FakeApi([session('a')]);
    api.failNextPrompt = true;
    const controller = new SessionController({ api, transport: new FakeTransport() });
    await controller.start();

    await expect(controller.send('retry me')).rejects.toThrow('response lost');
    await controller.send('retry me');

    expect(api.prompts).toHaveLength(2);
    expect(api.prompts[1]?.command).toEqual({ ...api.prompts[0]?.command, retryOnly: true });

    await controller.send('retry me');
    expect(api.prompts[2]?.command.commandId).not.toBe(api.prompts[0]?.command.commandId);
    controller.close();
  });

  test('restarts cleanly after a StrictMode-style close between starts', async () => {
    const api = new FakeApi([session('a')]);
    const transport = new FakeTransport();
    const controller = new SessionController({ api, transport });
    const first = controller.start();
    controller.close();
    await first.catch(() => undefined);
    await controller.start();

    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().session?.id).toBe('a');
    controller.close();
  });
});

class FakeApi extends CortxApiClient {
  readonly sessions = new Map<string, WebRuntimeSessionInfo>();
  readonly createRequests: WebCreateSessionRequest[] = [];
  readonly historyCalls: Array<{ sessionId: string; options: { after?: number; before?: number; limit?: number } }> = [];
  readonly followUps: Array<{ message: string; inputId: string; command: WebCommandMetadata }> = [];
  readonly prompts: Array<{ message: string; command: WebCommandMetadata }> = [];
  readonly cancelledInputs: string[] = [];
  deleteCalls = 0;
  failDeleteAttempts = 0;
  failNextPrompt = false;
  history: (sessionId: string, options: { after?: number; before?: number; limit?: number }) => WebEventHistoryResponse | Promise<WebEventHistoryResponse> =
    () => history([]);
  getSessionOverride?: (id: string) => Promise<WebRuntimeSessionInfo>;
  getSessionBaselineOverride?: () => Promise<WebSessionBaseline>;
  listSessionsOverride?: () => Promise<WebRuntimeSessionInfo[]>;

  constructor(sessions: WebRuntimeSessionInfo[]) {
    super('fake');
    sessions.forEach((value) => this.sessions.set(value.id, value));
  }

  require(id: string): WebRuntimeSessionInfo {
    const value = this.sessions.get(id);
    if (!value) throw new Error(`Unknown session: ${id}`);
    return value;
  }

  override async listSessions() {
    return this.listSessionsOverride ? this.listSessionsOverride() : [...this.sessions.values()];
  }

  override async listModels() {
    return [];
  }

  override async listToolProfiles() {
    return [{ id: 'coding', use: '@cortx-ai/workspace-tools/coding', tools: [] }];
  }

  override async listAgents() {
    return [];
  }

  override async listAgentPlugins() {
    return [];
  }

  override async getSessionBaseline(): Promise<WebSessionBaseline> {
    if (this.getSessionBaselineOverride) return this.getSessionBaselineOverride();
    return {
      runtimeIncarnation: 'runtime-1',
      cursor: 'cursor-1',
      sessions: [...this.sessions.values()].map((value) => ({
        id: value.id,
        createdAt: value.createdAt,
        lastActivityAt: value.lastActivityAt,
        model: value.model,
        toolProfile: value.toolProfile ?? value.toolMode,
        pluginGeneration: value.pluginGeneration ?? 'plugins-1',
        runtimeIncarnation: value.runtimeIncarnation,
        projectionAsOfSequence: value.projectionAsOfSequence,
        runPhase: value.runPhase,
        sessionHealth: value.sessionHealth,
        resumable: value.resumable,
        acceptsPrompt: value.acceptsPrompt,
        isRunning: value.isRunning,
      })),
    };
  }

  override async getSession(id: string) {
    return this.getSessionOverride ? this.getSessionOverride(id) : this.require(id);
  }

  override async getEventHistory(
    sessionId: string,
    options: { after?: number; before?: number; limit?: number } = {},
  ) {
    this.historyCalls.push({ sessionId, options });
    return await this.history(sessionId, options);
  }

  override async createSession(request: WebCreateSessionRequest) {
    this.createRequests.push(request);
    const created = session('created');
    this.sessions.set(created.id, created);
    return created;
  }

  override async deleteSession(sessionId: string): Promise<void> {
    this.deleteCalls += 1;
    if (this.failDeleteAttempts > 0) {
      this.failDeleteAttempts -= 1;
      throw new Error('temporary delete failure');
    }
    this.sessions.delete(sessionId);
  }

  override async prompt(sessionId: string, message: string, command: WebCommandMetadata) {
    this.prompts.push({ message, command });
    if (this.failNextPrompt) {
      this.failNextPrompt = false;
      throw new Error('response lost');
    }
    return this.require(sessionId);
  }

  override async followUp(
    sessionId: string,
    message: string,
    inputId: string,
    command: WebCommandMetadata,
  ) {
    this.followUps.push({ message, inputId, command });
    const current = this.require(sessionId);
    const next = {
      ...current,
      queuedInputs: [
        ...current.queuedInputs,
        {
          inputId,
          message,
          acceptedAt: 10,
          admissionSequence: 2,
          state: 'queued' as const,
        },
      ],
    };
    this.sessions.set(sessionId, next);
    return next;
  }

  override async cancelFollowUp(sessionId: string, inputId: string) {
    this.cancelledInputs.push(inputId);
    const current = this.require(sessionId);
    const next = { ...current, queuedInputs: current.queuedInputs.filter((input) => input.inputId !== inputId) };
    this.sessions.set(sessionId, next);
    return next;
  }
}

class FakeTransport extends FetchSseTransport {
  readonly connections: Array<{ path: string; handlers: SseHandlers; closed: boolean }> = [];

  constructor() {
    super('fake');
  }

  override connect(path: string, handlers: SseHandlers): SseSubscription {
    const connection = { path, handlers, closed: false };
    this.connections.push(connection);
    handlers.onOpen?.();
    return {
      close: () => {
        connection.closed = true;
      },
      done: Promise.resolve(),
    };
  }

  emitSession(sessionId: string, frame: unknown): void {
    const connection = [...this.connections]
      .reverse()
      .find((entry) => !entry.closed && entry.path.includes(`/sessions/${sessionId}/events?`));
    if (!connection) throw new Error(`No stream for ${sessionId}`);
    connection.handlers.onFrame(frame);
  }

  emitSummary(frame: unknown): void {
    const connection = [...this.connections]
      .reverse()
      .find((entry) => !entry.closed && entry.path.startsWith('/sessions/feed?'));
    if (!connection) throw new Error('No summary stream');
    connection.handlers.onFrame(frame);
  }
}

function session(id: string, patch: Partial<WebRuntimeSessionInfo> = {}): WebRuntimeSessionInfo & Required<Pick<WebRuntimeSessionInfo, 'toolProfile' | 'pluginGeneration'>> {
  return {
    id,
    createdAt: 1,
    lastActivityAt: id === 'a' ? 2 : 1,
    workingDirectory: '/repo',
    model: 'model',
    toolMode: '@cortx-ai/workspace-tools/coding',
    approvalMode: 'interactive',
    runtimeIncarnation: 'runtime-1',
    projectionAsOfSequence: 1,
    eventRetention: { oldestAvailableSequence: 1, lastAvailableSequence: 1 },
    runPhase: 'idle',
    sessionHealth: 'healthy',
    resumable: false,
    acceptsPrompt: true,
    pendingInteraction: null,
    queuedInputs: [],
    isRunning: false,
    eventCount: 1,
    ...patch,
    toolProfile: patch.toolProfile ?? '@cortx-ai/workspace-tools/coding',
    pluginGeneration: patch.pluginGeneration ?? 'plugins-1',
  };
}

function envelope(sessionId: string, sequence: number, event: RuntimeAgentEventEnvelope['event']): RuntimeAgentEventEnvelope {
  return {
    sequence,
    timestamp: 1000 + sequence,
    sessionId,
    runId: 1,
    event,
  };
}

function transient(sessionId: string, runId: number, offset: number, delta: string, runtimeIncarnation = 'runtime-1', afterSequence = 0) {
  return { type: 'stream-frame', frame: { kind: 'frame', sessionId, runId, offset, runtimeIncarnation, afterSequence,
    timestamp: 1000 + offset, event: { type: 'text_delta', delta } } };
}

function history(events: RuntimeAgentEventEnvelope[]): WebEventHistoryResponse {
  return {
    events,
    replayComplete: true,
    page: {
      hasMoreBefore: false,
      firstSequence: events[0]?.sequence,
      lastSequence: events.at(-1)?.sequence,
    },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await Bun.sleep(0);
  }
  throw new Error('Timed out waiting for controller state');
}
