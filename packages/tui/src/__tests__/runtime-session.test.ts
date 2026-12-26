import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@cortx-ai/sdk';
import { CortxRuntime } from '@cortx-ai/runtime';
import type { LanguageClient } from '@synax-ai/core';
import type { LanguageStreamPart } from '@synax-ai/sdk';
import { RemoteRuntimeClient } from '../remote-client.js';
import { createLocalRuntimeSession, createRemoteRuntimeSession } from '../runtime-session.js';
import { pendingQuestionRequest } from '@cortx-ai/client';
import { processEvent } from '../renderer.js';
import { TuiStore } from '../store.js';

let temporaryDirectory: string;

beforeEach(() => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'cortx-tui-runtime-session-'));
});

afterEach(() => {
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

function language(text = 'local result'): LanguageClient {
  const parts: LanguageStreamPart[] = [
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    {
      type: 'finish',
      finishReason: 'stop',
      usage: {
        inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, reasoning: undefined },
      },
    },
  ];
  return {
    stream: async function* () { for (const part of parts) yield part; },
  } as unknown as LanguageClient;
}

function createRuntime(): CortxRuntime {
  return new CortxRuntime({
    language: language(),
    model: 'default',
    maxIterations: 9,
    defaultWorkingDirectory: temporaryDirectory,
    allowedWorkspaceRoots: [temporaryDirectory],
    toolMode: 'none',
    approvalMode: 'interactive',
  });
}

async function waitForEvent(events: AgentEvent[], type: AgentEvent['type']): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (events.some((event) => event.type === type)) return;
    await Bun.sleep(5);
  }
  throw new Error(`Timed out waiting for ${type}`);
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

function runtimeSession(id: string, workingDirectory = '/remote/repo') {
  return {
    id,
    createdAt: 1,
    lastActivityAt: id === 'sess_b' ? 3 : 2,
    workingDirectory,
    model: 'default',
    toolMode: 'none',
    approvalMode: 'interactive',
    capabilities: { skills: true, subAgents: true, approval: true },
    isRunning: false,
    eventCount: 0,
    runtimeIncarnation: 'fixture',
    projectionAsOfSequence: 0,
    pendingRequests: [],
  };
}

