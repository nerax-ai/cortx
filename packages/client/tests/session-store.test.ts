import { describe, test, expect } from 'bun:test';
import { AgentStore } from '../src/index';
import type { AgentState } from '../src/index';
import type { AgentEvent } from '@cortx-ai/sdk';

describe('AgentStore', () => {
  test('pending request reconciliation cannot write through a synchronous session switch', () => {
    const store = new AgentStore();
    store.reset('session-a');
    store.onChange(() => {
      if (store.getState().pendingQuestion) store.reset('session-b');
    });
    store.syncRuntimeSession({ sessionId: 'session-a', isRunning: true,
      pendingQuestion: { toolCallId: 'request', question: 'Which region?' } });
    expect(store.getState().sessionId).toBe('session-b');
    expect(store.getState().status).toBe('idle');
    expect(store.getState().pendingQuestion).toBeNull();
  });

  test('initial state is idle with empty fields', () => {
    const store = new AgentStore();
    const state = store.getState();
    expect(state.status).toBe('idle');
    expect(state.messages.turns).toEqual([]);
    expect(state.messages.currentText).toBe('');
    expect(state.messages.currentThinking).toBe('');
    expect(state.iteration).toBe(0);
    expect(state.toolCalls.size).toBe(0);
    expect(state.tokenUsage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(state.agentSessions.size).toBe(0);
    expect(state.activity).toEqual([]);
    expect(state.error).toBeUndefined();
    expect(state.sessionId).toMatch(/^sess_/);
  });

  test('dispatch turn_start sets running and increments iteration', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'turn_start', iteration: 1 });
    expect(store.getState().status).toBe('running');
    expect(store.getState().iteration).toBe(1);
  });

  test('dispatch text_delta appends to currentText', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'text_delta', delta: 'Hello' });
    store.dispatch({ type: 'text_delta', delta: ' world' });
    expect(store.getState().messages.currentText).toBe('Hello world');
  });

  test('dispatchMany applies replay events with a single notification', () => {
    const store = new AgentStore();
    let changes = 0;
    store.onChange(() => {
      changes++;
    });

    store.dispatchMany([
      { event: { type: 'turn_start', iteration: 1 }, timestamp: 1_000 },
      { event: { type: 'text_delta', delta: 'Hello' }, timestamp: 1_200 },
      { event: { type: 'text_delta', delta: ' world' }, timestamp: 1_400 },
      { event: { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } }, timestamp: 2_000 },
    ]);

    expect(changes).toBe(1);
    expect(store.getState().messages.turns.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Hello world',
      duration: 1,
    });
    expect(store.getState().tokenUsage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  test('dispatch user_message restores persisted user turns', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'user_message', message: 'Review this diff', source: 'prompt' }, 1_000);

    expect(store.getState().messages.turns).toEqual([
      {
        role: 'user',
        content: 'Review this diff',
        timestamp: 1_000,
        source: 'prompt',
      },
    ]);
  });

  test('preserves follow-up origin when replaying queued user input', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'user_message', message: 'Read package.json next', source: 'follow_up' }, 2_000);

    expect(store.getState().messages.turns[0]).toMatchObject({
      role: 'user',
      content: 'Read package.json next',
      source: 'follow_up',
    });
  });

  test('closes the active assistant turn before a delivered follow-up begins the next turn', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'user_message', message: 'Primary request', source: 'prompt' }, 1_000);
    store.dispatch({ type: 'turn_start', iteration: 1 }, 1_000);
    store.dispatch({ type: 'text', content: 'Primary response' }, 2_000);
    store.dispatch({ type: 'user_message', message: 'Queued request', source: 'follow_up' }, 3_000);
    store.dispatch({ type: 'turn_start', iteration: 2 }, 3_001);

    expect(store.getState().messages.turns).toEqual([
      { role: 'user', content: 'Primary request', timestamp: 1_000, source: 'prompt' },
      { role: 'assistant', content: 'Primary response', timestamp: 3_000, duration: 2 },
      { role: 'user', content: 'Queued request', timestamp: 3_000, source: 'follow_up' },
    ]);
  });

  test('dispatch thinking_delta appends to currentThinking', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'thinking_delta', delta: 'Let me think' });
    expect(store.getState().messages.currentThinking).toBe('Let me think');
  });

  test('dispatch text sets currentText directly', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'text_delta', delta: 'partial' });
    store.dispatch({ type: 'text', content: 'final text' });
    expect(store.getState().messages.currentText).toBe('final text');
  });

  test('dispatch thinking sets currentThinking directly', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'thinking', content: 'deep thought' });
    expect(store.getState().messages.currentThinking).toBe('deep thought');
  });

  test('dispatch tool_use adds tool call as pending', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'tc_1', toolName: 'bash', input: '{"command":"ls"}' } });
    const tc = store.getState().toolCalls.get('tc_1');
    expect(tc).toBeDefined();
    expect(tc!.toolName).toBe('bash');
    expect(tc!.status).toBe('pending');
    expect(tc!.input).toBe('{"command":"ls"}');
    expect(store.getState().activity).toHaveLength(1);
    expect(store.getState().activity[0]).toMatchObject({
      kind: 'tool',
      id: 'tc_1',
      entry: { toolName: 'bash', status: 'pending' },
    });
  });

  test('dispatch tool_use snapshots currentText into turns', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'text_delta', delta: 'Some text' });
    store.dispatch({ type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'tc_1', toolName: 'bash', input: '{}' } });
    expect(store.getState().messages.turns).toHaveLength(1);
    expect(store.getState().messages.turns[0].role).toBe('assistant');
    expect(store.getState().messages.turns[0].content).toBe('Some text');
    expect(store.getState().messages.currentText).toBe('');
  });

  test('dispatch tool_progress updates progress text', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'tc_1', toolName: 'bash', input: '{}' } });
    store.dispatch({ type: 'tool_progress', toolCallId: 'tc_1', text: 'Running...' });
    expect(store.getState().toolCalls.get('tc_1')!.progress).toBe('Running...');
  });

  test('dispatch tool_result marks tool as complete', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'tc_1', toolName: 'bash', input: '{}' } });
    store.dispatch({ type: 'tool_result', toolCallId: 'tc_1', result: 'output', isError: false, details: { preview: 'diff' } });
    const tc = store.getState().toolCalls.get('tc_1');
    expect(tc!.status).toBe('complete');
    expect(tc!.result).toBe('output');
    expect(tc!.isError).toBe(false);
    expect(tc!.details).toEqual({ preview: 'diff' });
    expect(store.getState().activity[0]).toMatchObject({
      kind: 'tool',
      id: 'tc_1',
      entry: { status: 'complete', result: 'output', isError: false, details: { preview: 'diff' } },
    });
  });

  test('terminal errors settle pending tool cards instead of leaving them waiting forever', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'tc_abort', toolName: 'bash', input: '{}' } });
    store.dispatch({ type: 'error', error: new Error('Run stopped by user'), code: 'user_abort' });

    expect(store.getState().toolCalls.get('tc_abort')).toMatchObject({
      status: 'complete',
      isError: true,
      result: 'Run stopped by user',
    });
    expect(store.getState().activity[0]).toMatchObject({
      kind: 'tool',
      id: 'tc_abort',
      entry: { status: 'complete', isError: true, result: 'Run stopped by user' },
    });
    expect(store.getState()).toMatchObject({ status: 'idle', error: 'Run stopped by user' });
  });

  test('dispatch tool_result with error', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'tc_1', toolName: 'bash', input: '{}' } });
    store.dispatch({ type: 'tool_result', toolCallId: 'tc_1', result: 'Command failed', isError: true });
    const tc = store.getState().toolCalls.get('tc_1');
    expect(tc!.status).toBe('complete');
    expect(tc!.isError).toBe(true);
  });

  test('dispatch done accumulates token usage and sets idle', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'text_delta', delta: 'final text' });
    store.dispatch({ type: 'done', usage: { inputTokens: 100, outputTokens: 50 } });
    expect(store.getState().status).toBe('idle');
    expect(store.getState().tokenUsage).toEqual({ inputTokens: 100, outputTokens: 50 });
    expect(store.getState().messages.currentText).toBe('');
    expect(store.getState().messages.turns).toHaveLength(1);
    expect(store.getState().messages.turns[0].content).toBe('final text');
  });

  test('Runtime-owned busy projection survives terminal facts until cleanup settles', () => {
    const store = new AgentStore();
    store.reset('settling');
    store.syncRuntimeSession({ sessionId: 'settling', isRunning: true });
    store.dispatch({ type: 'text', content: 'model response' });
    expect(store.getState().status).toBe('running');
    store.dispatch({ type: 'done' });
    expect(store.getState().messages.turns.at(-1)?.content).toBe('model response');
    expect(store.getState().status).toBe('running');
    store.dispatch({ type: 'error', error: new Error('cancelled'), code: 'user_abort' });
    expect(store.getState().status).toBe('running');
    store.syncRuntimeSession({ sessionId: 'settling', isRunning: false });
    expect(store.getState().status).toBe('idle');
  });

  test('dispatch done preserves completed thinking on the assistant turn', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'turn_start', iteration: 1 }, 1_000);
    store.dispatch({ type: 'thinking_delta', delta: 'Inspect the repository first.' }, 1_100);
    store.dispatch({ type: 'text_delta', delta: 'I found the issue.' }, 1_200);
    store.dispatch({ type: 'done' }, 2_500);

    expect(store.getState().messages).toMatchObject({
      currentText: '',
      currentThinking: '',
      turns: [
        {
          role: 'assistant',
          content: 'I found the issue.',
          thinking: 'Inspect the repository first.',
          duration: 1.5,
        },
      ],
    });
  });

  test('event replay restores completed thinking', () => {
    const store = new AgentStore();
    store.dispatchMany([
      { event: { type: 'turn_start', iteration: 1 }, timestamp: 1_000 },
      { event: { type: 'thinking', content: 'Durable provider reasoning' }, timestamp: 1_100 },
      { event: { type: 'text', content: 'Durable answer' }, timestamp: 1_200 },
      { event: { type: 'done' }, timestamp: 2_000 },
    ]);

    expect(store.getState().messages.turns[0]).toMatchObject({
      role: 'assistant',
      content: 'Durable answer',
      thinking: 'Durable provider reasoning',
    });
  });

  test('assistant turn boundaries preserve thinking even when there is no answer text', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'turn_start', iteration: 1 }, 1_000);
    store.dispatch({ type: 'thinking', content: 'Reason before using a tool' }, 1_100);
    store.dispatch({
      type: 'tool_use',
      toolCall: { type: 'tool-call', toolCallId: 'tc_reason', toolName: 'read', input: '{}' },
    }, 1_200);

    expect(store.getState().messages.turns[0]).toMatchObject({
      role: 'assistant',
      content: '',
      thinking: 'Reason before using a tool',
    });
  });

  test('error preserves partial answer and thinking on the assistant turn', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'turn_start', iteration: 1 }, 1_000);
    store.dispatch({ type: 'thinking', content: 'Partial reasoning' }, 1_100);
    store.dispatch({ type: 'text', content: 'Partial answer' }, 1_200);
    store.dispatch({ type: 'error', error: new Error('provider failed'), code: 'provider_error' }, 2_000);

    expect(store.getState().messages.turns[0]).toMatchObject({
      role: 'assistant',
      content: 'Partial answer',
      thinking: 'Partial reasoning',
    });
  });

  test('dispatch can restore elapsed time from event timestamps', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'turn_start', iteration: 1 }, 1_000);
    store.dispatch({ type: 'text_delta', delta: 'timed response' }, 1_500);
    store.dispatch({ type: 'done', usage: { inputTokens: 1, outputTokens: 1 } }, 3_500);

    const state = store.getState();
    expect(state.totalElapsed).toBe(2.5);
    expect(state.elapsed).toBe(0);
    expect(state.messages.turns[0]).toMatchObject({
      role: 'assistant',
      content: 'timed response',
      duration: 2.5,
    });
  });

  test('dispatch done accumulates token usage across multiple runs', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'done', usage: { inputTokens: 50, outputTokens: 25 } });
    store.dispatch({ type: 'turn_start', iteration: 1 });
    store.dispatch({ type: 'done', usage: { inputTokens: 100, outputTokens: 75 } });
    expect(store.getState().tokenUsage).toEqual({ inputTokens: 150, outputTokens: 100 });
  });

  test('an unmetered run replaces stale context without changing session usage', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'done', usage: {
      inputTokens: 50, outputTokens: 5, context: { usedTokens: 50, usedSource: 'provider', breakdown: [] },
    } });
    const context = { usedTokens: 300, usedSource: 'runtime_estimate' as const, breakdown: [] };
    store.dispatch({ type: 'done', context });
    expect(store.getState().tokenUsage).toEqual({ inputTokens: 50, outputTokens: 5 });
    expect(store.getState().contextUsage).toEqual(context);
  });

  test('dispatch done stores cache usage and latest context facts', () => {
    const store = new AgentStore();
    store.dispatch({
      type: 'done',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheCreationTokens: 10,
        context: {
          usedTokens: 100,
          windowTokens: 1000,
          windowSource: 'model_metadata',
          percentUsed: 10,
          cacheHitRate: 30,
          model: 'test-model',
          breakdown: [
            { key: 'messages', label: 'Messages', tokens: 40, source: 'runtime_estimate' },
            { key: 'tools', label: 'Tools', tokens: 30, source: 'runtime_estimate' },
            { key: 'skills', label: 'Skills', tokens: 20, source: 'runtime_estimate' },
            { key: 'system_prompt', label: 'System Prompt', tokens: 10, source: 'runtime_estimate' },
            { key: 'other', label: 'Other', tokens: 0, source: 'provider' },
          ],
        },
      },
    });

    expect(store.getState().tokenUsage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheCreationTokens: 10,
    });
    expect(store.getState().contextUsage).toMatchObject({
      usedTokens: 100,
      windowTokens: 1000,
      cacheHitRate: 30,
      model: 'test-model',
    });
  });

  test('syncRuntimeSession uses runtime cumulative usage as the session total', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'done', usage: { inputTokens: 100, outputTokens: 20 } });

    store.syncRuntimeSession({
      sessionId: store.getState().sessionId,
      isRunning: false,
      tokenUsage: {
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadTokens: 5000,
        context: {
          usedTokens: 6200,
          requestInputTokens: 1200,
          requestCacheReadTokens: 5000,
          windowTokens: 128000,
          percentUsed: 4.84375,
          cacheHitRate: 80.64516129032258,
          breakdown: [],
        },
      },
    });

    expect(store.getState().tokenUsage).toEqual({
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 5000,
    });
    expect(store.getState().contextUsage).toMatchObject({
      usedTokens: 6200,
      cacheHitRate: 80.64516129032258,
    });
  });

  test('dispatch error sets error status and message', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'text_delta', delta: 'partial' });
    store.dispatch({ type: 'error', error: new Error('API rate limited'), code: 'rate_limited' });
    expect(store.getState().status).toBe('error');
    expect(store.getState().error).toBe('API rate limited');
    expect(store.getState().messages.turns).toHaveLength(1);
    expect(store.getState().messages.currentText).toBe('');
  });

  test('dispatch agent_started adds session', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'agent_started', toolCallId: 'tc_1', description: 'Research task', isBackground: false });
    const session = store.getState().agentSessions.get('tc_1');
    expect(session).toBeDefined();
    expect(session!.description).toBe('Research task');
    expect(session!.status).toBe('running');
    expect(session!.isBackground).toBe(false);
    expect(store.getState().activity[0]).toMatchObject({
      kind: 'agent',
      id: 'tc_1',
      session: { description: 'Research task', status: 'running' },
    });
  });

  test('dispatch agent_progress updates progress', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'agent_started', toolCallId: 'tc_1', description: 'Sub-agent work', isBackground: false });
    store.dispatch({ type: 'agent_progress', toolCallId: 'tc_1', text: 'Step 1 done' });
    expect(store.getState().agentSessions.get('tc_1')!.progress).toBe('Step 1 done');
  });

  test('dispatch agent_completed marks session complete', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'agent_started', toolCallId: 'tc_1', description: 'Sub-agent work', isBackground: false });
    store.dispatch({ type: 'agent_completed', toolCallId: 'tc_1', output: 'Done', iterations: 3, toolCallCount: 5 });
    const session = store.getState().agentSessions.get('tc_1');
    expect(session!.status).toBe('completed');
    expect(session!.iterations).toBe(3);
    expect(session!.toolCallCount).toBe(5);
  });

  test('dispatch agent_completed with error', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'agent_started', toolCallId: 'tc_1', description: 'Sub-agent work', isBackground: true });
    store.dispatch({ type: 'agent_completed', toolCallId: 'tc_1', output: '', iterations: 1, toolCallCount: 0, isError: true });
    expect(store.getState().agentSessions.get('tc_1')!.status).toBe('error');
  });

  test('dispatch unknown event types do not crash', () => {
    const store = new AgentStore();
    const stateBefore = store.getState();
    // These are handled as no-ops
    store.dispatch({ type: 'steered', message: 'test' });
    store.dispatch({ type: 'follow_up', message: 'test' });
    store.dispatch({ type: 'context_overflow', messages: [] });
    store.dispatch({ type: 'turn_end', iteration: 1, toolCallCount: 0 });
    expect(store.getState()).toEqual(stateBefore);
  });

  test('dispatch user_request preserves selectable responses for pending approvals', () => {
    const store = new AgentStore();
    store.dispatch({
      type: 'user_request',
      request: {
        requestId: 'tc_approval',
        kind: 'tool_approval',
        prompt: 'Approve write tool?',
        allowedResponses: ['yes', 'no'],
        context: { toolName: 'write', sideEffects: 'write' },
      },
    });
    store.dispatch({ type: 'user_question', toolCallId: 'tc_approval', question: 'Approve write tool?' });

    expect(store.getState().status).toBe('awaiting_user');
    expect(store.getState().pendingQuestion).toMatchObject({
      toolCallId: 'tc_approval',
      kind: 'tool_approval',
      allowedResponses: ['yes', 'no'],
      context: { toolName: 'write', sideEffects: 'write' },
    });
  });

  test('turn_start clears tool calls and streaming state', () => {
    const store = new AgentStore();
    store.dispatch({ type: 'turn_start', iteration: 1 });
    store.dispatch({ type: 'text_delta', delta: 'text' });
    store.dispatch({ type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'tc_1', toolName: 'bash', input: '{}' } });
    expect(store.getState().toolCalls.size).toBe(1);

    store.dispatch({ type: 'turn_start', iteration: 2 });
    expect(store.getState().toolCalls.size).toBe(0);
    expect(store.getState().messages.currentText).toBe('');
    expect(store.getState().messages.currentThinking).toBe('');
    expect(store.getState().activity).toHaveLength(1);
  });

  test('full conversation flow', () => {
    const store = new AgentStore();
    store.addUserMessage('Hello');
    store.dispatch({ type: 'turn_start', iteration: 1 });
    store.dispatch({ type: 'text_delta', delta: 'Hi! ' });
    store.dispatch({ type: 'text_delta', delta: 'How can I help?' });
    store.dispatch({ type: 'text', content: 'Hi! How can I help?' });
    store.dispatch({ type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'tc_1', toolName: 'bash', input: '{"command":"ls"}' } });
    store.dispatch({ type: 'tool_result', toolCallId: 'tc_1', result: 'file1.ts\nfile2.ts' });
    store.dispatch({ type: 'done', usage: { inputTokens: 50, outputTokens: 25 } });

    const state = store.getState();
    expect(state.status).toBe('idle');
    expect(state.tokenUsage).toEqual({ inputTokens: 50, outputTokens: 25 });
    // User message + assistant text (snapshotted on tool_use)
    expect(state.messages.turns.length).toBeGreaterThanOrEqual(2);
    expect(state.activity).toHaveLength(1);
    expect(state.activity[0]).toMatchObject({ kind: 'tool', id: 'tc_1', iteration: 1 });
  });
});

