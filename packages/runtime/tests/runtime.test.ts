import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DEFAULT_RUNTIME_CAPABILITIES,
  CortxRuntime,
  FileDurableRunStore,
  RuntimeError,
  type ProjectDomain,
} from '../src/index';
import { createWorkspaceToolProjectDomain } from './helpers/project-domain.js';
import {
  DEFAULT_MODEL_REQUEST_TIMEOUT_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  type AgentEvent,
  type AgentRunCheckpoint,
  type LanguageMessage,
  type RuntimeAgentEventEnvelope,
  type RuntimeAgentStreamEnvelope,
  type Tool,
} from '@cortx-ai/sdk';
import type {
  RuntimeDurableRunStore,
  RuntimeEventEnvelopeSnapshot,
  RuntimeSessionSnapshot,
  RuntimeSubAgentSessionSnapshot,
} from '../src/index';
import type { LanguageClient } from '@synax-ai/core';
import type { LanguageStreamPart } from '@synax-ai/sdk';

let tmpDir: string;
const projectDomains: ProjectDomain[] = [];

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'cortx-runtime-test-'));
});

afterEach(async () => {
  for (const project of projectDomains.splice(0)) await project.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

function textParts(text: string): LanguageStreamPart[] {
  return [
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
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

function delayedLanguage(delayMs: number): LanguageClient {
  return {
    stream: async function* () {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
    },
  } as unknown as LanguageClient;
}

async function waitForEvent(events: AgentEvent[], type: AgentEvent['type'], timeoutMs = 1_000): Promise<AgentEvent> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = events.find((event) => event.type === type);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${type}`);
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started >= timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function waitForEnvelope(
  events: RuntimeAgentEventEnvelope[],
  type: AgentEvent['type'],
  timeoutMs = 1_000,
): Promise<RuntimeAgentEventEnvelope> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = events.find((event) => event.event.type === type);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${type}`);
}

async function createWorkspaceToolRegistry(): Promise<ProjectDomain> {
  const project = await createWorkspaceToolProjectDomain();
  projectDomains.push(project);
  return project;
}

class DelayedRuntimeSessionStore implements RuntimeDurableRunStore {
  private readonly checkpoints = new Map<string, AgentRunCheckpoint>();
  private readonly sessions = new Map<string, RuntimeSessionSnapshot>();
  private readonly subAgents = new Map<string, RuntimeSubAgentSessionSnapshot[]>();
  private saveGate: Promise<void> | undefined;
  private releaseSaveGate: (() => void) | undefined;
  activeRuntimeSaves = 0;
  blockedRuntimeSaves = 0;
  private nextRuntimeSaveError: Error | undefined;
  private nextEventEnvelopeSaveError: Error | undefined;

  failNextRuntimeSessionSave(error = new Error('initial runtime snapshot failed')): void {
    this.nextRuntimeSaveError = error;
  }

  failNextEventEnvelopeSave(error = new Error('event envelope save failed')): void {
    this.nextEventEnvelopeSaveError = error;
  }

  delayRuntimeSessionSaves(): void {
    if (this.saveGate) return;
    this.saveGate = new Promise((resolve) => {
      this.releaseSaveGate = resolve;
    });
  }

  releaseRuntimeSessionSaves(): void {
    this.releaseSaveGate?.();
    this.releaseSaveGate = undefined;
    this.saveGate = undefined;
  }

  async waitForBlockedRuntimeSave(timeoutMs = 1_000): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (this.blockedRuntimeSaves > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting for a blocked runtime session save');
  }

  async waitForRuntimeSavesToDrain(timeoutMs = 1_000): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (this.activeRuntimeSaves === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting for runtime session saves to drain');
  }

  saveCheckpoint(checkpoint: AgentRunCheckpoint): void {
    this.checkpoints.set(checkpoint.sessionId, checkpoint);
  }

  loadCheckpoint(sessionId: string): AgentRunCheckpoint | undefined {
    return this.checkpoints.get(sessionId);
  }

  deleteCheckpoint(sessionId: string): void {
    this.checkpoints.delete(sessionId);
  }

  async saveRuntimeSession(snapshot: RuntimeSessionSnapshot): Promise<void> {
    this.activeRuntimeSaves++;
    try {
      if (this.nextRuntimeSaveError) {
        const error = this.nextRuntimeSaveError;
        this.nextRuntimeSaveError = undefined;
        throw error;
      }
      if (this.saveGate) {
        this.blockedRuntimeSaves++;
        await this.saveGate;
      }
      this.sessions.set(snapshot.id, snapshot);
    } finally {
      this.activeRuntimeSaves--;
    }
  }

  loadRuntimeSession(sessionId: string): RuntimeSessionSnapshot | undefined {
    return this.sessions.get(sessionId);
  }

  listRuntimeSessions(): RuntimeSessionSnapshot[] {
    return [...this.sessions.values()];
  }

  deleteRuntimeSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.checkpoints.delete(sessionId);
    this.subAgents.delete(sessionId);
  }

  saveSubAgentSession(snapshot: RuntimeSubAgentSessionSnapshot): void {
    const existing = this.subAgents.get(snapshot.parentSessionId) ?? [];
    this.subAgents.set(snapshot.parentSessionId, [
      ...existing.filter((item) => item.toolCallId !== snapshot.toolCallId),
      snapshot,
    ]);
  }

  listSubAgentSessions(parentSessionId: string): RuntimeSubAgentSessionSnapshot[] {
    return this.subAgents.get(parentSessionId) ?? [];
  }

  deleteSubAgentSessions(parentSessionId: string): void {
    this.subAgents.delete(parentSessionId);
  }

  saveEventEnvelope(_snapshot: RuntimeEventEnvelopeSnapshot): void {
    if (!this.nextEventEnvelopeSaveError) return;
    const error = this.nextEventEnvelopeSaveError;
    this.nextEventEnvelopeSaveError = undefined;
    throw error;
  }
}

describe('CortxRuntime sessions', () => {
  test('fork at a completed run excludes later context, usage and queued input, and rejects stale points', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('first answer'), textParts('later private'), textParts('independent')]),
      model: 'test', defaultWorkingDirectory: tmpDir, allowedWorkspaceRoots: [tmpDir], toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    try {
      const source = await runtime.createSession({ metadata: { privateConfig: 'do-not-copy' } });
      await runtime.prompt(source.id, 'first prompt');
      await waitFor(() => !runtime.getSession(source.id).isRunning);
      const throughSequence = runtime.getSession(source.id).projectionAsOfSequence;
      await runtime.prompt(source.id, 'later private');
      await waitFor(() => !runtime.getSession(source.id).isRunning);
      const expectedSequence = runtime.getSession(source.id).projectionAsOfSequence;
      const point = { throughSequence, expectedSequence, expectedRuntimeIncarnation: runtime.runtimeIncarnation };
      await expect(runtime.forkSession(source.id, { point: { ...point, expectedSequence: throughSequence } })).rejects.toThrow();
      await expect(runtime.forkSession(source.id, { point: { ...point, throughSequence: throughSequence - 1 } })).rejects.toThrow();
      const fork = await runtime.forkSession(source.id, { point });
      expect(fork.promptHistory).toEqual(['first prompt']);
      expect(fork.metadata?.privateConfig).toBeUndefined();
      expect(fork.inputReceipts).toEqual([]);
      expect(fork.usage).toBeUndefined();
      expect(fork.resumable).toBe(false);
      expect(JSON.stringify(runtime.getLocalState(fork.id).getMessages())).not.toContain('later private');
      expect(JSON.stringify(runtime.getEventEnvelopeHistory(fork.id))).not.toContain('later private');
      await runtime.prompt(fork.id, 'child only');
      await waitFor(() => !runtime.getSession(fork.id).isRunning);
      expect(runtime.getSession(source.id).promptHistory).toEqual(['first prompt', 'later private']);
      runtime.getLocalState(source.id).replaceMessages([{ role: 'user', content: 'invalid replacement' }]);
      await expect(runtime.forkSession(source.id, { point })).rejects.toThrow();
    } finally { await runtime.close(); }
  });

  test('duplicates Session configuration and forks completed history without sharing future turns', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('first answer'), textParts('fork answer')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const source = await runtime.createSession({
      id: 'source-session',
      creatorPrincipalId: 'principal-a',
      reasoningEffort: 'high',
      metadata: { serverProfileId: 'profile-a' },
    });
    await runtime.prompt(source.id, 'first prompt');
    await waitFor(() => runtime.getSession(source.id).runPhase === 'idle');

    const forked = await runtime.forkSession(source.id, {
      id: 'forked-session',
      metadata: { serverProfileId: 'profile-a', forkedFromSessionId: source.id },
    });
    const duplicated = await runtime.duplicateSession(source.id, {
      id: 'duplicated-session',
      metadata: { serverProfileId: 'profile-a', duplicatedFromSessionId: source.id },
    });

    expect(forked).toMatchObject({
      id: 'forked-session',
      creatorPrincipalId: 'principal-a',
      model: source.model,
      reasoningEffort: 'high',
      workingDirectory: source.workingDirectory,
      toolMode: source.toolMode,
      approvalMode: source.approvalMode,
      metadata: { forkedFromSessionId: source.id },
    });
    expect(runtime.getEventEnvelopeHistory(forked.id).map((event) => event.event.type)).toEqual(
      runtime.getEventEnvelopeHistory(source.id).map((event) => event.event.type),
    );
    expect(runtime.getLocalState(forked.id).getMessages()).toEqual(runtime.getLocalState(source.id).getMessages());
    expect(runtime.getSession(duplicated.id)).toMatchObject({
      creatorPrincipalId: 'principal-a',
      model: source.model,
      reasoningEffort: 'high',
      eventCount: 1,
      promptHistory: [],
      metadata: { duplicatedFromSessionId: source.id },
    });
    expect(runtime.getLocalState(duplicated.id).getMessages()).toEqual([]);

    const sourceMessagesBefore = runtime.getLocalState(source.id).getMessages().length;
    await runtime.prompt(forked.id, 'continue independently');
    await waitFor(() => runtime.getSession(forked.id).runPhase === 'idle');
    expect(runtime.getLocalState(source.id).getMessages()).toHaveLength(sourceMessagesBefore);
    expect(runtime.getLocalState(forked.id).getMessages().length).toBeGreaterThan(sourceMessagesBefore);
    await runtime.close();
  });

  test('restores forked Session history and Provider context from durable storage', async () => {
    const durableRoot = join(tmpDir, 'runtime-store');
    const store = new FileDurableRunStore(durableRoot);
    const first = new CortxRuntime({
      language: mockLanguage([textParts('remembered answer')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore: store,
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const source = await first.createSession({ id: 'durable-source' });
    await first.prompt(source.id, 'remembered prompt');
    await waitFor(() => first.getSession(source.id).runPhase === 'idle');
    const forked = await first.forkSession(source.id, { id: 'durable-fork' });
    const throughSequence = first.getSession(source.id).projectionAsOfSequence;
    const point = { throughSequence, expectedSequence: throughSequence, expectedRuntimeIncarnation: first.runtimeIncarnation };
    const append = store.saveEventEnvelope.bind(store);
    let visibleDuringImport = false;
    store.saveEventEnvelope = async record => {
      if (record.sessionId === 'failed-copy' && record.sequence === 2) {
        visibleDuringImport = first.listSessions().some(item => item.id === record.sessionId) || !!await store.loadRuntimeSession(record.sessionId);
        throw new Error('copy failed');
      }
      await append(record);
    };
    await expect(first.forkSession(source.id, { id: 'failed-copy', point })).rejects.toThrow('copy failed');
    expect(visibleDuringImport).toBe(false);
    expect(await store.loadRuntimeSession('failed-copy')).toBeUndefined();
    expect(await store.listEventEnvelopes('failed-copy')).toEqual([]);
    const positioned = await first.forkSession(source.id, { point });
    const expectedEvents = first.getEventEnvelopeHistory(forked.id).map((event) => event.event.type);
    const expectedMessages = first.getLocalState(forked.id).getMessages();
    await first.close();

    const reopened = new CortxRuntime({
      language: mockLanguage([textParts('unused')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore: new FileDurableRunStore(durableRoot),
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    await reopened.restoreDurableSessions();

    expect(reopened.getEventEnvelopeHistory(forked.id).map((event) => event.event.type)).toEqual([...expectedEvents, 'session_lifecycle', 'session_lifecycle']);
    expect(reopened.getEventEnvelopeHistory(forked.id).slice(-2).map(item => item.event)).toEqual([
      { type: 'session_lifecycle', phase: 'closed', sessionId: forked.id },
      { type: 'session_lifecycle', phase: 'restored', sessionId: forked.id },
    ]);
    expect(reopened.getLocalState(forked.id).getMessages()).toEqual(expectedMessages);
    expect(reopened.getLocalState(positioned.id).getMessages()).toEqual(expectedMessages);
    expect(reopened.getSession(positioned.id).usage).toBeUndefined();
    expect(reopened.getSession(positioned.id).resumable).toBe(false);
    const reopenedFork = await reopened.forkSession(source.id, { point: { throughSequence,
      expectedSequence: reopened.getSession(source.id).projectionAsOfSequence, expectedRuntimeIncarnation: reopened.runtimeIncarnation } });
    expect(reopened.getLocalState(reopenedFork.id).getMessages()).toEqual(expectedMessages);
    expect(reopened.getSession(forked.id)).toMatchObject({ runPhase: 'idle', resumable: false });
    await reopened.close();
  });

  test('reserves a requested session id before awaiting durable lookup', async () => {
    const durableStore = new DelayedRuntimeSessionStore();
    const loadRuntimeSession = durableStore.loadRuntimeSession.bind(durableStore);
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    let loads = 0;
    Object.defineProperty(durableStore, 'loadRuntimeSession', {
      value: async (sessionId: string) => {
        loads++;
        await loadGate;
        return loadRuntimeSession(sessionId);
      },
    });
    const runtime = new CortxRuntime({
      language: delayedLanguage(1),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore,
      capabilities: { skills: false, subAgents: false, approval: false },
    });

    const first = runtime.createSession({ id: 'concurrent-id' });
    await waitFor(() => loads === 1);
    const second = runtime.createSession({ id: 'concurrent-id' });
    void second.catch(() => undefined);
    await Bun.sleep(0);
    releaseLoad();
    const results = await Promise.allSettled([first, second]);

    expect(loads).toBe(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { kind: 'conflict' },
    });
    expect(runtime.listSessions().map((session) => session.id)).toEqual(['concurrent-id']);
    await runtime.close();
  });

  test('does not reclaim a durable-only session id through the public create path', async () => {
    const durableStore = new DelayedRuntimeSessionStore();
    const first = new CortxRuntime({
      language: delayedLanguage(1),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore,
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    await first.createSession({ id: 'durable-owned', creatorPrincipalId: 'alice' });
    await first.close();

    const second = new CortxRuntime({
      language: delayedLanguage(1),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore,
      capabilities: { skills: false, subAgents: false, approval: false },
    });

    await expect(
      second.createSession({ id: 'durable-owned', creatorPrincipalId: 'bob' }),
    ).rejects.toMatchObject({ kind: 'conflict' });
    expect(second.listSessions()).toEqual([]);

    await second.restoreDurableSessions();
    expect(second.getSession('durable-owned').creatorPrincipalId).toBe('alice');
    await second.close();
  });

  test('defines runtime-owned default capabilities', () => {
    expect(DEFAULT_RUNTIME_CAPABILITIES).toEqual({ skills: true, subAgents: true, approval: true });
  });

  test('can disable runtime-mounted skill bridge for a hosted session', async () => {
    const skillDir = join(tmpDir, '.cortx', 'skills', 'commit');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: commit\ndescription: Commit skill\n---\nExpanded commit instructions',
    );
    let seenMessages: LanguageMessage[] | undefined;
    const runtime = new CortxRuntime({
      language: {
        stream: async function* (request: { messages: LanguageMessage[] }) {
          seenMessages = request.messages;
          yield {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false },
    });
    const session = await runtime.createSession();
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, '/commit fix');
    await waitForEvent(events, 'done');

    const content = seenMessages?.at(-1)?.content;
    expect(typeof content === 'string' ? content : content?.find((part) => part.type === 'text')?.text).toBe(
      '/commit fix',
    );
    await runtime.close();
  });

  test('lists skills available to a hosted session', async () => {
    const skillDir = join(tmpDir, '.cortx', 'skills', 'review');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: review\ndescription: Review code changes\narguments:\n  - target\n---\nReview the requested target.',
    );
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('ok')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: true, subAgents: false, approval: false },
    });
    const enabled = await runtime.createSession();
    const disabled = await runtime.createSession({ capabilities: { skills: false, subAgents: false, approval: false } });

    await expect(runtime.listSessionSkills(enabled.id)).resolves.toEqual([
      expect.objectContaining({
        name: 'review',
        description: 'Review code changes',
        arguments: ['target'],
      }),
    ]);
    await expect(runtime.listSessionSkills(disabled.id)).resolves.toEqual([]);
    await runtime.close();
  });

  test('stores per-session maxIterations in runtime session metadata', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('ok')]),
      model: 'test-model',
      maxIterations: 3,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
    });
    const session = await runtime.createSession({ maxIterations: 7 });
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'hello');
    await waitForEvent(events, 'done');

    expect(runtime.getSession(session.id).maxIterations).toBe(7);
    await runtime.close();
  });

  test('default timeout budget can complete every Provider retry attempt', () => {
    const providerAttempts = 3;
    const retryDelayBudgetMs = 2_000;

    expect(DEFAULT_TURN_TIMEOUT_MS).toBeGreaterThan(
      providerAttempts * DEFAULT_MODEL_REQUEST_TIMEOUT_MS + retryDelayBudgetMs,
    );
  });

  test('settles a run with a typed timeout error when the Provider stream never responds', async () => {
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          await new Promise<void>(() => undefined);
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      turnTimeoutMs: 25,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'provider-timeout' });
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'do not stay working forever');
    const error = await waitForEvent(events, 'error', 2_500);
    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');

    expect(error).toMatchObject({ type: 'error', code: 'timeout' });
    expect(runtime.getSession(session.id)).toMatchObject({
      isRunning: false,
      runPhase: 'idle',
      sessionHealth: 'run_failed',
      acceptsPrompt: true,
    });
    await runtime.close();
  });

  test('recovers after two consecutive Provider request timeouts with fresh signals', async () => {
    let attempts = 0;
    let abortedSignals = 0;
    const runtime = new CortxRuntime({
      language: {
        stream: async function* (request: { abortSignal?: AbortSignal }) {
          attempts++;
          if (attempts <= 2) {
            await new Promise<void>((_resolve, reject) => {
              request.abortSignal?.addEventListener(
                'abort',
                () => {
                  abortedSignals++;
                  reject(request.abortSignal?.reason);
                },
                { once: true },
              );
            });
          }
          yield* textParts('recovered');
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      modelRequestTimeoutMs: 10,
      turnTimeoutMs: 4_000,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'provider-request-retry' });
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'recover the Provider request');
    await waitForEvent(events, 'done', 4_000);

    expect(attempts).toBe(3);
    expect(abortedSignals).toBe(2);
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(runtime.getSession(session.id)).toMatchObject({
      isRunning: false,
      runPhase: 'idle',
      sessionHealth: 'healthy',
      acceptsPrompt: true,
    });
    await runtime.close();
  });

  test('settles a rejected Provider run instead of leaving the Session running', async () => {
    const runtime = new CortxRuntime({
      language: {
        stream: async function* () {
          throw Object.assign(new Error('Provider rejected the request'), { status: 503 });
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      turnTimeoutMs: 100,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'provider-rejection' });
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'surface the Provider failure');
    const error = await waitForEvent(events, 'error', 2_500);
    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');

    expect(error).toMatchObject({ type: 'error', code: 'timeout' });
    expect(runtime.getSession(session.id)).toMatchObject({
      isRunning: false,
      runPhase: 'idle',
      sessionHealth: 'run_failed',
    });
    await runtime.close();
  });

  test('restores an unmetered context without billing it or reusing a previous measurement', async () => {
    const store = new FileDurableRunStore(join(tmpDir, 'runtime-store'));
    const unmetered = textParts('answer');
    unmetered[3] = { type: 'finish', finishReason: 'stop',
      usage: { inputTokens: { total: undefined }, outputTokens: { total: undefined } } } as LanguageStreamPart;
    const options = {
      language: mockLanguage([unmetered, textParts('measured'), unmetered]),
      model: 'test-model', defaultWorkingDirectory: tmpDir, allowedWorkspaceRoots: [tmpDir],
      durableStore: store, toolMode: 'none' as const,
      capabilities: { skills: false, subAgents: false, approval: false },
    };
    const runtime = new CortxRuntime(options);
    const { id } = await runtime.createSession();
    const prompt = async () => {
      await runtime.prompt(id, 'hello');
      await waitFor(() => runtime.getSession(id).runPhase === 'idle');
      return runtime.getSession(id);
    };
    const first = await prompt();
    expect(first.usage).toBeUndefined();
    expect(first.contextUsage?.usedTokens).toBeGreaterThan(0);
    expect(first.contextUsage?.usedSource).toBe('runtime_estimate');
    expect(first.contextUsage?.windowTokens).toBeUndefined();
    const measured = await prompt();
    expect(measured.usage?.context).toMatchObject({ usedTokens: 1, usedSource: 'provider' });
    expect(measured.contextUsage).toBeUndefined();
    const last = await prompt();
    expect(last.usage?.inputTokens).toBe(1);
    expect(last.contextUsage?.usedSource).toBe('runtime_estimate');
    expect(last.contextUsage?.requestInputTokens).toBeUndefined();
    expect(runtime.getEventEnvelopeHistory(id).at(-1)?.event).toMatchObject({
      type: 'done', context: { usedSource: 'runtime_estimate' },
    });
    await runtime.close();

    // Old journals had neither usage nor a standalone context on unmetered turns.
    const list = store.listEventEnvelopes.bind(store);
    store.listEventEnvelopes = async sessionId => (await list(sessionId)).map(record => {
      if (record.event.type === 'done') delete record.event.context;
      return record;
    });
    const restored = new CortxRuntime({ ...options, models: [{ id: 'test-model', limits: { context: 8000 } }] });
    await restored.restoreDurableSessions();
    const info = restored.getSession(id);
    expect(info.usage?.inputTokens).toBe(1);
    expect(info.contextUsage).toMatchObject({ usedSource: 'runtime_estimate', windowTokens: 8000 });
    expect(info.contextUsage?.usedTokens).toBeGreaterThan(0);
    await restored.close();
  });

  test('enriches done events with runtime context usage facts', async () => {
    const skillDir = join(tmpDir, '.cortx', 'skills', 'review');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: review\ndescription: Review code changes\n---\nUse severity ordered findings.',
    );
    const runtime = new CortxRuntime({
      language: mockLanguage([
        [
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'ok' },
          { type: 'text-end', id: 't1' },
          {
            type: 'finish',
            finishReason: 'stop',
            usage: {
              inputTokens: { total: 1000, noCache: 700, cacheRead: 200, cacheWrite: 100 },
              outputTokens: { total: 50, reasoning: 10 },
            },
          },
        ] as LanguageStreamPart[],
      ]),
      model: 'test-model',
      system: 'You are Cortx.',
      contextWindowTokens: 2000,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: true, subAgents: false, approval: false },
    });
    const session = await runtime.createSession();
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'hello');
    const done = (await waitForEvent(events, 'done')) as Extract<AgentEvent, { type: 'done' }>;

    expect(done.usage).toMatchObject({
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadTokens: 200,
      cacheCreationTokens: 100,
      reasoningTokens: 10,
    });
    expect(done.usage?.context).toMatchObject({
      usedTokens: 1000,
      requestInputTokens: 1000,
      requestOutputTokens: 50,
      requestNoCacheInputTokens: 700,
      requestCacheReadTokens: 200,
      requestCacheCreationTokens: 100,
      windowTokens: 2000,
      windowSource: 'configured',
      percentUsed: 50,
      cacheHitRate: 20,
      model: 'test-model',
    });
    expect(done.usage?.context?.breakdown.map((row) => row.key)).toEqual([
      'messages',
      'tools',
      'skills',
      'system_prompt',
      'other',
    ]);
    expect(done.usage?.context?.breakdown.find((row) => row.key === 'skills')?.count).toBe(1);
    expect(runtime.getSession(session.id).contextWindowTokens).toBe(2000);
    await runtime.close();
  });

  test('a zero prompt reported by the provider wins over a nonempty estimated breakdown', async () => {
    const parts = textParts('response');
    parts[3] = { type: 'finish', finishReason: 'stop',
      usage: { inputTokens: { total: 0 }, outputTokens: { total: 1 } } } as LanguageStreamPart;
    const runtime = new CortxRuntime({
      language: mockLanguage([parts]), model: 'default',
      getModelCatalog: () => [{ id: 'default', model: { limits: { context: 5000 } } },
        { id: 'other', model: { limits: { context: 12000 } } }],
      defaultWorkingDirectory: tmpDir, allowedWorkspaceRoots: [tmpDir], toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const { id } = await runtime.createSession({ model: 'other' });
    await runtime.prompt(id, 'hello');
    await waitFor(() => runtime.getSession(id).runPhase === 'idle');
    expect(runtime.getSession(id).usage?.context).toMatchObject({
      usedTokens: 0, usedSource: 'provider', requestInputTokens: 0, percentUsed: 0, windowTokens: 12000,
    });
    await runtime.close();
  });

  test('counts provider cache-read input toward context window usage', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([
        [
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'ok' },
          { type: 'text-end', id: 't1' },
          {
            type: 'finish',
            finishReason: 'stop',
            usage: {
              inputTokens: { total: 398, cacheRead: 1472 },
              outputTokens: { total: 133 },
            },
          },
        ] as LanguageStreamPart[],
      ]),
      model: 'test-model',
      contextWindowTokens: 128_000,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession();
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'hello');
    const done = (await waitForEvent(events, 'done')) as Extract<AgentEvent, { type: 'done' }>;

    expect(done.usage?.context).toMatchObject({
      usedTokens: 1870,
      requestInputTokens: 398,
      requestOutputTokens: 133,
      requestCacheReadTokens: 1472,
      windowTokens: 128_000,
      cacheHitRate: 78.71657754010695,
    });
    expect(done.usage?.context?.percentUsed).toBeCloseTo(1.4609375);
    await runtime.close();
  });

  test('updates the current session model and reasoning effort before the next run', async () => {
    const requests: Array<{ model?: string; reasoning?: unknown }> = [];
    const runtime = new CortxRuntime({
      language: {
        stream: async function* (request: { model?: string; reasoning?: unknown }) {
          requests.push(request);
          yield {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          } as LanguageStreamPart;
        },
      } as unknown as LanguageClient,
      model: 'small',
      models: [
        { id: 'small', name: 'Small', limits: { context: 1000, output: 100 } },
        { id: 'large', name: 'Large', limits: { context: 2000, output: 200 }, capabilities: { reasoning: true } },
      ],
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession();
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    expect(session.contextWindowTokens).toBe(1000);
    const updated = await runtime.updateSession(session.id, { model: 'large', reasoningEffort: 'high' });
    expect(updated).toMatchObject({
      id: session.id,
      model: 'large',
      reasoningEffort: 'high',
      contextWindowTokens: 2000,
      contextWindowSource: 'model_metadata',
    });

    await runtime.prompt(session.id, 'hello');
    await waitForEvent(events, 'done');
    expect(requests.at(-1)).toMatchObject({
      model: 'large',
      reasoning: { enabled: true, effort: 'high' },
    });
    await runtime.close();
  });

  test('keeps measured input separate from a larger estimated breakdown', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([
        [
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'ok' },
          { type: 'text-end', id: 't1' },
          {
            type: 'finish',
            finishReason: 'stop',
            usage: {
              inputTokens: { total: 1, cacheRead: 9 },
              outputTokens: { total: 2 },
            },
          },
        ] as LanguageStreamPart[],
      ]),
      model: 'test-model',
      system: 'You are Cortx. '.repeat(200),
      contextWindowTokens: 128_000,
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession();
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'hello');
    const done = (await waitForEvent(events, 'done')) as Extract<AgentEvent, { type: 'done' }>;
    const context = done.usage?.context;
    const breakdownTotal = context?.breakdown.reduce((total, row) => total + row.tokens, 0) ?? 0;

    expect(breakdownTotal).toBeGreaterThan(10);
    expect(context?.usedTokens).toBe(10);
    expect(context?.usedSource).toBe('provider');
    expect(context?.cacheHitRate).toBe(90);
    await runtime.close();
  });

  test('creates independent sessions and replays bounded event history', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('one'), textParts('two')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      maxEventsPerSession: 2,
      toolMode: 'none',
    });
    const a = await runtime.createSession({ id: 'a' });
    const b = await runtime.createSession({ id: 'b' });
    const liveA: AgentEvent[] = [];
    runtime.subscribe(a.id, (event) => liveA.push(event));

    expect(a.id).not.toBe(b.id);
    await runtime.prompt(a.id, 'hello a');
    await runtime.prompt(b.id, 'hello b');
    await waitForEvent(liveA, 'done');
    const settleDeadline = Date.now() + 1_000;
    while ((runtime.getSession(a.id).isRunning || runtime.getSession(b.id).isRunning) && Date.now() < settleDeadline) {
      await Bun.sleep(5);
    }

    expect(runtime.getEventHistory(a.id).length).toBeLessThanOrEqual(2);
    expect(runtime.getEventHistory(b.id).length).toBeLessThanOrEqual(2);
    expect(runtime.getSession(a.id).isRunning).toBe(false);
    expect(runtime.getSession(b.id).isRunning).toBe(false);

    const replayed: AgentEvent[] = [];
    runtime.subscribe(a.id, (event) => replayed.push(event));
    expect(replayed.map((event) => event.type)).toEqual(runtime.getEventHistory(a.id).map((event) => event.type));
    await runtime.close();
  });

  test('isolates replay subscriber errors for event and envelope subscriptions', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('replay me')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'replay-session' });
    const live: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => live.push(event));
    await runtime.prompt(session.id, 'hello');
    await waitForEvent(live, 'done');

    let replayCalls = 0;
    const replayed: AgentEvent['type'][] = [];
    runtime.subscribe(session.id, (event) => {
      replayCalls++;
      if (replayCalls === 1) throw new Error('boom');
      replayed.push(event.type);
    });

    let envelopeReplayCalls = 0;
    const replayedEnvelopes: AgentEvent['type'][] = [];
    runtime.subscribeEnvelopes(session.id, (event) => {
      envelopeReplayCalls++;
      if (envelopeReplayCalls === 1) throw new Error('boom');
      replayedEnvelopes.push(event.event.type);
    });

    expect(replayCalls).toBe(runtime.getEventHistory(session.id).length);
    expect(replayed).toContain('done');
    expect(envelopeReplayCalls).toBe(runtime.getEventEnvelopeHistory(session.id).length);
    expect(replayedEnvelopes).toContain('done');

    const liveAfterReplay: AgentEvent[] = [];
    runtime.subscribe(session.id, async () => {
      throw new Error('async boom');
    }, { replay: false });
    runtime.subscribe(session.id, (event) => liveAfterReplay.push(event), { replay: false });
    await runtime.prompt(session.id, 'again');
    await waitForEvent(liveAfterReplay, 'done');

    await runtime.close();
  });

  test('records runtime event envelopes with stable identity and bounded history', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('enveloped')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      maxEventsPerSession: 3,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'envelope-session' });
    const live: RuntimeAgentEventEnvelope[] = [];
    runtime.subscribeEnvelopes(session.id, (event) => live.push(event));

    await runtime.prompt(session.id, 'hello');
    await waitForEnvelope(live, 'done');

    const history = runtime.getEventEnvelopeHistory(session.id);
    expect(history.length).toBeLessThanOrEqual(3);
    expect(history.at(-1)).toMatchObject({
      sessionId: 'envelope-session',
      runId: 1,
      event: { type: 'done' },
    });
    expect(history.every((event) => typeof event.timestamp === 'number' && event.timestamp > 0)).toBe(true);
    expect(history.map((event) => event.sequence)).toEqual(
      [...history].map((event) => event.sequence).sort((a, b) => a - b),
    );
    expect(runtime.getSession(session.id).eventRetention).toEqual({
      oldestAvailableSequence: history[0]?.sequence,
      lastAvailableSequence: history.at(-1)?.sequence,
    });

    const replayed: RuntimeAgentEventEnvelope[] = [];
    runtime.subscribeEnvelopes(session.id, (event) => replayed.push(event));
    expect(replayed.map((event) => event.sequence)).toEqual(history.map((event) => event.sequence));
    await runtime.close();
  });

  test('keeps transient stream frames out of durable event sequence', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('streamed')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'stream-frame-session' });
    const stream: RuntimeAgentStreamEnvelope[] = [];
    runtime.subscribeStream(session.id, (event) => stream.push(event), { replay: false });

    await runtime.prompt(session.id, 'hello');
    const deadline = Date.now() + 1_000;
    while (!stream.some((item) => 'sequence' in item && item.event.type === 'done') && Date.now() < deadline) {
      await Bun.sleep(5);
    }

    const frames = stream.filter((item) => 'offset' in item);
    const durable = runtime.getEventEnvelopeHistory(session.id);
    expect(frames).toMatchObject([{ kind: 'frame', offset: 1, runId: 1, event: { type: 'text_delta' } }]);
    expect(frames[0]?.afterSequence).toBe(durable.find(item => item.event.type === 'turn_start')?.sequence);
    expect(durable.some((item) => item.event.type === 'text_delta')).toBe(false);
    expect(durable.map((item) => item.sequence)).toEqual(durable.map((_, index) => index + 1));
    await runtime.close();
  });

  test('enforces max sessions only for currently running sessions', async () => {
    const runtime = new CortxRuntime({
      language: delayedLanguage(120),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      maxSessions: 1,
      toolMode: 'none',
    });
    const one = await runtime.createSession({ id: 'one' });
    const two = await runtime.createSession({ id: 'two' });
    const oneEvents: AgentEvent[] = [];
    const twoEvents: AgentEvent[] = [];
    runtime.subscribe(one.id, (event) => oneEvents.push(event));
    runtime.subscribe(two.id, (event) => twoEvents.push(event));

    await runtime.prompt(one.id, 'first');
    await expect(runtime.prompt(two.id, 'second')).rejects.toMatchObject({
      kind: 'capacity_exceeded',
      status: 429,
    });
    expect(runtime.getSession(two.id).isRunning).toBe(false);

    await waitForEvent(oneEvents, 'done');
    await runtime.prompt(two.id, 'second');
    await waitForEvent(twoEvents, 'done');
    await runtime.close();
  });

  test('abort waits for the active run before clearing the running gate', async () => {
    const runtime = new CortxRuntime({
      language: delayedLanguage(200),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
    });
    const session = await runtime.createSession();
    await runtime.prompt(session.id, 'first');
    expect(runtime.getSession(session.id).isRunning).toBe(true);
    const abortPromise = runtime.abort(session.id);
    expect(runtime.getSession(session.id).isRunning).toBe(true);
    await expect(runtime.prompt(session.id, 'too soon')).rejects.toMatchObject({ kind: 'session_busy' });
    await abortPromise;
    expect(runtime.getSession(session.id).isRunning).toBe(false);
    await runtime.prompt(session.id, 'second');
    await runtime.close();
  });

  test('abort records a terminal event and excludes the stopped turn from the next Provider request', async () => {
    const seenMessages: LanguageMessage[][] = [];
    let attempt = 0;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const runtime = new CortxRuntime({
      language: {
        stream: async function* (request: { messages: LanguageMessage[]; abortSignal?: AbortSignal }) {
          seenMessages.push(structuredClone(request.messages));
          attempt++;
          if (attempt === 1) {
            started();
            await new Promise<void>((_resolve, reject) => {
              request.abortSignal?.addEventListener('abort', () => reject(request.abortSignal?.reason), { once: true });
            });
          }
          yield* textParts('fresh reply');
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'abort-message-rollback' });

    await runtime.prompt(session.id, 'discard this prompt');
    await firstStarted;
    await runtime.abort(session.id);

    expect(runtime.getEventHistory(session.id).at(-1)).toMatchObject({ type: 'error', code: 'user_abort' });
    expect(runtime.getLocalState(session.id).getMessages()).toEqual([]);

    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event), { replay: false });
    await runtime.prompt(session.id, 'fresh prompt');
    await waitForEvent(events, 'done');

    expect(seenMessages[1]).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'fresh prompt' }] },
    ]);
    await runtime.close();
  });

  test('orders follow-up admission against abort and clears every unconsumed input', async () => {
    const runtime = new CortxRuntime({
      language: delayedLanguage(200),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'follow-up-abort-race' });
    await runtime.prompt(session.id, 'start');

    const admitted = runtime.followUp(session.id, 'accepted before abort', 'input:before-abort');
    const aborting = runtime.abort(session.id);
    await admitted;
    await aborting;
    expect(runtime.getSession(session.id).queuedInputs).toEqual([]);

    await runtime.prompt(session.id, 'start again');
    const abortFirst = runtime.abort(session.id);
    await expect(runtime.followUp(session.id, 'too late', 'input:after-abort')).rejects.toMatchObject({
      kind: 'invalid_request',
    });
    await abortFirst;
    expect(runtime.getSession(session.id).queuedInputs).toEqual([]);
    await runtime.close();
  });

  test('runtime projects the active run until coordinator settlement finishes', async () => {
    const runtime = new CortxRuntime({
      language: delayedLanguage(20),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'tracked-run' });
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'track this run');
    expect(runtime.getSession(session.id)).toMatchObject({ runPhase: 'running', isRunning: true });
    await waitForEvent(events, 'done');
    await waitFor(() => runtime.getSession(session.id).runPhase === 'idle');

    expect(runtime.getSession(session.id)).toMatchObject({ runPhase: 'idle', isRunning: false });
    await runtime.close();
  });

  test('keeps an active run alive beyond the session idle timeout and collects it after settlement', async () => {
    const runtime = new CortxRuntime({
      language: delayedLanguage(80),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      idleTimeoutMs: 20,
      toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'long-active-run' });

    await runtime.prompt(session.id, 'stay alive');
    await Bun.sleep(45);
    expect(runtime.getSession(session.id)).toMatchObject({ isRunning: true, runPhase: 'running' });

    await waitFor(() => {
      try {
        runtime.getSession(session.id);
        return false;
      } catch (error) {
        return error instanceof RuntimeError && error.kind === 'session_not_found';
      }
    }, 500);
    await runtime.close();
  });

  test('deleteSession prevents delayed durable writes from resurrecting deleted sessions', async () => {
    const durableStore = new DelayedRuntimeSessionStore();
    const runtime = new CortxRuntime({
      language: delayedLanguage(100),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore,
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'delete-race' });
    durableStore.delayRuntimeSessionSaves();

    const prompting = runtime.prompt(session.id, 'delete me');
    await durableStore.waitForBlockedRuntimeSave();
    const deleting = runtime.deleteSession(session.id);
    await expect(runtime.prompt(session.id, 'must not enter behind delete')).rejects.toThrow(/closed/i);
    durableStore.releaseRuntimeSessionSaves();
    await prompting;
    await deleting;
    expect(durableStore.listRuntimeSessions()).toEqual([]);
    await durableStore.waitForRuntimeSavesToDrain();
    expect(durableStore.listRuntimeSessions()).toEqual([]);
    await expect(runtime.restoreDurableSessions()).resolves.toEqual([]);
    await runtime.close();
  });

  test('does not publish a session when its initial durable snapshot fails', async () => {
    const durableStore = new DelayedRuntimeSessionStore();
    durableStore.failNextRuntimeSessionSave();
    const runtime = new CortxRuntime({
      language: delayedLanguage(1),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore,
      capabilities: { skills: false, subAgents: false, approval: false },
    });

    await expect(runtime.createSession({ id: 'failed-initial-snapshot' })).rejects.toThrow(
      'initial runtime snapshot failed',
    );
    expect(runtime.listSessions()).toEqual([]);
    expect(runtime.getSessionSummaryBaseline().sessions).toEqual([]);
    expect(durableStore.listRuntimeSessions()).toEqual([]);
    await runtime.close();
  });

  test('does not publish durable events before the journal commit succeeds', async () => {
    const durableStore = new DelayedRuntimeSessionStore();
    const runtime = new CortxRuntime({
      language: delayedLanguage(1),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore,
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await runtime.createSession({ id: 'failed-event-commit' });
    const published: RuntimeAgentEventEnvelope[] = [];
    const stream: Array<RuntimeAgentEventEnvelope | { kind: 'frame' }> = [];
    runtime.subscribeEnvelopes(session.id, (event) => published.push(event), { replay: false });
    runtime.subscribeStream(session.id, (event) => stream.push(event), { replay: false });
    durableStore.failNextEventEnvelopeSave();

    await expect(runtime.prompt(session.id, 'must stay private')).rejects.toThrow(
      'Failed to persist run admission for session "failed-event-commit"',
    );

    expect(published).toEqual([]);
    expect(stream.some((event) => 'sequence' in event)).toBe(false);
    expect(runtime.getSession(session.id).sessionHealth).toBe('durability_failed');
    await expect(runtime.prompt(session.id, 'later mutation')).rejects.toMatchObject({ kind: 'runtime_failure' });
    await runtime.close();
  });

  test('routes steer, follow-up and resume through the hosted controller', async () => {
    const runtime = new CortxRuntime({
      language: delayedLanguage(100),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
    });
    const session = await runtime.createSession();
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'start');
    expect(events[0]).toMatchObject({ type: 'session_lifecycle', phase: 'created' });
    expect(events[1]).toMatchObject({ type: 'user_message', message: 'start', source: 'prompt' });
    expect(runtime.getEventEnvelopeHistory(session.id)[1]).toMatchObject({
      runId: 1,
      event: { type: 'user_message', message: 'start', source: 'prompt' },
    });
    await runtime.steer(session.id, 'use this instead');
    await runtime.followUp(session.id, 'then continue');
    expect(events.find((event) => event.type === 'user_message' && event.message === 'then continue')).toBeUndefined();
    expect(runtime.getSession(session.id).promptHistory).toEqual(['start']);
    expect(runtime.getSession(session.id).isRunning).toBe(true);
    await expect(runtime.prompt(session.id, 'parallel')).rejects.toMatchObject({ kind: 'session_busy' });
    expect(await runtime.answer(session.id, 'question-1', 'yes')).toBe(false);
    expect(events.filter((event) => event.type === 'user_answer')).toHaveLength(0);
    expect(events.map((event) => event.type)).not.toContain('user_response');
    await runtime.abort(session.id);
    await expect(runtime.resume(session.id)).rejects.toMatchObject({ kind: 'conflict', status: 409 });
    await runtime.close();
  });

  test('updates current session controls without replacing the session or history', async () => {
    const seenToolNames: string[][] = [];
    const seenMessages: LanguageMessage[][] = [];
    const runtime = new CortxRuntime({
      language: {
        stream: async function* (request: { tools?: Array<{ name: string }>; messages: LanguageMessage[] }) {
          seenToolNames.push((request.tools ?? []).map((tool) => tool.name));
          seenMessages.push(request.messages);
          yield {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      projectDomain: await createWorkspaceToolRegistry(),
      toolMode: 'none',
      approvalMode: 'interactive',
      capabilities: { skills: false, subAgents: false, approval: true },
    });
    const session = await runtime.createSession({ id: 'controls-session', approvalMode: 'full-access' });
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'first');
    await waitForEvent(events, 'done');
    expect(runtime.getSession(session.id)).toMatchObject({
      id: 'controls-session',
      approvalMode: 'full-access',
      capabilities: { approval: false },
    });
    expect(seenToolNames[0]).not.toContain('read');

    events.length = 0;
    const updated = await runtime.updateSession(session.id, {
      toolMode: 'read-only',
      approvalMode: 'interactive',
    });
    expect(updated).toMatchObject({
      id: 'controls-session',
      toolMode: 'read-only',
      approvalMode: 'interactive',
      capabilities: { approval: true },
    });

    await runtime.prompt(session.id, 'second');
    await waitForEvent(events, 'done');

    expect(runtime.listSessions().map((item) => item.id)).toEqual(['controls-session']);
    expect(seenToolNames[1]).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'ls']));
    expect(seenToolNames[1]).not.toContain('write');
    expect(JSON.stringify(seenMessages[1])).toContain('first');
    await runtime.close();
  });

  test('restores session request tools from durable snapshots when the store preserves tool functions', async () => {
    const durableStore = new DelayedRuntimeSessionStore();
    const seenToolNames: string[][] = [];
    const customTool: Tool = {
      name: 'custom_tool',
      description: 'Custom tool',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ success: true, output: 'ok' }),
    };
    const firstRuntime = new CortxRuntime({
      language: mockLanguage([textParts('first')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore,
    });
    const session = await firstRuntime.createSession({ tools: [customTool] });

    const restoredRuntime = new CortxRuntime({
      language: {
        stream: async function* (request: { tools?: Array<{ name: string }> }) {
          seenToolNames.push((request.tools ?? []).map((tool) => tool.name));
          yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
      durableStore,
    });

    await restoredRuntime.restoreDurableSessions({ autoResume: false });
    const events: AgentEvent[] = [];
    restoredRuntime.subscribe(session.id, (event) => events.push(event));
    await restoredRuntime.prompt(session.id, 'use restored tool definitions');
    await waitForEvent(events, 'done');

    expect(seenToolNames[0]).toContain('custom_tool');
    await firstRuntime.close();
    await restoredRuntime.close();
  });

  test('persists canonical contributions and the resolved tool profile across restore', async () => {
    const durableStore = new DelayedRuntimeSessionStore();
    const projectDomain = await createWorkspaceToolRegistry();
    const firstRuntime = new CortxRuntime({
      language: mockLanguage([textParts('first')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      projectDomain,
      durableStore,
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    const session = await firstRuntime.createSession({
      id: 'durable-plugin-session',
      toolMode: 'read-only',
      contributions: [{ use: '@cortx-ai/workspace-tools/grep', options: { workingDirectory: tmpDir } }],
    });
    const snapshot = durableStore.loadRuntimeSession(session.id);
    expect(snapshot).toMatchObject({
      toolProfile: '@cortx-ai/workspace-tools/read-only',
      contributions: [{ use: '@cortx-ai/workspace-tools/grep', options: { workingDirectory: tmpDir } }],
    });

    const restoredRuntime = new CortxRuntime({
      language: mockLanguage([textParts('restored')]),
      model: 'fallback',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      projectDomain,
      durableStore,
      capabilities: { skills: false, subAgents: false, approval: false },
    });
    await restoredRuntime.restoreDurableSessions();
    expect(restoredRuntime.getSession(session.id)).toMatchObject({
      toolMode: 'read-only',
      toolProfile: '@cortx-ai/workspace-tools/read-only',
    });
    expect(durableStore.loadRuntimeSession(session.id)?.contributions).toEqual(snapshot?.contributions);

    await firstRuntime.close();
    await restoredRuntime.close();
  });

  test('rejects session control updates during an active run', async () => {
    const seenToolNames: string[][] = [];
    const runtime = new CortxRuntime({
      language: {
        stream: async function* (request: { tools?: Array<{ name: string }> }) {
          seenToolNames.push((request.tools ?? []).map((tool) => tool.name));
          await new Promise((resolve) => setTimeout(resolve, 40));
          yield {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          };
        },
      } as unknown as LanguageClient,
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      projectDomain: await createWorkspaceToolRegistry(),
      toolMode: 'none',
      approvalMode: 'interactive',
      capabilities: { skills: false, subAgents: false, approval: true },
    });
    const session = await runtime.createSession();
    const events: AgentEvent[] = [];
    runtime.subscribe(session.id, (event) => events.push(event));

    await runtime.prompt(session.id, 'running');
    const started = Date.now();
    while (seenToolNames.length === 0 && Date.now() - started < 1_000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(seenToolNames.length).toBe(1);
    await expect(runtime.updateSession(session.id, { toolMode: 'read-only', approvalMode: 'full-access' })).rejects.toMatchObject({
      kind: 'session_busy',
      details: { runPhase: 'running' },
    });
    expect(seenToolNames[0]).not.toContain('read');

    await waitForEvent(events, 'done');
    events.length = 0;
    await runtime.prompt(session.id, 'next');
    await waitForEvent(events, 'done');

    expect(seenToolNames[1]).not.toContain('read');
    await runtime.close();
  });

  test('throws typed errors for missing sessions and invalid requests', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('ok')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
    });
    expect(() => runtime.getSession('missing')).toThrow(RuntimeError);
    const session = await runtime.createSession();
    await expect(runtime.prompt(session.id, '')).rejects.toMatchObject({ kind: 'invalid_request' });
    await runtime.close();
  });

  test('rejects invalid session tool and approval modes before mounting capabilities', async () => {
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('ok')]),
      model: 'test-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      toolMode: 'none',
    });

    await expect(runtime.createSession({ toolMode: 'everything' as never })).rejects.toMatchObject({
      kind: 'invalid_request',
      details: { toolMode: 'everything' },
    });
    await expect(runtime.createSession({ approvalMode: 'ask' as never })).rejects.toMatchObject({
      kind: 'invalid_request',
      details: { approvalMode: 'ask' },
    });
    const session = await runtime.createSession();
    await expect(runtime.updateSession(session.id, { toolMode: 'everything' as never })).rejects.toMatchObject({
      kind: 'invalid_request',
      details: { toolMode: 'everything' },
    });
    await expect(runtime.updateSession(session.id, { approvalMode: 'ask' as never })).rejects.toMatchObject({
      kind: 'invalid_request',
      details: { approvalMode: 'ask' },
    });
    await runtime.close();
  });

  test('keeps the current session host and configuration when a replacement candidate fails', async () => {
    const projectDomain = await createWorkspaceToolRegistry();
    const runtime = new CortxRuntime({
      language: mockLanguage([textParts('ok')]),
      model: 'stable-model',
      defaultWorkingDirectory: tmpDir,
      allowedWorkspaceRoots: [tmpDir],
      projectDomain,
      toolMode: 'none',
    });
    const created = await runtime.createSession({ id: 'candidate-failure' });

    await expect(
      runtime.updateSession(created.id, { toolMode: '@missing/workspace-profile/not-found' }),
    ).rejects.toMatchObject({ kind: 'invalid_request' });

    expect(runtime.getSession(created.id)).toMatchObject({ model: 'stable-model', toolMode: 'none' });
    const events: AgentEvent[] = [];
    runtime.subscribe(created.id, (event) => events.push(event), { replay: false });
    await runtime.prompt(created.id, 'still works');
    await waitForEvent(events, 'done');
    expect(events.some((event) => event.type === 'text' && event.content === 'ok')).toBe(true);
    await runtime.close();
  });
});