function sseResponse(event: AgentEvent): Response {
  const envelope = {
    sequence: 1,
    timestamp: 1,
    sessionId: 'sess_remote',
    runId: 1,
    event,
  };
  return new Response(`data: ${JSON.stringify({ type: 'durable-event', envelope })}\n\ndata: ${JSON.stringify({ type: 'replay-complete', lastSequence: 1, runtimeIncarnation: 'fixture' })}\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('TUI runtime session adapters', () => {
  test('local displayed approval carries its occurrence and cannot authorize a later reused tool ID', async () => {
    let calls = 0;
    let writes = 0;
    const runtime = new CortxRuntime({
      language: { stream: async function* () {
        if (calls++ % 2 === 0) {
          yield { type: 'tool-input-start', id: 'reused', toolName: 'writeFile' };
          yield { type: 'tool-input-delta', id: 'reused', delta: '{}' };
          yield { type: 'tool-input-end', id: 'reused' };
          yield { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
        } else {
          for await (const part of language().stream({} as never)) yield part;
        }
      } } as unknown as LanguageClient,
      model: 'default', toolMode: 'none', approvalMode: 'interactive',
      defaultWorkingDirectory: temporaryDirectory, allowedWorkspaceRoots: [temporaryDirectory],
      tools: [{ name: 'writeFile', sideEffects: 'write', inputSchema: {}, execute: async () => {
        writes++;
        return { success: true, output: 'written' };
      } }],
    });
    const session = await createLocalRuntimeSession({ runtime });
    const store = new TuiStore();
    store.reset(session.getInfo().id);
    session.subscribe((event, origin) => processEvent(event, store, undefined, origin));
    try {
      await session.prompt('first');
      await waitUntil(() => store.getState().pendingQuestion !== null);
      const original = pendingQuestionRequest(store.getState().pendingQuestion!);
      expect(original).toEqual(session.getInfo().pendingInteraction!);
      await session.followUp('Never an approval');
      const inputId = (await session.inspectInputs!()).queuedInputs[0]!.inputId;
      await session.inspectInputs!({ action: 'steer', inputId });
      expect((await session.inspectInputs!({ action: 'cancel', inputId })).inputReceipts?.[0]?.delivery).toBe('cancelled');
      expect(session.getInfo().pendingInteraction).toEqual(original);
      expect(writes).toBe(0);
      await session.answerUser('reused', 'yes', original);
      await waitUntil(() => !session.getInfo().isRunning);
      expect(writes).toBe(1);
      await session.prompt('second');
      await waitUntil(() => store.getState().pendingQuestion !== null);
      const current = pendingQuestionRequest(store.getState().pendingQuestion!);
      expect(current).toEqual(session.getInfo().pendingInteraction!);
      expect(current.runId).not.toBe(original.runId);
      await expect(session.answerUser('reused', 'yes', original)).rejects.toMatchObject({ kind: 'conflict' });
      expect(writes).toBe(1);
      expect(store.getState().status).toBe('awaiting_user');
      await session.answerUser('reused', 'no', current);
      await waitUntil(() => !session.getInfo().isRunning);
      expect(writes).toBe(1);
    } finally { await session.close(); await runtime.close(); store.dispose(); }
  });

  test('remote event-to-display-to-answer preserves the original request, including legacy duplicate events', async () => {
    const request = { requestId: 'approve', kind: 'tool_approval' as const, prompt: 'Write?', allowedResponses: ['yes', 'no'],
      context: { toolName: 'writeFile', sideEffects: 'write' as const, inputPreview: '{"path":"a"}' } };
    const expected = { ...request, kind: 'approval' as const, runId: 7, runtimeIncarnation: 'fixture', createdAt: 25 };
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const answers: unknown[] = [];
    const client = new RemoteRuntimeClient({ baseUrl: 'https://server.test', apiKey: 'key', fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/events/history')) return jsonResponse({ runtimeIncarnation: 'fixture', events: [], retention: { oldestAvailableSequence: null, lastAvailableSequence: 0 } });
      if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) {
        stream = controller;
        controller.enqueue(new TextEncoder().encode('data: {"type":"replay-complete","lastSequence":0,"runtimeIncarnation":"fixture"}\n\n'));
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
      if (path.endsWith('/answer')) { answers.push(JSON.parse(String(init?.body))); return jsonResponse({ ok: true }); }
      return jsonResponse({ session: runtimeSession('sess_remote') });
    } });
    const session = await createRemoteRuntimeSession({ client, sessionId: 'sess_remote' });
    const store = new TuiStore();
    store.reset('sess_remote');
    let ready = false;
    session.subscribe((event, origin) => processEvent(event, store, undefined, origin), { onReplayComplete: () => { ready = true; } });
    try {
      await waitUntil(() => ready);
      const events: AgentEvent[] = [{ type: 'user_request', request }, { type: 'user_question', toolCallId: 'approve', question: 'Write?' }];
      for (const [index, event] of events.entries()) stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'durable-event', envelope: {
        sequence: index + 1, timestamp: 25 + index, runId: 7, sessionId: 'sess_remote', event,
      } })}\n\n`));
      await waitUntil(() => store.getState().pendingQuestion !== null);
      // Let the paired legacy event arrive too: its timestamp must not replace the request occurrence.
      await Bun.sleep(10);
      const displayed = pendingQuestionRequest(store.getState().pendingQuestion!);
      expect(displayed).toEqual(expected);
      await session.answerUser('approve', 'yes', displayed);
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({ toolCallId: 'approve', response: 'yes', expectedRequest: expected });
    } finally { await session.close(); await client.close(); store.dispose(); }
  });

  test('remote pending uses authoritative replay snapshot, ignores stale pending history and accepts newer live tail', async () => {
    const request = (id: string) => ({ requestId: id, kind: 'interaction' as const, prompt: id, interaction: { kind: 'confirm' as const, prompt: id }, context: { sessionId: 'sess_remote' } });
    const frame = (sequence: number, event: AgentEvent) => ({ sequence, timestamp: sequence, sessionId: 'sess_remote', runId: 1, event });
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false; let replays = 0;
    const events: AgentEvent[] = [];
    const client = new RemoteRuntimeClient({ baseUrl: 'https://server.test', apiKey: 'key', fetch: async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/events/history')) return jsonResponse({ runtimeIncarnation: 'fixture', events: [frame(1, { type: 'user_request', request: request('old') })], retention: { oldestAvailableSequence: 1, lastAvailableSequence: 1 } });
      if (url.pathname.endsWith('/events')) {
        expect(url.searchParams.get('interaction')).toBe('finite-v1');
        return new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'replay-complete', lastSequence: 1, runtimeIncarnation: 'fixture' })}\n\n`)); }, cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return jsonResponse({ session: { ...runtimeSession('sess_remote'), projectionAsOfSequence: 2, pendingRequests: [request('current')] } });
    } });
    const session = await createRemoteRuntimeSession({ client, sessionId: 'sess_remote' });
    const pending: string[][] = [];
    const subscription = session.subscribe(event => events.push(event), { onReplayComplete: fresh => { pending.push(fresh.pendingRequests?.map(item => item.requestId) ?? []); replays++; } });
    try {
      await waitUntil(() => replays === 1);
      expect(events).toEqual([]);
      expect(pending).toEqual([['current']]);
      for (const envelope of [frame(2, { type: 'user_question', toolCallId: 'covered', question: 'Already covered by snapshot' }), frame(3, { type: 'interaction_result', requestId: 'current', result: { status: 'cancelled' } }), frame(4, { type: 'user_request', request: request('new') })]) stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'durable-event', envelope })}\n\n`));
      await waitUntil(() => events.length >= 2);
      expect(events.map(event => event.type)).toEqual(['interaction_result', 'user_request']);
      await subscription.close(); expect(cancelled).toBe(true);
    } finally { await session.close(); await client.close(); }
  });

  test('closing remote adapter during initial history fetch aborts its pending connection', async () => {
    let restoring = false; let aborted = false;
    const client = new RemoteRuntimeClient({ baseUrl: 'https://server.test', apiKey: 'fixture-key', fetch: async (input, init) => {
      if (String(input).includes('/events/history')) { restoring = true; return new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal!.reason); }, { once: true }); }); }
      return jsonResponse({ session: runtimeSession('sess_remote') });
    } });
    const session = await createRemoteRuntimeSession({ client, sessionId: 'sess_remote' });
    session.subscribe(() => { throw new Error('Detached callback must not run'); });
    await waitUntil(() => restoring); await session.close(); expect(aborted).toBe(true); await client.close();
  });
  test('local Plugin update preserves canonical sources beneath an allowed workspace alias', async () => {
    const workspace = join(temporaryDirectory, 'workspace');
    const alias = join(temporaryDirectory, 'alias');
    const source = join(workspace, 'ops');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'plugin.json'), '{"name":"ops","version":"1"}');
    symlinkSync(workspace, alias);
    const runtime = createRuntime();
    const session = await createLocalRuntimeSession({ runtime, create: { workingDirectory: alias } });
    try {
      await session.installAgentPlugin(join(alias, 'ops'));
      writeFileSync(join(source, 'plugin.json'), '{"name":"ops","version":"2"}');
      expect(await session.updateAgentPlugin('ops')).toMatchObject({ version: '2', status: 'available' });
      await expect(session.installAgentPlugin(temporaryDirectory)).rejects.toThrow('outside');
    } finally { await session.close(); await runtime.close(); }
  });
  test('local adapter borrows Runtime and closes only its subscriptions', async () => {
    const runtime = createRuntime();
    const session = await createLocalRuntimeSession({
      runtime,
      create: { workingDirectory: temporaryDirectory, model: 'default', toolMode: 'none' },
    });
    const events: AgentEvent[] = [];
    const subscription = session.subscribe((event) => events.push(event));

    await session.prompt('hello');
    await waitForEvent(events, 'done');
    expect(events.map((event) => event.type)).toContain('text_delta');
    expect(session.getInfo()).toMatchObject({ workingDirectory: temporaryDirectory, model: 'default' });

    const [preview] = await session.forkPreviews!();
    expect(preview.prompt).toBe('hello');
    const forkId = await session.forkAt!(preview);
    expect(forkId).not.toBe(session.getInfo().id);
    expect(runtime.getSession(forkId).promptHistory).toEqual(['hello']);
    expect(await session.forkAt!(preview)).toBe(forkId);
    await subscription.close();
    await session.close();
    const stillAvailable = await runtime.createSession({ workingDirectory: temporaryDirectory, model: 'default' });
    expect(stillAvailable.id).toStartWith('sess_');
    await runtime.close();
  });

  test('local adapter creates a bound idle Markdown Agent session before attaching its UI', async () => {
    const agentsDirectory = join(temporaryDirectory, 'agents');
    mkdirSync(agentsDirectory, { recursive: true });
    writeFileSync(join(temporaryDirectory, 'plugin.json'), JSON.stringify({ name: 'review' }));
    writeFileSync(join(agentsDirectory, 'reviewer.md'), '---\ntools: []\n---\nReview code carefully.');
    const runtime = createRuntime();
    const session = await createLocalRuntimeSession({ runtime, create: { workingDirectory: temporaryDirectory } });

    await session.installAgentPlugin(temporaryDirectory, 'review-installed');
    const specs = await session.listAgents();
    const launched = await session.createAgentSession('review-installed/review:agent:reviewer');
    expect(specs.map((spec) => spec.name)).toContain('reviewer');
    expect(launched.getInfo()).toMatchObject({ agent: 'review:agent:reviewer', plugins: ['review-installed'], promptHistory: [], isRunning: false, workingDirectory: temporaryDirectory });
    await expect(launched.awaitInteractionHost(true)).rejects.toThrow('not attached');
    const attachment = launched.subscribe(() => {});
    await launched.awaitInteractionHost(true);
    await launched.prompt('review with tui');
    expect(launched.getInfo().promptHistory).toEqual(['review with tui']);
    expect(launched.getInfo().system).toContain('Review code carefully.');
    expect(launched.getInfo().system).not.toContain('review with tui');

    await session.close();
    await launched.close();
    await attachment.close();
    await runtime.close();
  });

  test('remote adapter streams through the Header-authenticated client and keeps restore server-owned', async () => {
    const calls: string[] = [];
    const client = new RemoteRuntimeClient({
      baseUrl: 'https://server.test',
      apiKey: 'key',
      fetch: async (input, init) => {
        const url = new URL(String(input));
        calls.push(`${url.pathname}:${init?.method ?? 'GET'}`);
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer key');
        if (url.pathname.endsWith('/events/history')) return jsonResponse({ runtimeIncarnation: 'fixture', events: [], retention: { oldestAvailableSequence: null, lastAvailableSequence: 0 } });
        if (url.pathname.endsWith('/events')) return sseResponse({ type: 'turn_start', iteration: 1 });
        if (url.pathname === '/sessions' && init?.method === 'POST') return jsonResponse({ session: runtimeSession('sess_remote') });
        if (url.pathname === '/sessions/sess_remote') return jsonResponse({ session: runtimeSession('sess_remote') });
        return jsonResponse({ ok: true });
      },
    });
    const session = await createRemoteRuntimeSession({ client, create: { workingDirectory: '/remote/repo' } });
    const events: AgentEvent[] = [];
    session.subscribe((event) => events.push(event));
    await waitForEvent(events, 'turn_start');

    await session.prompt('hello');
    await session.steer('steer');
    await session.followUp('more');
    await session.inspectInputs!({ action: 'steer', inputId: 'input:one' });
    await session.inspectInputs!({ action: 'cancel', inputId: 'input:one' });
    expect(calls).toContain('/sessions/sess_remote/follow-up/input%3Aone/steer:POST');
    expect(calls).toContain('/sessions/sess_remote/follow-up/input%3Aone/cancel:POST');
    await session.answerUser('tc_1', 'yes', { requestId: 'tc_1', kind: 'question', prompt: 'Continue?', runId: 1, runtimeIncarnation: 'fixture', createdAt: 1 });
    await session.abort('stop');
    await session.resume();

    expect(session.supportsMessageRestore).toBe(false);
    expect(session.getAgentMessages()).toEqual([]);
    expect(calls).toContain('/sessions/sess_remote/events:GET');
    await session.close();
    await client.close();
  });

  test('remote adapter lists, switches and creates sessions without a local ProjectDomain', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const client = new RemoteRuntimeClient({
      baseUrl: 'https://server.test',
      apiKey: 'key',
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const method = init?.method ?? 'GET';
        calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (path === '/sessions' && method === 'GET') return jsonResponse({ sessions: [runtimeSession('sess_remote'), runtimeSession('sess_b')] });
        if (path === '/sessions' && method === 'POST') return jsonResponse({ session: runtimeSession('sess_created', '/remote/other') });
        if (path === '/sessions/sess_b') return jsonResponse({ session: runtimeSession('sess_b') });
        return jsonResponse({ session: runtimeSession('sess_remote') });
      },
    });
    const session = await createRemoteRuntimeSession({ client, sessionId: 'sess_remote' });
    const listed = await session.listSessions();
    const switched = await session.switchSession('sess_b');
    const created = await session.createSessionForWorkspace('/remote/other');

    expect(listed.map((item) => item.id)).toEqual(['sess_remote', 'sess_b']);
    expect(switched.getInfo().id).toBe('sess_b');
    expect(created.getInfo()).toMatchObject({ id: 'sess_created', workingDirectory: '/remote/other' });
    expect(calls.some((call) => call.path === '/sessions' && call.method === 'POST')).toBe(true);

    await session.close();
    await switched.close();
    await created.close();
    await client.close();
  });
});

async function waitUntil(predicate: () => boolean) {
  const end = Date.now() + 1000;
  while (!predicate() && Date.now() < end) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}