describe('AgentStore select()', () => {
  test('select returns current value', () => {
    const store = new AgentStore();
    const statusSub = store.select((s) => s.status);
    expect(statusSub.get()).toBe('idle');
  });

  test('select notifies on change', () => {
    const store = new AgentStore();
    const statusSub = store.select((s) => s.status);
    const changes: string[] = [];
    statusSub.subscribe(() => changes.push(statusSub.get()));

    store.dispatch({ type: 'turn_start', iteration: 1 });
    expect(changes).toEqual(['running']);
  });

  test('select does not notify when value unchanged', () => {
    const store = new AgentStore();
    const sessionSub = store.select((s) => s.sessionId);
    const changes: string[] = [];
    sessionSub.subscribe(() => changes.push(sessionSub.get()));

    // Dispatch event that doesn't change sessionId
    store.dispatch({ type: 'turn_start', iteration: 1 });
    expect(changes).toHaveLength(0);
  });

  test('multiple subscribers notified correctly', () => {
    const store = new AgentStore();
    const statusSub = store.select((s) => s.status);
    const log1: string[] = [];
    const log2: string[] = [];
    statusSub.subscribe(() => log1.push(statusSub.get()));
    statusSub.subscribe(() => log2.push(statusSub.get()));

    store.dispatch({ type: 'turn_start', iteration: 1 });
    expect(log1).toEqual(['running']);
    expect(log2).toEqual(['running']);
  });

  test('unsubscribe stops notifications', () => {
    const store = new AgentStore();
    const statusSub = store.select((s) => s.status);
    const changes: string[] = [];
    const unsub = statusSub.subscribe(() => changes.push(statusSub.get()));

    store.dispatch({ type: 'turn_start', iteration: 1 });
    unsub();
    store.dispatch({ type: 'done' });

    expect(changes).toEqual(['running']); // No 'idle' after unsub
  });

  test('reusing same selector function returns same subscription', () => {
    const store = new AgentStore();
    const selector = (s: AgentState) => s.status;
    const sub1 = store.select(selector);
    const sub2 = store.select(selector);
    // Same selector function should reuse the same subscription entry
    const changes: string[] = [];
    sub1.subscribe(() => changes.push('sub1'));
    sub2.subscribe(() => changes.push('sub2'));

    store.dispatch({ type: 'turn_start', iteration: 1 });
    expect(changes).toEqual(['sub1', 'sub2']);
  });
});

