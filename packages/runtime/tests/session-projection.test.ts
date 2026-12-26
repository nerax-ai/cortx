import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageClient } from '@synax-ai/core';
import type { AgentEvent, Tool } from '@cortx-ai/sdk';
import {
  CortxRuntime,
  FileDurableRunStore,
  type AggregateCommitLogRepository,
  type AggregateCommitLogSnapshot,
  type ManagedRuntimeSession,
} from '../src/index';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'cortx-session-projection-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((next) => { resolve = next; });
  return { promise, resolve };
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started >= timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('runtime session projection', () => {
  test('does not publish a registry entry when initial Host creation fails', async () => {
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const brokenTool = {
      name: 'broken',
      inputSchema: {},
      execute: async () => ({ success: true }),
    } as Tool;
    Object.defineProperty(brokenTool, 'sideEffects', {
      get() {
        throw new Error('host assembly failed');
      },
    });

    await expect(runtime.createSession({ id: 'broken-host', tools: [brokenTool] })).rejects.toThrow('host assembly failed');
    expect(runtime.listSessions()).toEqual([]);
    expect(runtime.getSessionSummaryBaseline().sessions).toEqual([]);
    await runtime.close();
  });

  test('exposes a detail-free summary baseline and no-window facade change feed', async () => {
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const first = await runtime.createSession({ id: 'feed:first' });
    const baseline = runtime.getSessionSummaryBaseline();
    const changes: ReturnType<CortxRuntime['getSessionSummaryChanges']> = [];
    const unsubscribe = runtime.subscribeSessionSummaries(baseline.cursor, (change) => changes.push(change));

    const second = await runtime.createSession({ id: 'feed:second' });
    await runtime.updateSession(first.id, { model: 'updated-model' });
    await runtime.deleteSession(second.id);

    expect(baseline.sessions).toEqual([
      expect.objectContaining({ id: first.id, pluginGeneration: expect.any(String) }),
    ]);
    expect(baseline.sessions[0]).not.toHaveProperty('queuedInputs');
    expect(baseline.sessions[0]).not.toHaveProperty('pendingInteraction');
    expect(changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'added', sessionId: second.id }),
      expect.objectContaining({ type: 'updated', sessionId: first.id }),
      expect.objectContaining({ type: 'removed', sessionId: second.id }),
    ]));
    expect(runtime.getSessionSummaryChanges(baseline.cursor)).toEqual(changes);

    unsubscribe();
    await runtime.close();
  });

  test('keeps plugin generation stable across runs and changes it only when the capability assembly changes', async () => {
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      approvalMode: 'interactive',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'stable-plugin-generation' });
    const initial = session.pluginGeneration;

    await runtime.prompt(session.id, 'first');
    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');
    await runtime.prompt(session.id, 'second');
    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');
    expect(runtime.getSession(session.id).pluginGeneration).toBe(initial);

    const updated = await runtime.updateSession(session.id, { approvalMode: 'deny' });
    expect(updated.pluginGeneration).not.toBe(initial);
    await runtime.close();
  });

  test('promotes one queued input atomically without replaying it or starting a later run', async () => {
    const gate = deferred();
    const requests: string[] = [];
    const runtime = new CortxRuntime({
      language: { stream: async function* (request: { messages: unknown[] }) {
        requests.push(JSON.stringify(request.messages));
        await gate.promise;
        yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
      } } as unknown as LanguageClient,
      model: 'test-model', defaultWorkingDirectory: tmpDir, allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none', capabilities: { skills: false, subAgents: false, approval: false },
    });
    try {
      const { id } = await runtime.createSession();
      await runtime.prompt(id, 'start');
      await waitFor(() => requests.length === 1);
      await runtime.followUp(id, 'do not write', 'first');
      const options = { commandId: 'promote', expectedRunId: runtime.getSession(id).runId };
      await runtime.promoteFollowUp(id, 'first', options);
      await runtime.promoteFollowUp(id, 'first', options);
      await runtime.followUp(id, 'cancel me', 'second');
      await runtime.cancelFollowUp(id, 'second');
      await expect(runtime.promoteFollowUp(id, 'second')).rejects.toThrow();
      gate.resolve();
      await waitFor(() => !runtime.getSession(id).isRunning);
      expect(requests).toHaveLength(2);
      expect(requests[1].split('do not write')).toHaveLength(2);
      expect(requests[1]).not.toContain('cancel me');
      expect(runtime.getSession(id).inputReceipts).toMatchObject([
        { inputId: 'first', mode: 'steer', delivery: 'included', iteration: 2 },
        { inputId: 'second', delivery: 'cancelled' },
      ]);
      await expect(runtime.steer(id, 'late')).rejects.toThrow();
      await expect(runtime.promoteFollowUp(id, 'first')).rejects.toThrow();
      expect(requests).toHaveLength(2);
    } finally { gate.resolve(); await runtime.close(); }
  });

  test('projects idle/running phase and stable running-only follow-up admission', async () => {
    const gate = deferred();
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          await gate.promise;
          yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'projection' });
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event), { replay: false });

    expect(session).toMatchObject({
      runtimeIncarnation: runtime.runtimeIncarnation,
      projectionAsOfSequence: 1,
      runPhase: 'idle',
      sessionHealth: 'healthy',
      pendingInteraction: null,
      acceptsPrompt: true,
      isRunning: false,
    });
    await expect(runtime.followUp(session.id, 'too early', 'input:idle')).rejects.toThrow(/running session/i);

    await runtime.prompt(session.id, 'start');
    await waitFor(() => runtime.getSession(session.id).runStartedAt !== undefined);
    expect(runtime.getSession(session.id)).toMatchObject({
      runPhase: 'running',
      runStartedAt: expect.any(Number),
      acceptsPrompt: false,
      isRunning: true,
    });

    await runtime.followUp(session.id, 'cancel this', 'input:cancel');
    expect(events.some((event) => event.type === 'user_message' && event.message === 'cancel this')).toBe(false);
    expect(await runtime.cancelFollowUp(session.id, 'input:cancel')).toBe(true);
    expect(runtime.getSession(session.id).promptHistory).toEqual(['start']);

    const first = await runtime.followUp(session.id, 'continue', 'input:stable');
    const retry = await runtime.followUp(session.id, 'continue', 'input:stable');
    expect(retry).toEqual(first);
    expect(runtime.getSession(session.id).promptHistory).toEqual(['start']);
    expect(first).toMatchObject({ inputId: 'input:stable', message: 'continue' });
    expect(first.admissionSequence).toBeGreaterThan(0);
    await expect(runtime.followUp(session.id, 'different', 'input:stable')).rejects.toThrow(/different payload/i);

    gate.resolve();
    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');
    expect(runtime.getSession(session.id).runStartedAt).toBeUndefined();
    const deliveryIndex = events.findIndex((event) => event.type === 'follow_up' && event.inputId === 'input:stable');
    const visibleMessageIndex = events.findIndex((event) => event.type === 'user_message' && event.message === 'continue' && event.source === 'follow_up');
    expect(deliveryIndex).toBeGreaterThan(-1);
    expect(visibleMessageIndex).toBeGreaterThan(deliveryIndex);
    expect(events.some((event) => event.type === 'user_message' && event.message === 'cancel this')).toBe(false);
    expect(runtime.getSession(session.id).promptHistory).toEqual(['start', 'continue']);
    await runtime.close();
  });

  test('deduplicates accepted mutations by command id and rejects conflicting retries', async () => {
    const gate = deferred();
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          await gate.promise;
          yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'command-idempotency' });
    const options = {
      commandId: 'command:prompt:1',
      expectedRuntimeIncarnation: runtime.runtimeIncarnation,
    };

    await Promise.all([
      runtime.prompt(session.id, 'start once', options),
      runtime.prompt(session.id, 'start once', options),
    ]);
    await runtime.prompt(session.id, 'start once', options);

    expect(runtime.getSession(session.id).promptHistory).toEqual(['start once']);
    expect(runtime.getEventHistory(session.id).filter((event) => event.type === 'user_message')).toHaveLength(1);
    await expect(runtime.prompt(session.id, 'different payload', options)).rejects.toMatchObject({ kind: 'conflict' });
    await expect(runtime.followUp(session.id, 'continue', 'input:stale', {
      commandId: 'command:follow-up:stale',
      expectedRuntimeIncarnation: 'runtime:stale',
    })).rejects.toMatchObject({ kind: 'conflict' });

    gate.resolve();
    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');
    await runtime.close();
  });

  test('persists command receipts while fencing retries from an older runtime incarnation', async () => {
    const durableDir = join(tmpDir, 'command-receipts');
    const firstStore = new FileDurableRunStore(durableDir);
    const first = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      durableStore: firstStore,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await first.createSession({ id: 'durable-command-receipt' });
    const oldIncarnation = first.runtimeIncarnation;
    const options = {
      commandId: 'command:update:1',
      expectedRuntimeIncarnation: oldIncarnation,
    };
    await first.updateSession(session.id, { model: 'updated-model' }, options);
    expect((await firstStore.loadRuntimeSession(session.id))?.commandReceipts).toEqual([
      expect.objectContaining({ commandId: options.commandId, kind: 'update_session' }),
    ]);
    firstStore.releaseOwnership();

    const secondStore = new FileDurableRunStore(durableDir);
    const second = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'fallback-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      durableStore: secondStore,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    await second.restoreDurableSessions();

    expect((await secondStore.loadRuntimeSession(session.id))?.commandReceipts).toEqual([
      expect.objectContaining({ commandId: options.commandId, kind: 'update_session' }),
    ]);
    await expect(second.updateSession(session.id, { model: 'updated-model' }, options)).rejects.toMatchObject({
      kind: 'conflict',
    });

    await second.close();
    await first.close();
  });

  test('persists transient sub-agent progress without publishing a global Session summary', async () => {
    const store = new FileDurableRunStore(join(tmpDir, 'transient-sub-agent-progress'));
    const runtime = runtimeWithStore(store);
    const session = await runtime.createSession({ id: 'transient-sub-agent-progress' });
    const internal = runtime as unknown as {
      sessionRegistry: { require(sessionId: string): ManagedRuntimeSession };
      broadcast(managed: ManagedRuntimeSession, event: AgentEvent): Promise<void>;
    };
    const managed = internal.sessionRegistry.require(session.id);
    managed.agentSessions.create('child-progress', 'child progress', false, session.id, 1);
    const commitCount = runtime.commitLog.records().length;

    await new Promise((resolve) => setTimeout(resolve, 5));
    await internal.broadcast(managed, {
      type: 'agent_progress',
      toolCallId: 'child-progress',
      text: 'reading files',
    });

    expect(runtime.commitLog.records()).toHaveLength(commitCount);
    expect(await store.listSubAgentSessions(session.id)).toEqual([
      expect.objectContaining({ toolCallId: 'child-progress', status: 'running' }),
    ]);
    managed.agentSessions.finish('child-progress', 'completed');
    await runtime.close();
  });

  test('keeps the global commit generation durable without appending a new summary on repeated restore', async () => {
    const durableDir = join(tmpDir, 'global-commit-restart');
    const firstStore = new FileDurableRunStore(durableDir);
    const first = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      durableStore: firstStore,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    await first.createSession({ id: 'restart-global-feed' });
    const clientCursor = first.getSessionSummaryBaseline().cursor;
    firstStore.releaseOwnership();

    const secondStore = new FileDurableRunStore(durableDir);
    const second = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      durableStore: secondStore,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const beforeSecondRestore = second.commitLog.records().length;
    await second.restoreDurableSessions();

    expect(second.commitLog.records()).toHaveLength(beforeSecondRestore + 1);
    expect(second.getEventEnvelopeHistory('restart-global-feed').at(-1)?.event).toMatchObject({ type: 'session_lifecycle', phase: 'restored' });
    await second.restoreDurableSessions();
    expect(second.commitLog.records()).toHaveLength(beforeSecondRestore + 1);
    expect(second.getSessionSummaryBaseline().cursor.split(':').slice(0, 2)).toEqual(
      clientCursor.split(':').slice(0, 2),
    );
    expect(second.getSessionSummaryBaseline().sessions).toEqual([
      expect.objectContaining({ id: 'restart-global-feed', runtimeIncarnation: second.runtimeIncarnation }),
    ]);
    secondStore.releaseOwnership();

    const thirdStore = new FileDurableRunStore(durableDir);
    const third = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      durableStore: thirdStore,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const beforeThirdRestore = third.commitLog.records().length;
    await third.restoreDurableSessions();
    expect(third.commitLog.records()).toHaveLength(beforeThirdRestore + 1);
    await third.close();
    await second.close();
    await first.close();
  });

  test('recovers a durable pending Session summary after aggregate append fails', async () => {
    const durableDir = join(tmpDir, 'session-summary-outbox');
    const commitRepository = new FailOnceAggregateCommitLogRepository();
    const firstStore = new OutboxFileDurableRunStore(durableDir, commitRepository);
    const first = runtimeWithStore(firstStore);
    const cursor = first.getSessionSummaryBaseline().cursor;
    commitRepository.failNextSave = true;

    await expect(first.createSession({
      id: 'pending-session-summary',
      creatorPrincipalId: 'principal-1',
    })).rejects.toThrow('injected session summary commit failure');
    expect(first.listSessions()).toEqual([]);
    expect(first.getSessionSummaryChanges(cursor)).toEqual([]);
    const pending = await firstStore.loadRuntimeSession('pending-session-summary');
    expect(pending?.pendingSummaryCommits).toHaveLength(1);
    const pendingCommitId = pending!.pendingSummaryCommits[0]!.commitId;

    firstStore.releaseOwnership();
    const secondStore = new OutboxFileDurableRunStore(durableDir, commitRepository);
    const second = runtimeWithStore(secondStore);
    await second.restoreDurableSessions();

    expect(second.getSession('pending-session-summary')).toMatchObject({
      id: 'pending-session-summary',
      runtimeIncarnation: second.runtimeIncarnation,
    });
    expect((await secondStore.loadRuntimeSession('pending-session-summary'))?.pendingSummaryCommits).toEqual([]);
    expect(second.commitLog.records().filter((record) => record.commitId === pendingCommitId)).toHaveLength(1);
    expect(commitRepository.snapshot?.receipts.filter((receipt) => receipt.commitId === pendingCommitId)).toHaveLength(1);
    expect(second.getSessionSummaryBaseline().sessions).toEqual([
      expect.objectContaining({ id: 'pending-session-summary', runtimeIncarnation: second.runtimeIncarnation }),
    ]);

    await second.close();
    await first.close();
  });

  test('persists and drains a removed Session tombstone before deleting its snapshot', async () => {
    const durableDir = join(tmpDir, 'session-summary-removal');
    const commitRepository = new FailOnceAggregateCommitLogRepository();
    const firstStore = new OutboxFileDurableRunStore(durableDir, commitRepository);
    const first = runtimeWithStore(firstStore);
    const session = await first.createSession({ id: 'pending-session-removal', creatorPrincipalId: 'principal-1' });
    const cursor = first.getSessionSummaryBaseline().cursor;
    commitRepository.failOnFactType = 'session.removed';

    await expect(first.deleteSession(session.id)).rejects.toThrow('injected session summary commit failure');
    expect(first.listSessions()).toEqual([expect.objectContaining({ id: session.id })]);
    const tombstone = await firstStore.loadRuntimeSession(session.id);
    expect(tombstone?.pendingSummaryCommits).toEqual([
      expect.objectContaining({ aggregateId: session.id, factType: 'session.removed' }),
    ]);
    const removalCommitId = tombstone!.pendingSummaryCommits[0]!.commitId;

    firstStore.releaseOwnership();
    const secondStore = new OutboxFileDurableRunStore(durableDir, commitRepository);
    const second = runtimeWithStore(secondStore);
    expect(await second.restoreDurableSessions()).toEqual([]);
    expect(second.listSessions()).toEqual([]);
    expect(await secondStore.loadRuntimeSession(session.id)).toBeUndefined();
    expect(second.commitLog.changesAfter(cursor).filter((record) => record.commitId === removalCommitId)).toHaveLength(1);

    await second.close();
    await first.deleteSession(session.id);
    await first.close();
  });

  test('rejects reconfiguration while running without staging a divergent host', async () => {
    const gate = deferred();
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          await gate.promise;
          yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'busy-reconfigure' });
    await runtime.prompt(session.id, 'start');

    await expect(runtime.updateSession(session.id, { model: 'other-model' })).rejects.toMatchObject({ kind: 'session_busy' });
    expect(runtime.getSession(session.id).model).toBe('test-model');

    gate.resolve();
    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');
    await runtime.close();
  });

  test('projects durability failure and refuses later mutations', async () => {
    const store = new FileDurableRunStore(join(tmpDir, 'durable-failure'));
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      durableStore: store,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'durability-failure' });
    store.saveEventEnvelope = async () => { throw new Error('disk unavailable'); };

    await expect(runtime.prompt(session.id, 'must be durable')).rejects.toMatchObject({ kind: 'runtime_failure' });
    expect(runtime.getSession(session.id)).toMatchObject({
      sessionHealth: 'durability_failed',
      acceptsPrompt: false,
      runPhase: 'interrupted',
    });
    await expect(runtime.prompt(session.id, 'retry')).rejects.toMatchObject({ kind: 'runtime_failure' });
    await runtime.deleteSession(session.id);
    await runtime.close();
  });

  test('projects pending approval and clears it after the matching answer', async () => {
    let executed = false;
    const tool: Tool = {
      name: 'writeFile',
      sideEffects: 'write',
      inputSchema: {},
      execute: async () => {
        executed = true;
        return { success: true, output: 'written' };
      },
    };
    let response = 0;
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          if (response++ === 0) {
            yield { type: 'tool-input-start', id: 'write-call', toolName: 'writeFile' };
            yield { type: 'tool-input-delta', id: 'write-call', delta: '{}' };
            yield { type: 'tool-input-end', id: 'write-call' };
            yield { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
          } else {
            yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
          }
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      approvalMode: 'interactive',
      tools: [tool],
      capabilities: { skills: false, subAgents: false, approval: true },
    });
    const session = await runtime.createSession({ id: 'approval' });
    const detach = runtime.attachInteractionHost(session.id);
    await runtime.prompt(session.id, 'write');
    await waitFor(() => runtime.getSession(session.id).runPhase === 'waiting_approval');

    expect(runtime.getSession(session.id).pendingInteraction).toMatchObject({
      requestId: 'write-call',
      kind: 'approval',
      runtimeIncarnation: runtime.runtimeIncarnation,
    });
    expect(await runtime.answer(session.id, 'other-call', 'yes')).toBe(false);
    expect(runtime.getSession(session.id).runPhase).toBe('waiting_approval');
    expect(await runtime.answer(session.id, 'write-call', 'yes')).toBe(true);

    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');
    expect(runtime.getSession(session.id).pendingInteraction).toBeNull();
    expect(executed).toBe(true);
    detach();
    await runtime.close();
  });
});

