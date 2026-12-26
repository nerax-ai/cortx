import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { LanguageClient } from '@synax-ai/core';
import { AGENT_RUN_CHECKPOINT_SCHEMA_VERSION, snapshotAgentData, type AgentEvent, type LanguageMessage } from '@cortx-ai/sdk';
import {
  CortxRuntime,
  FileDurableRunStore,
  MemoryDurableRunStore,
  RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
  RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
  RUNTIME_SUB_AGENT_SESSION_SNAPSHOT_SCHEMA_VERSION,
} from '../src/index';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'cortx-runtime-resume-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function neverFinishingLanguage(): LanguageClient {
  return {
    stream: async function* () {
      await new Promise(() => {});
    },
  } as unknown as LanguageClient;
}

function textLanguage(text: string): LanguageClient {
  return {
    stream: async function* () {
      yield { type: 'text-start', id: 't1' };
      yield { type: 'text-delta', id: 't1', delta: text };
      yield { type: 'text-end', id: 't1' };
      yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
    },
  } as unknown as LanguageClient;
}

function durableProjection(lastAvailableSequence: number) {
  return {
    runtimeIncarnation: 'fixture',
    runPhase: 'idle' as const,
    sessionHealth: 'healthy' as const,
    resumable: false,
    queuedInputs: [],
    pendingSummaryCommits: [],
    eventRetention: {
      oldestAvailableSequence: lastAvailableSequence > 0 ? 1 : null,
      lastAvailableSequence,
    },
  };
}