describe('AgentStore addUserMessage', () => {
  test('adds user turn to messages', () => {
    const store = new AgentStore();
    store.addUserMessage('Hello');
    expect(store.getState().messages.turns).toHaveLength(1);
    expect(store.getState().messages.turns[0]).toEqual({
      role: 'user',
      content: 'Hello',
      timestamp: expect.any(Number),
    });
  });
});

describe('AgentStore reset', () => {
  test('reset clears all state', () => {
    const store = new AgentStore();
    store.addUserMessage('Hello');
    store.dispatch({ type: 'turn_start', iteration: 1 });
    store.dispatch({ type: 'text_delta', delta: 'text' });
    store.dispatch({ type: 'done', usage: { inputTokens: 10, outputTokens: 5 } });

    store.reset();

    const state = store.getState();
    expect(state.status).toBe('idle');
    expect(state.messages.turns).toEqual([]);
    expect(state.messages.currentText).toBe('');
    expect(state.iteration).toBe(0);
    expect(state.tokenUsage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(state.toolCalls.size).toBe(0);
    expect(state.agentSessions.size).toBe(0);
    expect(state.error).toBeUndefined();
  });

  test('reset with sessionId sets the provided ID', () => {
    const store = new AgentStore();
    store.reset('my_custom_id');
    expect(store.getState().sessionId).toBe('my_custom_id');
  });
});

describe('AgentStore setSessionId', () => {
  test('updates session ID', () => {
    const store = new AgentStore();
    store.setSessionId('restored_id');
    expect(store.getState().sessionId).toBe('restored_id');
  });
});

describe('AgentStore syncRuntimeStatus', () => {
  test('flushes stale running replay when the runtime session is stopped', () => {
    const store = new AgentStore();
    store.reset('sess_replayed');
    store.dispatch({ type: 'turn_start', iteration: 1 }, 1_000);
    store.dispatch({ type: 'text_delta', delta: 'restored partial answer' }, 1_500);

    store.syncRuntimeStatus({ sessionId: 'sess_replayed', isRunning: false });

    const state = store.getState();
    expect(state.status).toBe('idle');
    expect(state.messages.currentText).toBe('');
    expect(state.messages.turns.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'restored partial answer',
    });
  });

  test('clears stale pending questions when the runtime session is stopped', () => {
    const store = new AgentStore();
    store.reset('sess_replayed');
    store.dispatch({
      type: 'user_request',
      request: {
        requestId: 'approval_1',
        kind: 'tool_approval',
        prompt: 'Approve write?',
        allowedResponses: ['yes', 'no'],
      },
    });

    store.syncRuntimeStatus({ sessionId: 'sess_replayed', isRunning: false });

    expect(store.getState()).toMatchObject({ status: 'idle', pendingQuestion: null });
  });
});

describe('AgentStore dispose', () => {
  test('dispose clears subscriptions and stops notifications', () => {
    const store = new AgentStore();
    const statusSub = store.select((s) => s.status);
    const changes: string[] = [];
    statusSub.subscribe(() => changes.push(statusSub.get()));

    store.dispose();
    store.dispatch({ type: 'turn_start', iteration: 1 });

    // After dispose, no notifications should fire
    expect(changes).toHaveLength(0);
  });
});
