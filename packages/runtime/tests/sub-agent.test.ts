import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { LanguageClient } from '@synax-ai/core';
import type { AgentEvent, AgentRuntimeExtensions, Tool } from '@cortx-ai/sdk';
import type { LanguageStreamPart } from '@synax-ai/sdk';
import { createEmptyAgentRuntimeExtensions, noopLogger } from '@cortx-ai/sdk';
import { AgentLoopController, createInteractionPort } from '@cortx-ai/core';
import {
  CortxRuntime,
  FileDurableRunStore,
  SubAgentSessionStore,
  createDefaultSafetyExtensions,
  createSubAgentTool,
} from '../src/index';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'cortx-runtime-sub-agent-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function textResponse(text: string): LanguageStreamPart[] {
  return [
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } },
  ];
}

function thinkingTextResponse(thinking: string, text: string): LanguageStreamPart[] {
  return [
    { type: 'reasoning-delta', id: 'r1', delta: thinking },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } },
  ];
}

function toolCallResponse(toolCallId: string, toolName: string, input: string): LanguageStreamPart[] {
  return [
    { type: 'tool-input-start', id: toolCallId, toolName },
    { type: 'tool-input-delta', id: toolCallId, delta: input },
    { type: 'tool-input-end', id: toolCallId },
    { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } },
  ];
}

function mockLanguage(responses: LanguageStreamPart[][]): LanguageClient {
  let index = 0;
  return {
    stream: async function* () {
      const parts = responses[index++] ?? responses.at(-1) ?? [];
      for (const part of parts) yield part;
    },
  } as unknown as LanguageClient;
}

function captureToolsLanguage(captured: { tools?: unknown[] }): LanguageClient {
  return {
    stream: async function* (request: { tools?: unknown[] }) {
      captured.tools = request.tools;
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      };
    },
  } as unknown as LanguageClient;
}

function abortAwareLanguage(): LanguageClient {
  return {
    stream: async function* (request: { abortSignal?: AbortSignal }) {
      await new Promise((_resolve, reject) => {
        request.abortSignal?.addEventListener('abort', () => reject(new Error('child aborted')), { once: true });
      });
    },
  } as unknown as LanguageClient;
}

function logger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    scope() {
      return this;
    },
  };
}

function toolContext(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'parent-session',
    toolCallId: 'agent-call',
    workingDirectory: tmpDir,
    logger: noopLogger,
    reportProgress: () => {},
    ...overrides,
  };
}