describe('runtime durable resume', () => {
  for (const stage of ['before', 'intent', 'effect', 'result']) {
    test('SIGKILL across the tool boundary: ' + stage, async () => {
      const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'fixtures/tool-crash.ts'), tmpDir, stage],
        { stdout: 'ignore', stderr: 'pipe' });
      await child.exited;
      expect(child.signalCode, await new Response(child.stderr).text()).toBe('SIGKILL');
      const requests: string[] = [];
      const lock = join(tmpDir, '.runtime-owner.lock');
      expect(JSON.parse(readFileSync(lock, 'utf8')).pid).toBe(child.pid);
      rmSync(lock);
      const runtimeStore = new FileDurableRunStore(tmpDir);
      const runtime = new CortxRuntime({
        language: { stream: async function* (request: { messages: unknown[] }) {
          requests.push(JSON.stringify(request.messages));
          yield* textLanguage('verified').stream({} as never);
        } } as unknown as LanguageClient,
        model: 'offline', defaultWorkingDirectory: tmpDir, allowedWorkspaceRoots: [tmpDir],
        toolMode: 'none', durableStore: runtimeStore,
      });
      try {
        await runtime.restoreDurableSessions({ autoResume: true });
        const session = runtime.getSession('crash');
        const counter = join(tmpDir, 'count');
        if (stage === 'intent' || stage === 'effect' || stage === 'before') {
          expect(session.resumable).toBe(false);
          expect(session.recoveryReview).toEqual([{ id: 'call-1', tool: 'counter',
            status: stage === 'before' ? 'not_started' : 'unknown' }]);
          await expect(runtime.resume('crash')).rejects.toThrow();
          await expect(runtime.prompt('crash', 'oops')).rejects.toThrow();
          await expect(runtime.abort('crash')).rejects.toThrow();
          await expect(runtime.abort('crash', { expectedRunId: 99 })).rejects.toThrow();
          expect(requests).toHaveLength(0);
          await runtime.abort('crash', { expectedRunId: session.runId });
          expect(runtime.getSession('crash').acceptsPrompt).toBe(true);
          expect(requests).toHaveLength(0);
        } else {
          await waitForDurableEnvelope(runtimeStore, 'crash', 'done');
          expect(requests).toHaveLength(1);
          expect(requests[0]).toContain('committed receipt');
        }
        expect(existsSync(counter) ? readFileSync(counter, 'utf8') : '').toBe(
          stage === 'effect' || stage === 'result' ? '1' : '');
      } finally { await runtime.close(); }
    }, 12_000);
  }

  test('restored compaction survives fork, host cutover and new run; explicit replacement clears it', async () => {
    const store = new FileDurableRunStore(join(tmpDir, 'compaction'));
    const files = [
      { type: 'file' as const, mediaType: 'image/png', data: new URL('https://example.test/image.png') },
      { type: 'file' as const, mediaType: 'application/octet-stream', data: new Uint8Array([0, 128, 255]) },
    ];
    const summary: LanguageMessage[] = [{ role: 'system', content: [{ type: 'text', text: 'persisted summary' }, ...files] }];
    const history: LanguageMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'original prefix' }, ...files] }, { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }];
    await store.saveCheckpoint({ schemaVersion: AGENT_RUN_CHECKPOINT_SCHEMA_VERSION, sessionId: 'compacted', iteration: 1, kind: 'terminal',
      state: { phase: 'completion', terminal: true, lastEvent: { type: 'done' }, messages: history, compaction: { through: 1, summary } } });
    await store.saveRuntimeSession({ schemaVersion: RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION, id: 'compacted', createdAt: 1, lastActivityAt: 2,
      workingDirectory: tmpDir, model: 'mock', toolMode: 'none', approvalMode: 'deny', capabilities: { skills: false, subAgents: false, approval: false },
      runId: 1, nextEventSequence: 1, ...durableProjection(1) });
    await store.saveEventEnvelope({ schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION, sequence: 1, timestamp: 2, sessionId: 'compacted', runId: 1, event: { type: 'done' } });
    store.close();
    const restoredStore = new FileDurableRunStore(join(tmpDir, 'compaction'));
    expect((await restoredStore.loadCheckpoint('compacted'))?.state.messages).toEqual(history);
    const requests: LanguageMessage[][] = [];
    const runtime = new CortxRuntime({ language: { async *stream(request: { messages: LanguageMessage[] }) {
      requests.push(snapshotAgentData(request.messages)); yield { type: 'text-delta', id: 'answer', delta: 'done' }; yield { type: 'finish', finishReason: 'stop' };
    } } as unknown as LanguageClient, model: 'mock', defaultWorkingDirectory: tmpDir, allowedWorkspaceRoots: [tmpDir], toolMode: 'none', durableStore: restoredStore });
    const settled = async (id: string) => { for (let i = 0; i < 200 && runtime.getSession(id).isRunning; i++) await Bun.sleep(1); expect(runtime.getSession(id).isRunning).toBe(false); };
    try {
      await runtime.restoreDurableSessions({ autoResume: false });
      await expect(runtime.forkSession('compacted', { point: { throughSequence: 1,
        expectedSequence: runtime.getSession('compacted').projectionAsOfSequence,
        expectedRuntimeIncarnation: runtime.runtimeIncarnation } })).rejects.toThrow('complete recorded run');
      const fork = await runtime.forkSession('compacted', { id: 'fork' });
      expect((await store.loadCheckpoint(fork.id))?.state.compaction).toEqual({ through: 1, summary });
      await runtime.updateSession('compacted', { model: 'changed' });
      await runtime.prompt('compacted', 'next'); await settled('compacted');
      expect(requests.at(-1)?.[0]).toEqual(summary[0]);
      expect(runtime.getLocalState('compacted').getMessages()[0]).toEqual(history[0]);
      const boundary = runtime.getSession('compacted').projectionAsOfSequence;
      const partial = await runtime.forkSession('compacted', { point: { throughSequence: boundary,
        expectedSequence: boundary, expectedRuntimeIncarnation: runtime.runtimeIncarnation } });
      expect((await restoredStore.loadCheckpoint(partial.id))?.state.compaction).toBeUndefined();
      expect(runtime.getLocalState(partial.id).getMessages()[0]).toEqual(history[0]);
      await runtime.prompt(fork.id, 'fork input'); await settled(fork.id);
      expect(requests.at(-1)?.[0]).toEqual(summary[0]);
      runtime.getLocalState('compacted').replaceMessages([{ role: 'user', content: [{ type: 'text', text: 'replacement' }] }]);
      await runtime.prompt('compacted', 'after replace'); await settled('compacted');
      expect(JSON.stringify(requests.at(-1))).not.toContain('persisted summary');
      expect((await store.loadCheckpoint('compacted'))?.state.compaction).toBeUndefined();
      expect((await store.loadCheckpoint(fork.id))?.state.compaction).toEqual({ through: 1, summary });
    } finally { await runtime.close(); }
  });

  test('new runtime instance resumes a non-terminal checkpoint by stable session id', async () => {
    const durableDir = join(tmpDir, 'stable-session-durable');
    const firstStore = new FileDurableRunStore(durableDir);
    const first = new CortxRuntime({
      language: neverFinishingLanguage(),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
      durableStore: firstStore,
    });
    const firstSession = await first.createSession({ id: 'stable-session' });
    const firstEvents: AgentEvent[] = [];
    first.subscribe(firstSession.id, (event) => firstEvents.push(event));

    await first.prompt(firstSession.id, 'resume me');
    await waitForEvent(firstEvents, 'turn_start');

    const checkpoint = await firstStore.loadCheckpoint('stable-session');
    expect(checkpoint).toMatchObject({
      sessionId: 'stable-session',
      runId: 1,
      state: { terminal: false },
    });

    firstStore.releaseOwnership();
    const second = new CortxRuntime({
      language: textLanguage('resumed'),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
      durableStore: new FileDurableRunStore(durableDir),
    });
    const restored = await second.restoreDurableSessions({ autoResume: false });
    expect(restored).toEqual([
      expect.objectContaining({
        id: 'stable-session',
        runPhase: 'interrupted',
        resumable: true,
      }),
    ]);
    const secondEvents: AgentEvent[] = [];
    second.subscribe('stable-session', (event) => secondEvents.push(event));

    await second.resume('stable-session');
    await waitForEvent(secondEvents, 'done');

    expect(secondEvents.find((event) => event.type === 'text')).toMatchObject({ content: 'resumed' });
    await second.close();
    await first.close();
  });

  test('restores durable sessions from file snapshots and auto-resumes non-terminal checkpoints', async () => {
    const durableDir = join(tmpDir, 'durable');
    const firstStore = new FileDurableRunStore(durableDir);
    const first = new CortxRuntime({
      language: neverFinishingLanguage(),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      approvalMode: 'deny',
      capabilities: { skills: false, subAgents: false, approval: false },
      durableStore: firstStore,
    });
    const firstSession = await first.createSession({
      id: 'file-backed-session',
      creatorPrincipalId: 'principal:alice',
      metadata: { source: 'durable-test' },
    });
    const firstEvents: AgentEvent[] = [];
    first.subscribe(firstSession.id, (event) => firstEvents.push(event));

    await first.prompt(firstSession.id, 'resume me');
    await waitForEvent(firstEvents, 'turn_start');
    await waitForDurableEnvelope(firstStore, 'file-backed-session', 'turn_start');
    await firstStore.saveSubAgentSession({
      schemaVersion: RUNTIME_SUB_AGENT_SESSION_SNAPSHOT_SCHEMA_VERSION,
      runId: 'file-backed-session:agent-call',
      parentSessionId: 'file-backed-session',
      parentRunId: 1,
      toolCallId: 'agent-call',
      description: 'restored child',
      isBackground: true,
      status: 'running',
      output: 'partial child output',
      iterations: 1,
      toolCallCount: 2,
      startedAt: Date.now(),
    });
    firstStore.releaseOwnership();
    const secondStore = new FileDurableRunStore(durableDir);
    const second = new CortxRuntime({
      language: textLanguage('resumed from disk'),
      model: 'fallback',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore: secondStore,
    });

    const restored = await second.restoreDurableSessions({ autoResume: true });
    const secondEvents: AgentEvent[] = [];
    second.subscribe('file-backed-session', (event) => secondEvents.push(event));
    await waitForEvent(secondEvents, 'done');
    const replayedHistory = second.getEventEnvelopeHistory('file-backed-session');

    expect(restored).toHaveLength(1);
    expect(second.getSession('file-backed-session')).toMatchObject({
      workingDirectory: tmpDir,
      creatorPrincipalId: 'principal:alice',
      model: 'test',
      toolMode: 'none',
      approvalMode: 'deny',
      promptHistory: ['resume me'],
      metadata: { source: 'durable-test' },
    });
    expect(second.getLocalState('file-backed-session').agentSessions.get('agent-call')).toMatchObject({
      description: 'restored child',
      parentRunId: 1,
      output: 'partial child output',
      status: 'interrupted',
    });
    expect(replayedHistory.find(event => event.event.type === 'user_message')).toMatchObject({
      sessionId: 'file-backed-session',
      runId: 1,
      sequence: 2,
      event: { type: 'user_message', message: 'resume me', source: 'prompt' },
    });
    expect(replayedHistory.find((event) => event.event.type === 'turn_start')).toMatchObject({
      sessionId: 'file-backed-session',
      runId: 1,
      sequence: 4,
    });
    expect(replayedHistory.find((event) => event.event.type === 'done')).toMatchObject({
      sessionId: 'file-backed-session',
      runId: 2,
    });
    expect(secondEvents.find((event) => event.type === 'text')).toMatchObject({ content: 'resumed from disk' });
    await second.close();
    await first.close();
  });

  test('restored legacy done envelopes are enriched with context usage facts', async () => {
    const durableDir = join(tmpDir, 'durable');
    const sessionId = 'legacy-context-session';
    const store = new FileDurableRunStore(durableDir);
    await store.saveCheckpoint({
      schemaVersion: AGENT_RUN_CHECKPOINT_SCHEMA_VERSION,
      sessionId,
      runId: 1,
      iteration: 1,
      kind: 'turn_start',
      state: {
        phase: 'model',
        terminal: false,
        lastEvent: { type: 'turn_start', iteration: 1 },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'restore usage facts' }] }],
      },
    });
    await store.saveRuntimeSession({
      schemaVersion: RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: sessionId,
      createdAt: 1,
      lastActivityAt: 2,
      workingDirectory: tmpDir,
      model: 'test-model',
      system: 'System prompt',
      toolMode: 'none',
      approvalMode: 'deny',
      capabilities: { skills: false, subAgents: false, approval: false },
      runId: 1,
      nextEventSequence: 1,
      ...durableProjection(1),
    });
    await store.saveEventEnvelope({
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      sequence: 1,
      timestamp: 2,
      sessionId,
      runId: 1,
      event: { type: 'done', usage: { inputTokens: 100, outputTokens: 5 } },
    });
    store.releaseOwnership();

    const runtime = new CortxRuntime({
      language: textLanguage('unused'),
      model: 'test-model',
      system: 'System prompt',
      contextWindowTokens: 2000,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore: new FileDurableRunStore(durableDir),
    });

    await runtime.restoreDurableSessions({ autoResume: false });
    const history = runtime.getEventEnvelopeHistory(sessionId);
    const done = history.find((event) => event.event.type === 'done')?.event;

    expect(runtime.getLocalState(sessionId).getMessages()).toHaveLength(1);
    expect(done).toMatchObject({
      type: 'done',
      usage: {
        inputTokens: 100,
        outputTokens: 5,
        context: {
          usedTokens: 100,
          requestInputTokens: 100,
          requestOutputTokens: 5,
          windowTokens: 2000,
          windowSource: 'configured',
          percentUsed: 5,
          model: 'test-model',
        },
      },
    });
    expect(done?.type === 'done' ? done.usage?.context?.breakdown.map((row) => row.key) : []).toEqual([
      'messages',
      'tools',
      'skills',
      'system_prompt',
      'other',
    ]);
    await runtime.close();
  });

  test('backfills legacy prompt history into replayable user message events', async () => {
    const durableDir = join(tmpDir, 'durable-legacy-prompts');
    const sessionId = 'legacy-prompt-session';
    const store = new FileDurableRunStore(durableDir);
    await store.saveRuntimeSession({
      schemaVersion: RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: sessionId,
      createdAt: 10,
      lastActivityAt: 20,
      workingDirectory: tmpDir,
      model: 'test-model',
      toolMode: 'none',
      approvalMode: 'deny',
      capabilities: { skills: false, subAgents: false, approval: false },
      promptHistory: ['restore my original question'],
      runId: 1,
      nextEventSequence: 2,
      ...durableProjection(2),
    });
    await store.saveEventEnvelope({
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      sequence: 1,
      timestamp: 20,
      sessionId,
      runId: 1,
      event: { type: 'turn_start', iteration: 1 },
    });
    await store.saveEventEnvelope({
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      sequence: 2,
      timestamp: 21,
      sessionId,
      runId: 1,
      event: { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
    });
    store.releaseOwnership();

    const runtime = new CortxRuntime({
      language: textLanguage('unused'),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore: new FileDurableRunStore(durableDir),
    });

    await runtime.restoreDurableSessions({ autoResume: false });
    const history = runtime.getEventEnvelopeHistory(sessionId);

    expect(history[0]).toMatchObject({
      sequence: 0,
      sessionId,
      runId: 1,
      event: { type: 'user_message', message: 'restore my original question', source: 'prompt' },
    });
    expect(history[1]).toMatchObject({ sequence: 1, event: { type: 'turn_start' } });
    await runtime.close();
  });

  test('restores cumulative usage from full durable events even when replay history is bounded', async () => {
    const durableDir = join(tmpDir, 'durable-usage-summary');
    const sessionId = 'bounded-usage-session';
    const store = new FileDurableRunStore(durableDir);
    await store.saveRuntimeSession({
      schemaVersion: RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: sessionId,
      createdAt: 1,
      lastActivityAt: 2,
      workingDirectory: tmpDir,
      model: 'test-model',
      system: 'System prompt',
      toolMode: 'none',
      approvalMode: 'deny',
      capabilities: { skills: false, subAgents: false, approval: false },
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        context: {
          usedTokens: 1,
          requestInputTokens: 1,
          windowTokens: 128000,
          percentUsed: 0.00078125,
          cacheHitRate: 0,
          breakdown: [],
        },
      },
      runId: 1,
      nextEventSequence: 3,
      ...durableProjection(3),
    });
    await store.saveEventEnvelope({
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      sequence: 1,
      timestamp: 2,
      sessionId,
      runId: 1,
      event: { type: 'done', usage: { inputTokens: 100, outputTokens: 10 } },
    });
    await store.saveEventEnvelope({
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      sequence: 2,
      timestamp: 3,
      sessionId,
      runId: 1,
      event: { type: 'done', usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 1000 } },
    });
    await store.saveEventEnvelope({
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      sequence: 3,
      timestamp: 4,
      sessionId,
      runId: 1,
      event: { type: 'done', usage: { inputTokens: 300, outputTokens: 30, cacheReadTokens: 2000 } },
    });
    store.releaseOwnership();

    const runtime = new CortxRuntime({
      language: textLanguage('unused'),
      model: 'test-model',
      system: 'System prompt',
      contextWindowTokens: 128000,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore: new FileDurableRunStore(durableDir),
      maxEventsPerSession: 1,
    });

    await runtime.restoreDurableSessions({ autoResume: false });
    const restored = runtime.getSession(sessionId);

    expect(runtime.getEventEnvelopeHistory(sessionId)).toHaveLength(1);
    expect(restored.usage).toMatchObject({
      inputTokens: 600,
      outputTokens: 60,
      cacheReadTokens: 3000,
    });
    expect(restored.usage?.context).toMatchObject({
      usedTokens: 2300,
      requestInputTokens: 300,
      requestCacheReadTokens: 2000,
      cacheHitRate: 86.95652173913044,
    });
    await runtime.close();
  });

  test('restores terminal and empty sessions while marking interrupted replay recoverable', async () => {
    const durableDir = join(tmpDir, 'durable-all-sessions');
    const store = new FileDurableRunStore(durableDir);
    await store.saveRuntimeSession({
      schemaVersion: RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: 'empty-session',
      createdAt: 1,
      lastActivityAt: 1,
      workingDirectory: tmpDir,
      model: 'test',
      toolMode: 'none',
      approvalMode: 'deny',
      capabilities: { skills: false, subAgents: false, approval: false },
      runId: 0,
      nextEventSequence: 0,
      ...durableProjection(0),
    });
    await store.saveRuntimeSession({
      schemaVersion: RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: 'terminal-session',
      createdAt: 2,
      lastActivityAt: 3,
      workingDirectory: tmpDir,
      model: 'test',
      toolMode: 'none',
      approvalMode: 'deny',
      capabilities: { skills: false, subAgents: false, approval: false },
      runId: 1,
      nextEventSequence: 1,
      ...durableProjection(1),
    });
    await store.saveCheckpoint({
      schemaVersion: AGENT_RUN_CHECKPOINT_SCHEMA_VERSION,
      sessionId: 'terminal-session',
      runId: 1,
      iteration: 1,
      kind: 'terminal',
      state: {
        phase: 'completion',
        terminal: true,
        lastEvent: { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'done session' }] }],
      },
    });
    await store.saveEventEnvelope({
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      sequence: 1,
      timestamp: 3,
      sessionId: 'terminal-session',
      runId: 1,
      event: { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
    });
    await store.saveRuntimeSession({
      schemaVersion: RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: 'interrupted-session',
      createdAt: 4,
      lastActivityAt: 5,
      workingDirectory: tmpDir,
      model: 'test',
      toolMode: 'none',
      approvalMode: 'deny',
      capabilities: { skills: false, subAgents: false, approval: false },
      runId: 1,
      nextEventSequence: 1,
      ...durableProjection(1),
    });
    await store.saveCheckpoint({
      schemaVersion: AGENT_RUN_CHECKPOINT_SCHEMA_VERSION,
      sessionId: 'interrupted-session',
      runId: 1,
      iteration: 1,
      kind: 'turn_start',
      state: {
        phase: 'turn',
        terminal: false,
        lastEvent: { type: 'turn_start', iteration: 1 },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'interrupted session' }] }],
      },
    });
    await store.saveEventEnvelope({
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      sequence: 1,
      timestamp: 5,
      sessionId: 'interrupted-session',
      runId: 1,
      event: { type: 'turn_start', iteration: 1 },
    });
    store.releaseOwnership();

    const runtime = new CortxRuntime({
      language: textLanguage('unused'),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore: new FileDurableRunStore(durableDir),
    });

    const restored = await runtime.restoreDurableSessions({ autoResume: false });

    expect(restored.map((session) => session.id).sort()).toEqual([
      'empty-session',
      'interrupted-session',
      'terminal-session',
    ]);
    expect(runtime.getLocalState('terminal-session').getMessages()).toHaveLength(1);
    expect(runtime.getEventEnvelopeHistory('empty-session').map(item => item.event)).toEqual([{ type: 'session_lifecycle', phase: 'restored', sessionId: 'empty-session' }]);
    expect(runtime.getEventEnvelopeHistory('terminal-session').at(-2)?.event).toMatchObject({ type: 'done' });
    expect(runtime.getEventEnvelopeHistory('interrupted-session').at(-2)?.event).toMatchObject({
      type: 'error',
      code: 'client_error',
    });
    await runtime.close();
  });

  test('restores durable queued follow-ups as visible interrupted inputs without replaying them into Core', async () => {
    const durableDir = join(tmpDir, 'durable-queued-inputs');
    const firstStore = new FileDurableRunStore(durableDir);
    const first = new CortxRuntime({
      language: neverFinishingLanguage(),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      durableStore: firstStore,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await first.createSession({ id: 'queued-session' });
    await first.prompt(session.id, 'start');
    // Do not transfer storage ownership while initial turn writes are still queued.
    await waitForDurableEnvelope(firstStore, session.id, 'turn_start');
    await first.followUp(session.id, 'queued after restart', 'input:queued');
    await waitForDurableSession(firstStore, session.id, (value) => value.queuedInputs.length === 1);
    firstStore.releaseOwnership();

    const second = new CortxRuntime({
      language: textLanguage('must not run automatically'),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      durableStore: new FileDurableRunStore(durableDir),
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    await second.restoreDurableSessions({ autoResume: false });

    expect(second.getSession(session.id)).toMatchObject({
      runPhase: 'interrupted',
      queuedInputs: [{ inputId: 'input:queued', message: 'queued after restart', state: 'interrupted' }],
      pendingInteraction: null,
    });
    expect(second.getEventHistory(session.id).some((event) => event.type === 'text')).toBe(false);
    await second.close();
    await first.close();
  });

  test('does not expose resume for an idle session with an unsupported checkpoint schema', async () => {
    const durableStore = new MemoryDurableRunStore();
    durableStore.saveCheckpoint({
      schemaVersion: 999 as never,
      sessionId: 'unsupported-session',
      runId: 1,
      iteration: 1,
      kind: 'turn_start',
      state: {
        phase: 'turn',
        lastEvent: { type: 'turn_start', iteration: 1 },
        terminal: false,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'resume me' }] }],
      },
    });
    const runtime = new CortxRuntime({
      language: textLanguage('unused'),
      model: 'test',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
      durableStore,
    });
    const session = await runtime.createSession({ id: 'unsupported-session' });
    await expect(runtime.resume(session.id)).rejects.toMatchObject({ kind: 'conflict', status: 409 });
    expect(runtime.getSession(session.id)).toMatchObject({ runPhase: 'idle', resumable: false });
    await runtime.close();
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

async function waitForDurableEnvelope(
  store: FileDurableRunStore,
  sessionId: string,
  type: AgentEvent['type'],
  timeoutMs = 1_000,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const event = (await store.listEventEnvelopes(sessionId)).find((item) => item.event.type === type);
    if (event) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for durable ${type}`);
}

async function waitForDurableSession(
  store: FileDurableRunStore,
  sessionId: string,
  predicate: (snapshot: Awaited<ReturnType<FileDurableRunStore['loadRuntimeSession']>>) => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const snapshot = await store.loadRuntimeSession(sessionId);
    if (snapshot && predicate(snapshot)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for durable session snapshot');
}