function runtimeWithStore(store: FileDurableRunStore): CortxRuntime {
  return new CortxRuntime({
    language: {
      stream: async function* () {
        yield { type: 'finish', finishReason: 'stop' };
      },
    } as unknown as LanguageClient,
    model: 'test-model',
    defaultWorkingDirectory: tmpDir,
    allowedWorkspaceRoots: [tmpDir],
    durableStore: store,
    toolMode: 'none',
    capabilities: { skills: false, subAgents: false, approval: false },
  });
}

class OutboxFileDurableRunStore extends FileDurableRunStore {
  constructor(root: string, private readonly repository: AggregateCommitLogRepository) {
    super(root);
  }

  override aggregateCommitLogRepository(): AggregateCommitLogRepository {
    return this.repository;
  }
}

class FailOnceAggregateCommitLogRepository implements AggregateCommitLogRepository {
  snapshot?: AggregateCommitLogSnapshot;
  failNextSave = false;
  failOnFactType?: string;

  load(): AggregateCommitLogSnapshot | undefined {
    return this.snapshot ? structuredClone(this.snapshot) : undefined;
  }

  save(snapshot: AggregateCommitLogSnapshot): void {
    if (this.failNextSave || (this.failOnFactType && snapshot.records.at(-1)?.factType === this.failOnFactType)) {
      this.failNextSave = false;
      this.failOnFactType = undefined;
      throw new Error('injected session summary commit failure');
    }
    this.snapshot = structuredClone(snapshot);
  }
}