describe('runtime sub-agent capability', () => {
  for (const isBackground of [false, true]) for (const mode of ['answered', 'child-abort', 'parent-abort', 'deadline', 'unavailable'] as const) {
    test(`typed ${isBackground ? 'background' : 'foreground'} child borrows one parent interaction owner: ${mode}`, async () => {
      const parent = new AgentLoopController(), store = new SubAgentSessionStore();
      const parentEvents: AgentEvent[] = [], childEvents: AgentEvent[] = [];
      const outcomes: import('@cortx-ai/sdk').InteractionResult[] = [];
      let legacyCalls = 0;
      const ui = createInteractionPort({ controller: parent, sessionId: 'parent-session', runId: 7, toolCallId: 'agent-call', hasUI: mode !== 'unavailable',
        deadline: mode === 'deadline' ? Date.now() + 200 : undefined, publish: event => { parentEvents.push(event); } });
      const tool = createSubAgentTool({ language: mockLanguage([toolCallResponse('child-ask', 'confirm', '{}'), textResponse('done')]), model: 'fixture', agentSessions: store,
        getExtensions: () => createEmptyAgentRuntimeExtensions(), onAgentEvent: event => { childEvents.push(event); },
        getTools: () => [{ name: 'confirm', inputSchema: {}, async execute(_input, ctx) {
          const outcome = await ctx.ui!.interact({ kind: 'confirm', prompt: 'Child confirm' }, { timeoutMs: 60_000 });
          outcomes.push(outcome); return { success: true, output: outcome.status };
        } }],
      });
      const execution = tool.execute({ prompt: 'child', run_in_background: isBackground }, toolContext({ ui, runId: 7, askUser: async () => { legacyCalls++; return 'yes'; } }));
      try {
        if (mode === 'unavailable') {
          await execution; await waitFor(() => outcomes.length === 1);
          expect(outcomes).toEqual([{ status: 'unavailable' }]);
          expect(parentEvents).toEqual([]);
        } else {
          await waitFor(() => parent.getPendingInteractions().length === 1);
          const pending = parent.getPendingInteractions()[0]!;
          expect(pending.context).toMatchObject({ sessionId: 'parent-session', runId: 7, toolCallId: 'agent-call' });
          if (isBackground) expect((await execution).success).toBe(true);
          expect(parent.answerUser(pending.requestId, 'yes')).toBe(false);
          if (mode === 'answered') expect(parent.answerInteraction(pending.requestId, { status: 'answered', value: false })).toBe(true);
          else if (mode === 'child-abort') await store.abort('agent-call', 'stop child');
          else if (mode === 'parent-abort') parent.abort('parent owner closed');
          await execution; await waitFor(() => outcomes.length === 1);
          expect(outcomes).toEqual([mode === 'answered' ? { status: 'answered', value: false } : { status: mode === 'deadline' ? 'timeout' : 'aborted' }]);
          expect(parentEvents.filter(event => event.type === 'user_request')).toHaveLength(1);
          expect(parentEvents.filter(event => event.type === 'interaction_result')).toHaveLength(1);
          expect(parent.answerInteraction(pending.requestId, { status: 'answered', value: true })).toBe(false);
        }
        expect(legacyCalls).toBe(0);
        expect(childEvents.some(event => event.type === 'user_request' || event.type === 'user_question')).toBe(false);
        expect(parent.getPendingInteractions()).toEqual([]);
        await waitFor(() => store.get('agent-call')?.status !== 'running');
      } finally { parent.abort('test cleanup'); await store.abortRunning('test cleanup'); await execution; }
    });
  }

  test('foreground lifecycle notification inherits parent cancellation and the original deadline', async () => {
    const parent = new AbortController(), host = new AbortController();
    const deadline = Date.now() + 500;
    const facts: { aborted: boolean; deadline?: number }[] = [];
    const tool = createSubAgentTool({ language: mockLanguage([textResponse('done')]), model: 'test',
      getTools: () => [], getExtensions: () => createEmptyAgentRuntimeExtensions(),
      createChildHost: async () => ({ extensions: createEmptyAgentRuntimeExtensions(), signal: host.signal, close: async () => undefined }),
      agentSessions: new SubAgentSessionStore(), onAgentEvent: event => { if (event.type === 'agent_completed') parent.abort('parent stopped'); },
      onLifecycle: async (_event, signal, deadline) => { facts.push({ aborted: signal!.aborted, deadline }); },
    });
    await tool.execute({ prompt: 'child' }, { ...toolContext({ signal: parent.signal }), deadline });
    expect(facts).toEqual([{ aborted: false, deadline }, { aborted: true, deadline }]);
  });
  for (const isBackground of [false, true]) {
    test(`a headless port cannot be upgraded by a legacy callback for ${isBackground ? 'background' : 'foreground'} child approval`, async () => {
      let approvals = 0, writes = 0;
      const store = new SubAgentSessionStore();
      const tool = createSubAgentTool({ language: mockLanguage([toolCallResponse('child-write', 'write', '{}'), textResponse('done')]), model: 'fixture', agentSessions: store,
        getExtensions: () => createDefaultSafetyExtensions(), onAgentEvent() {},
        getTools: () => [{ name: 'write', sideEffects: 'write', inputSchema: {}, async execute() { writes++; return { success: true }; } }],
      });
      await tool.execute({ prompt: 'write', run_in_background: isBackground }, toolContext({
        ui: createInteractionPort({ sessionId: 'headless', hasUI: false, publish() {} }),
        askUser: async () => { approvals++; return 'yes'; },
      }));
      await waitFor(() => store.get('agent-call')?.status !== 'running');
      expect(approvals).toBe(0); expect(writes).toBe(0);
    });
    for (const cancelAll of [false, true]) {
      test(`child-only ${cancelAll ? 'abortRunning' : 'abort'} releases pending ${isBackground ? 'background' : 'foreground'} approval`, async () => {
        const store = new SubAgentSessionStore();
        const parent = new AbortController(), host = new AbortController();
        const extensions = createDefaultSafetyExtensions();
        const events: AgentEvent[] = [];
        let asked = false, closed = 0, executed = 0;
        let answerApproval!: (answer: string) => void;
        const tool = createSubAgentTool({
          language: mockLanguage([toolCallResponse('child-write', 'writeFile', '{}')]), model: 'test',
          agentSessions: store, getExtensions: () => extensions,
          getTools: () => [{ name: 'writeFile', sideEffects: 'write', inputSchema: {}, execute: async () => {
            executed++; return { success: true };
          } }],
          createChildHost: async () => ({ extensions, signal: host.signal, close: async () => { closed++; } }),
          onAgentEvent: event => { events.push(event); },
        });
        const execution = tool.execute({ prompt: 'child', run_in_background: isBackground }, toolContext({
          signal: parent.signal, askUser: () => {
            asked = true;
            return new Promise<string>(resolve => { answerApproval = resolve; });
          },
        }));
        try {
          await waitFor(() => asked);
          if (cancelAll) await store.abortRunning('cancel child only', 150);
          else await store.abort('agent-call', 'cancel child only', 150);
          await execution;
          await waitFor(() => closed === 1);
          expect(parent.signal.aborted).toBe(false);
          expect(host.signal.aborted).toBe(false);
          expect(executed).toBe(0);
          expect(store.get('agent-call')?.status).toBe('cancelled');
          expect(events.filter(event => event.type === 'agent_completed')).toHaveLength(1);
          expect(closed).toBe(1);
          answerApproval('yes');
          await Bun.sleep(0);
          expect(executed).toBe(0);
          expect(store.get('agent-call')?.status).toBe('cancelled');
          expect(events.filter(event => event.type === 'agent_started' || event.type === 'agent_completed')
            .map(event => event.type)).toEqual(['agent_started', 'agent_completed']);
          expect(closed).toBe(1);
        } finally {
          parent.abort(new Error('test cleanup'));
          await execution;
        }
      });
    }
    for (const outcome of ['success', 'error', 'cancelled'] as const) {
      test(`child lifecycle observer receives one causal ${isBackground ? 'background' : 'foreground'} ${outcome} pair`, async () => {
        const store = new SubAgentSessionStore();
        const observed: AgentEvent[] = [], published: AgentEvent[] = [];
        const extensions = createEmptyAgentRuntimeExtensions();
        extensions.eventObservers.push({ onAgentEvent: event => { observed.push(event); } });
        let closed = 0, requested = false;
        const language = outcome === 'success' ? mockLanguage([textResponse('done')]) : {
          async *stream() {
            requested = true;
            if (outcome === 'error') throw new Error('provider failed');
            await new Promise(() => {});
          },
        } as unknown as LanguageClient;
        const tool = createSubAgentTool({
          language, model: 'test', agentSessions: store, getTools: () => [], getExtensions: () => extensions,
          createChildHost: async () => ({ extensions, signal: new AbortController().signal, close: async () => { closed++; } }),
          onAgentEvent: event => { published.push(event); },
        });
        const execution = tool.execute({ prompt: 'child', run_in_background: isBackground }, toolContext({ runId: 7 }));
        if (outcome === 'cancelled') {
          await waitFor(() => requested);
          await store.abort('agent-call', 'cancel child', 500);
        }
        await execution;
        await waitFor(() => closed === 1, 2_000);
        const lifecycle = (events: AgentEvent[]) => events.filter(event => event.type === 'agent_started' || event.type === 'agent_completed');
        expect(lifecycle(observed)).toHaveLength(2);
        expect(lifecycle(observed)).toEqual(lifecycle(published));
        expect(lifecycle(observed).map(event => event.type)).toEqual(['agent_started', 'agent_completed']);
        for (const event of lifecycle(observed)) {
          expect(event).toMatchObject({ sessionId: 'parent-session', runId: 7, toolCallId: 'agent-call' });
          expect(Object.isFrozen(event)).toBe(true);
        }
        expect(store.get('agent-call')?.status).toBe(outcome === 'success' ? 'completed' : outcome);
      });
    }
  }

  test('sub-agent decisions stop on parent or host cancellation and close the acquired host once', async () => {
    for (const cancelHost of [false, true]) {
      const parent = new AbortController(), host = new AbortController();
      let closed = 0;
      const extensions = createEmptyAgentRuntimeExtensions();
      extensions.lifecycle.push({ beforeSubAgent() {
        (cancelHost ? host : parent).abort(new Error('revoked'));
        return new Promise(() => {});
      } });
      const tool = createSubAgentTool({ language: mockLanguage([textResponse('never')]), model: 'test', getTools: () => [], getExtensions: () => extensions,
        createChildHost: async () => ({ extensions, signal: host.signal, close: async () => { closed++; } }),
        agentSessions: new SubAgentSessionStore(), onAgentEvent: () => {},
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await expect(Promise.race([
          tool.execute({ prompt: 'child' }, toolContext({ signal: parent.signal })),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('hung policy')), 100); }),
        ])).rejects.toThrow('revoked');
        expect(closed).toBe(1);
      } finally { if (timer) clearTimeout(timer); }
    }
  });

  test('late child-host acquisition after cancellation releases ownership without starting the child', async () => {
    const parent = new AbortController();
    const extensions = createEmptyAgentRuntimeExtensions();
    let settle!: (value: { extensions: AgentRuntimeExtensions; signal: AbortSignal; close(): Promise<void> }) => void;
    let closed = 0, started = 0;
    const tool = createSubAgentTool({ language: mockLanguage([textResponse('never')]), model: 'test', getTools: () => [], getExtensions: () => extensions,
      createChildHost: () => new Promise(resolve => { settle = resolve; }),
      agentSessions: new SubAgentSessionStore(), onAgentEvent: () => { started++; },
    });
    const execution = tool.execute({ prompt: 'child' }, toolContext({ signal: parent.signal }));
    parent.abort(new Error('cancelled acquisition'));
    await expect(execution).rejects.toThrow('cancelled acquisition');
    settle({ extensions, signal: new AbortController().signal, close: async () => { closed++; } });
    await Bun.sleep(0);
    expect(closed).toBe(1); expect(started).toBe(0);
  });

  test('runtime mounts agent tool only when sub-agent capability is enabled', async () => {
    const enabledCapture: { tools?: unknown[] } = {};
    const enabled = new CortxRuntime({
      language: captureToolsLanguage(enabledCapture),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: true, approval: false },
    });
    const enabledSession = await enabled.createSession();
    const enabledEvents: AgentEvent[] = [];
    enabled.subscribe(enabledSession.id, (event) => enabledEvents.push(event));
    await enabled.prompt(enabledSession.id, 'hello');

    const disabledCapture: { tools?: unknown[] } = {};
    const disabled = new CortxRuntime({
      language: captureToolsLanguage(disabledCapture),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const disabledSession = await disabled.createSession();
    const disabledEvents: AgentEvent[] = [];
    disabled.subscribe(disabledSession.id, (event) => disabledEvents.push(event));
    await disabled.prompt(disabledSession.id, 'hello');

    await waitForEvent(enabledEvents, 'done');
    await waitForEvent(disabledEvents, 'done');
    expect(((enabledCapture.tools ?? []) as Array<{ name: string }>).some((tool) => tool.name === 'agent')).toBe(true);
    expect(((disabledCapture.tools ?? []) as Array<{ name: string }>).some((tool) => tool.name === 'agent')).toBe(false);
    await enabled.close();
    await disabled.close();
  });

  test('foreground agent tool returns child output and lifecycle events', async () => {
    const events: AgentEvent[] = [];
    const store = new SubAgentSessionStore();
    const extensions = createEmptyAgentRuntimeExtensions();
    const tool = createSubAgentTool({
      language: mockLanguage([textResponse('child output')]),
      model: 'test',
      agentSessions: store,
      getTools: () => [],
      getExtensions: () => extensions,
      onAgentEvent: (event) => events.push(event),
    });

    const result = await tool.execute({ prompt: 'do child work', description: 'child task' }, toolContext() as never);

    expect(result).toMatchObject({ success: true });
    expect(String(result.output)).toContain('child output');
    expect(store.get('agent-call')).toMatchObject({ status: 'completed', isBackground: false, output: 'child output' });
    expect(events.find((event) => event.type === 'agent_started')).toMatchObject({ toolCallId: 'agent-call' });
    expect(events.find((event) => event.type === 'agent_completed')).toMatchObject({ output: 'child output' });
  });

  test('foreground agent bridges child tool approval through the parent tool question', async () => {
    let executed = false;
    const events: AgentEvent[] = [];
    const store = new SubAgentSessionStore();
    const tool = createSubAgentTool({
      language: mockLanguage([
        toolCallResponse('child-write', 'writeFile', '{"path":"child.txt"}'),
        textResponse('child output'),
      ]),
      model: 'test',
      agentSessions: store,
      getTools: () => [
        {
          name: 'writeFile',
          sideEffects: 'write',
          inputSchema: {},
          execute: async () => {
            executed = true;
            return { success: true, output: 'written by child' };
          },
        } satisfies Tool,
      ],
      getExtensions: () => createDefaultSafetyExtensions(),
      onAgentEvent: (event) => events.push(event),
    });

    const result = await tool.execute(
      { prompt: 'write from child', description: 'child approval' },
      toolContext({ askUser: async () => 'yes' }) as never,
    );

    expect(result).toMatchObject({ success: true });
    expect(executed).toBe(true);
    expect(String(result.output)).toContain('child output');
    expect(events.find((event) => event.type === 'user_request')).toMatchObject({
      type: 'user_request',
      request: {
        requestId: 'agent-call',
        kind: 'tool_approval',
        context: { toolName: 'writeFile', childToolCallId: 'child-write', parentToolCallId: 'agent-call' },
      },
    });
    expect(events.find((event) => event.type === 'agent_completed')).toMatchObject({
      type: 'agent_completed',
      toolCallId: 'agent-call',
    });
    expect((events.find((event) => event.type === 'agent_completed') as { isError?: boolean }).isError).not.toBe(true);
  });

  test('foreground agent bridges direct child tool askUser calls', async () => {
    const events: AgentEvent[] = [];
    const store = new SubAgentSessionStore();
    const tool = createSubAgentTool({
      language: mockLanguage([
        toolCallResponse('child-question', 'confirm', '{"message":"continue?"}'),
        textResponse('confirmed'),
      ]),
      model: 'test',
      agentSessions: store,
      getTools: () => [
        {
          name: 'confirm',
          sideEffects: 'read',
          inputSchema: {},
          execute: async (_input, ctx) => {
            const answer = await ctx.askUser?.('continue?');
            return { success: answer === 'yes', output: `answer=${answer}` };
          },
        } satisfies Tool,
      ],
      getExtensions: () => createEmptyAgentRuntimeExtensions(),
      onAgentEvent: (event) => events.push(event),
    });

    const result = await tool.execute(
      { prompt: 'ask from child', description: 'child question' },
      toolContext({ askUser: async () => 'yes' }) as never,
    );

    expect(result).toMatchObject({ success: true });
    expect(String(result.output)).toContain('confirmed');
    expect(events.find((event) => event.type === 'user_request')).toMatchObject({
      type: 'user_request',
      request: {
        requestId: 'agent-call',
        kind: 'question',
        context: { childToolCallId: 'child-question', parentToolCallId: 'agent-call' },
      },
    });
    const completed = events.find((event) => event.type === 'agent_completed');
    expect(completed).toMatchObject({ type: 'agent_completed' });
    expect((completed as { isError?: boolean } | undefined)?.isError).not.toBe(true);
  });

  test('foreground agent forwards child text thinking and tool results as parent progress', async () => {
    const events: AgentEvent[] = [];
    const store = new SubAgentSessionStore();
    const tool = createSubAgentTool({
      language: mockLanguage([
        toolCallResponse('child-read', 'readFile', '{"path":"child.txt"}'),
        thinkingTextResponse('checking result', 'child final answer'),
      ]),
      model: 'test',
      agentSessions: store,
      getTools: () => [
        {
          name: 'readFile',
          sideEffects: 'read',
          inputSchema: {},
          execute: async () => ({ success: true, output: 'child tool output' }),
        } satisfies Tool,
      ],
      getExtensions: () => createEmptyAgentRuntimeExtensions(),
      onAgentEvent: (event) => events.push(event),
    });

    const result = await tool.execute(
      { prompt: 'inspect child state', description: 'child progress' },
      toolContext() as never,
    );

    expect(result).toMatchObject({ success: true });
    const progress = events
      .filter((event): event is Extract<AgentEvent, { type: 'agent_progress' }> => event.type === 'agent_progress')
      .map((event) => event.text);
    expect(progress.some((text) => text.includes('readFile'))).toBe(true);
    expect(progress.some((text) => text.includes('child tool output'))).toBe(true);
    expect(progress.some((text) => text.includes('checking result'))).toBe(true);
    expect(progress.some((text) => text.includes('child final answer'))).toBe(true);
  });

  test('runtime envelopes child lifecycle events with parent attribution', async () => {
    const durableStore = new FileDurableRunStore(join(tmpDir, 'durable'));
    const runtime = new CortxRuntime({
      language: mockLanguage([
        toolCallResponse(
          'agent-call',
          'agent',
          '{"prompt":"do child work","description":"child task"}',
        ),
        textResponse('child output'),
        textResponse('parent done'),
      ]),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: true, approval: false },
      durableStore,
    });
    const session = await runtime.createSession({ id: 'parent-session' });
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'delegate');
    await waitForEvent(events, 'done');

    const agentStarted = runtime
      .getEventEnvelopeHistory(session.id)
      .find((event) => event.event.type === 'agent_started');
    expect(agentStarted).toMatchObject({
      sessionId: 'parent-session',
      runId: 1,
      parent: { sessionId: 'parent-session', runId: 1, toolCallId: 'agent-call' },
      event: { type: 'agent_started', sessionId: 'parent-session', runId: 1, toolCallId: 'agent-call' },
    });
    const childFacts = runtime.getEventEnvelopeHistory(session.id).filter(envelope =>
      envelope.event.type === 'agent_started' || envelope.event.type === 'agent_completed');
    expect(childFacts.map(envelope => envelope.event.type)).toEqual(['agent_started', 'agent_completed']);
    await waitFor(async () =>
      (await durableStore.listSubAgentSessions('parent-session')).some((snapshot) => snapshot.status === 'completed'),
      3_000,
    );
    expect(await durableStore.listSubAgentSessions('parent-session')).toMatchObject([
      {
        parentSessionId: 'parent-session',
        parentRunId: 1,
        toolCallId: 'agent-call',
        status: 'completed',
        output: 'child output',
      },
    ]);
    await runtime.close();
  });

  test('background agent tool returns immediately and completes the child session', async () => {
    const events: AgentEvent[] = [];
    const store = new SubAgentSessionStore();
    const tool = createSubAgentTool({
      language: mockLanguage([textResponse('background output')]),
      model: 'test',
      agentSessions: store,
      getTools: () => [],
      getExtensions: () => createEmptyAgentRuntimeExtensions(),
      onAgentEvent: (event) => events.push(event),
    });

    const result = await tool.execute(
      { prompt: 'do child work', description: 'background task', run_in_background: true },
      toolContext() as never,
    );

    expect(result.success).toBe(true);
    expect(String(result.output)).toContain('Background agent started');
    await waitFor(() => store.get('agent-call')?.status === 'completed');
    expect(store.get('agent-call')).toMatchObject({ isBackground: true, output: 'background output' });
    expect(events.some((event) => event.type === 'agent_completed')).toBe(true);
  });

  test('background agent can be cancelled after the tool returns', async () => {
    const events: AgentEvent[] = [];
    const store = new SubAgentSessionStore();
    const tool = createSubAgentTool({
      language: abortAwareLanguage(),
      model: 'test',
      agentSessions: store,
      getTools: () => [],
      getExtensions: () => createEmptyAgentRuntimeExtensions(),
      onAgentEvent: (event) => events.push(event),
    });

    const result = await tool.execute(
      { prompt: 'long child work', description: 'background task', run_in_background: true },
      toolContext() as never,
    );
    expect(result.success).toBe(true);

    await store.abortRunning('stop child');

    await waitFor(() => store.get('agent-call')?.status === 'cancelled');
    expect(events.find((event) => event.type === 'agent_completed')).toMatchObject({
      type: 'agent_completed',
      toolCallId: 'agent-call',
      isError: true,
    });
  });

  test('beforeSubAgent policy can deny before creating a child session', async () => {
    const store = new SubAgentSessionStore();
    const extensions: AgentRuntimeExtensions = createEmptyAgentRuntimeExtensions();
    extensions.lifecycle.push({
      beforeSubAgent() {
        return { action: 'deny', reason: 'sub-agents disabled' };
      },
    });
    const tool = createSubAgentTool({
      language: mockLanguage([textResponse('unused')]),
      model: 'test',
      agentSessions: store,
      getTools: () => [],
      getExtensions: () => extensions,
      onAgentEvent: () => {},
    });

    const result = await tool.execute({ prompt: 'do child work' }, toolContext() as never);

    expect(result).toEqual({ success: false, error: 'sub-agents disabled' });
    expect(store.get('agent-call')).toBeUndefined();
  });
});

async function waitForEvent(events: AgentEvent[], type: AgentEvent['type'], timeoutMs = 1_000): Promise<AgentEvent> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const event = events.find((item) => item.type === type);
    if (event) return event;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${type}`);
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}
