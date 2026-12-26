import { expect, test, spyOn } from 'bun:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough, Writable } from 'node:stream';
import { Text, render } from 'ink';
import { Component, type ReactNode } from 'react';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { CortxRuntime, ProjectDomain, installAgentPlugin } from '@cortx-ai/runtime';
import type { AgentLanguageClient, InteractionResult } from '@cortx-ai/sdk';
import { createServerRuntime } from '@cortx-ai/server';
import { createLocalRuntimeSession, createRemoteRuntimeSession } from '../runtime-session.js';
import { RemoteRuntimeClient } from '../remote-client.js';
import { createTuiHost } from '../tui-host.js';
import App from '../app.js';
import { SessionController, CortxApiClient, FetchSseTransport } from '@cortx-ai/client';
import { TuiStore } from '../store.js';

async function until(check: () => boolean, description: string) {
  const deadline = Date.now() + 2000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check(), description).toBe(true);
}

class MountBoundary extends Component<{ onFailure(error: Error): void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { this.props.onFailure(error); }
  render() { return this.state.failed ? <Text>APP MOUNT FAILED</Text> : this.props.children; }
}

for (const mode of ['local', 'remote'] as const) test(`real ${mode} App restores truncated approval details and keeps a failed answer retryable`, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-question-recovery-')));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: `question:${crypto.randomUUID()}`, root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('question') }) });
  await project.start();
  let writes = 0;
  const language: AgentLanguageClient = { async *stream(request) {
    const tool = request.messages.at(-1)?.role !== 'tool';
    if (tool) {
      yield { type: 'tool-input-start', id: 'approve', toolName: 'writeFile' };
      yield { type: 'tool-input-delta', id: 'approve', delta: '{"path":"reviewed.txt"}' };
      yield { type: 'tool-input-end', id: 'approve' };
    }
    yield { type: 'finish', finishReason: tool ? 'tool-calls' : 'stop', usage: {
      inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined },
    } };
  } };
  const runtime = new CortxRuntime({ projectDomain: project, language: language as never, model: 'controlled',
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none', maxEventsPerSession: 1,
    approvalMode: 'interactive', tools: [{ name: 'writeFile', sideEffects: 'write', inputSchema: {}, execute: async () => {
      writes++; return { success: true, output: 'written' };
    } }],
  });
  const info = await runtime.createSession();
  const detach = runtime.attachInteractionHost(info.id);
  await runtime.prompt(info.id, 'write');
  await until(() => !!runtime.getSession(info.id).pendingInteraction, 'approval is pending before App attaches');
  const expected = runtime.getSession(info.id).pendingInteraction!;
  const server = createServerRuntime({ projectDomain: project, apiKey: 'fixture-key', runtime: { value: runtime, ownership: 'borrowed' },
    language: language as never, model: 'controlled', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none',
    workspaceProviderRequired: false, automationSchedulerIntervalMs: false });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => server.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const answers: Array<Record<string, unknown>> = [];
  const client = new RemoteRuntimeClient({ apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${socket.port}`, fetch: async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/answer')) {
      answers.push(JSON.parse(String(init?.body)));
      if (answers.length === 1) throw new Error('controlled answer network failure');
    }
    return fetch(input, init);
  } });
  const session = mode === 'local' ? await createLocalRuntimeSession({ runtime, sessionId: info.id }) : await createRemoteRuntimeSession({ client, sessionId: info.id });
  const host = await createTuiHost({ session });
  let observedStore: TuiStore | undefined;
  const sync = TuiStore.prototype.syncRuntimeSession;
  const observer = spyOn(TuiStore.prototype, 'syncRuntimeSession').mockImplementation(function (this: TuiStore, input) {
    observedStore = this; return sync.call(this, input);
  });
  const stdin = new PassThrough(); Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, done) { output += String(chunk); done(); } });
  Object.assign(stdout, { columns: 110, rows: 45, isTTY: false });
  const ink = render(<App host={host} />, { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream,
    stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
  const answer = async () => { stdin.write('yes'); await Bun.sleep(25); stdin.write('\r'); };
  try {
    await until(() => !!observedStore, 'App consumes authoritative replay completion');
    expect(observedStore!.getState().pendingQuestion).toMatchObject({ kind: 'tool_approval', context: expected.context,
      origin: { runId: expected.runId, runtimeIncarnation: expected.runtimeIncarnation, createdAt: expected.createdAt } });
    await until(() => output.includes('Approval required') && output.includes('reviewed.txt'), 'restored approval details are visible');
    await answer();
    if (mode === 'local') {
      await until(() => writes === 1, 'restored approval is answerable');
    } else {
      await until(() => output.includes('controlled answer network failure'), 'network failure is visible');
      expect(observedStore!.getState().pendingQuestion?.kind).toBe('tool_approval');
      expect(observedStore!.getState().status).toBe('awaiting_user');
      expect(writes).toBe(0);
      await answer();
      await until(() => answers.length === 2, 'same answer retries its original receipt');
      expect(answers[1]).toMatchObject({ commandId: answers[0]!.commandId, retryOnly: true, expectedRequest: expected });
      expect(writes).toBe(0);
      await until(() => output.includes('unknown or expired'), 'missing receipt failure is visible');
      stdin.write('/retry new confirm'); await Bun.sleep(25); stdin.write('\r');
      await until(() => writes === 1, 'explicitly confirmed new answer completes after an unsent first attempt');
      expect(answers[2]).toMatchObject({ response: 'yes', expectedRequest: expected });
      expect(answers[2]!.commandId).not.toBe(answers[0]!.commandId);
      expect(answers[2]!.retryOnly).not.toBe(true);
    }
  } finally {
    ink.unmount(); observer.mockRestore(); detach(); await host.close(); await client.close(); socket.stop(true);
    await server.close(); await runtime.close(); await project.close(); stdin.destroy(); stdout.destroy(); await rm(root, { recursive: true, force: true });
  }
}, 15000);

test('real App initial subscribe failure rolls back its listener before recovery', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-app-mount-')));
  const runtime = new CortxRuntime({ language: { async *stream() { throw new Error('No model call expected'); } } as never,
    model: 'controlled', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none',
    capabilities: { skills: false, approval: false, subAgents: false } });
  const session = await createLocalRuntimeSession({ runtime });
  const replacement = await runtime.createSession();
  const host = await createTuiHost({ session });
  const attachment = spyOn(runtime, 'attachInteractionHost');
  await session.close(); // Exercise the real adapter's synchronous closed guard.
  const failures: Error[] = [];
  const stdin = new PassThrough(); Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, done) { output += String(chunk); done(); } });
  Object.assign(stdout, { columns: 110, rows: 45, isTTY: false });
  const options = { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream,
    stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false };
  let ink = render(<MountBoundary onFailure={error => failures.push(error)}><App host={host} /></MountBoundary>, options);
  try {
    await until(() => failures.length === 1, 'real App effect failure reaches boundary');
    expect(failures[0]!.message).toContain('adapter is closed');
    expect(output).toContain('APP MOUNT FAILED');
    ink.unmount();
    await host.sessions.switchSession(replacement.id);
    expect(attachment).toHaveBeenCalledTimes(0);
    // No failed-mount listener may impersonate an attached TUI.
    await expect(host.sessions.launchAgent('unused', 'Do not run')).rejects.toThrow('attached TUI');
    ink = render(<App host={host} />, options);
    await until(() => attachment.mock.calls.length === 1, 'fresh App attaches exactly once');
    ink.unmount();
    const last = await runtime.createSession();
    await host.sessions.switchSession(last.id);
    expect(attachment).toHaveBeenCalledTimes(1);
  } finally {
    ink.unmount(); attachment.mockRestore(); await host.close(); await runtime.close(); stdin.destroy(); stdout.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

for (const mode of ['local', 'remote', 'web', 'headless'] as const) test(`real ${mode} Agent consumer respects UI attachment at its first typed interaction`, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-agent-consumer-')));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: `agent-consumer:${crypto.randomUUID()}`, root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('agent-consumer') }) });
  await project.start();
  const outcomes: InteractionResult[] = [];
  const modelCalls: string[] = [];
  const language: AgentLanguageClient = { async *stream(request) {
    modelCalls.push(request.messages.at(-1)?.role ?? 'none');
    if (request.messages.at(-1)?.role !== 'tool') {
      yield { type: 'tool-input-start', id: 'first-ask', toolName: 'ask' };
      yield { type: 'tool-input-delta', id: 'first-ask', delta: '{}' };
      yield { type: 'tool-input-end', id: 'first-ask' };
    } else {
      yield { type: 'text-delta', id: 'answer', delta: 'AGENT COMPLETE' };
    }
    yield { type: 'finish', finishReason: request.messages.at(-1)?.role === 'tool' ? 'stop' : 'tool-calls',
      usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } };
  } };
  const runtime = new CortxRuntime({ projectDomain: project, language: language as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'], model: 'controlled',
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], workspaceProviderRequired: false, toolMode: 'none',
    capabilities: { skills: false, approval: false, subAgents: false }, tools: [{ name: 'ask', inputSchema: { type: 'object' }, async execute(_input, ctx) {
      const result = await ctx.ui!.interact({ kind: 'confirm', prompt: 'FIRST AGENT QUESTION' });
      outcomes.push(result); return { success: true, output: result.status };
    } }],
  });
  const source = join(root, 'ops'); await mkdir(join(source, 'agents'), { recursive: true });
  await writeFile(join(source, 'plugin.json'), '{"name":"ops"}');
  await writeFile(join(source, 'agents', 'inspect.md'), '---\ntools: [ask]\n---\nInspect carefully.');
  await installAgentPlugin({ registryPath: runtime.pluginRegistryPath, source: { kind: 'local', path: source }, id: 'ops', creatorPrincipalId: 'default' });
  const server = createServerRuntime({ projectDomain: project, apiKey: 'fixture-key', runtime: { value: runtime, ownership: 'borrowed' }, model: 'controlled',
    language: language as unknown as Parameters<typeof createServerRuntime>[0]['language'],
    capabilities: { skills: false, approval: false, subAgents: false },
    workspaceProviderRequired: false, toolMode: 'none', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], automationSchedulerIntervalMs: false });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => server.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const client = new RemoteRuntimeClient({ apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${socket.port}`, fetch: async (input, init) => {
    if (String(input).includes('/events?')) { await Bun.sleep(30); expect(modelCalls).toHaveLength(0); }
    return fetch(input, init);
  } });
  if (mode === 'headless') {
    try {
      const agent = await client.launchAgent({ plugin: 'ops', agent: 'ops:agent:inspect', prompt: 'Inspect now' });
      await until(() => outcomes.length === 1 && !runtime.getSession(agent.id).isRunning, 'headless launch executes immediately');
      expect(outcomes).toEqual([{ status: 'unavailable' }]);
      expect(modelCalls).toHaveLength(2);
      expect(runtime.getSession(agent.id).promptHistory).toEqual(['Inspect now']);
    } finally {
      await client.close(); socket.stop(true); await server.close(); await runtime.close(); await project.close();
      await rm(root, { recursive: true, force: true });
    }
    return;
  }
  if (mode === 'web') {
    const baseUrl = `http://127.0.0.1:${socket.port}`;
    let streams = 0;
    const controller = new SessionController({ api: new CortxApiClient('fixture-key', baseUrl),
      transport: new FetchSseTransport('fixture-key', baseUrl, async (input, init) => {
        if (String(input).includes('/events?')) { streams++; await Bun.sleep(30); }
        return fetch(input, init);
      }), createInitialSession: false });
    try {
      const agent = await controller.launchAgent({ plugin: 'ops', agent: 'ops:agent:inspect', prompt: 'Inspect now' });
      await until(() => Boolean(controller.getSnapshot().agent.pendingRequests?.length), 'Web renders first Agent interaction');
      const pending = controller.getSnapshot().agent.pendingRequests![0];
      expect(outcomes).toEqual([]);
      await controller.answerInteraction(pending.requestId, { status: 'answered', value: true });
      await until(() => outcomes.length === 1 && !runtime.getSession(agent.id).isRunning, 'Web Agent settles');
      expect(outcomes).toEqual([{ status: 'answered', value: true }]);
      expect(modelCalls).toHaveLength(2);
      expect(streams).toBe(1);
      expect(runtime.getSession(agent.id).promptHistory).toEqual(['Inspect now']);
    } finally {
      controller.close(); await client.close(); socket.stop(true); await server.close(); await runtime.close(); await project.close();
      await rm(root, { recursive: true, force: true });
    }
    return;
  }
  const session = mode === 'local' ? await createLocalRuntimeSession({ runtime }) : await createRemoteRuntimeSession({ client });
  const host = await createTuiHost({ session });
  const stdin = new PassThrough(); Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = ''; const stdout = new Writable({ write(chunk, _encoding, done) { output += String(chunk); done(); } });
  Object.assign(stdout, { columns: 110, rows: 45, isTTY: false });
  const ink = render(<App host={host} />, { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream,
    stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
  try {
    await until(() => output.length > 0, 'Ink mounted');
    // Use the real registered command; neither the launch nor the model is a mock dependency.
    await host.registry.executeCommand('/agent', 'ops/ops:agent:inspect Inspect now', { abort() {} });
    await until(() => output.includes('FIRST AGENT QUESTION'), 'first Agent interaction is rendered');
    expect(outcomes).toEqual([]);
    stdin.write('y');
    await until(() => outcomes.length > 0 && !runtime.getSession(host.sessions.current.getInfo().id).isRunning, 'Agent settles after typed answer');
    expect(outcomes).toEqual([{ status: 'answered', value: true }]);
    expect(modelCalls.length).toBe(2);
    expect(host.sessions.current.getInfo().agent).toBe('ops:agent:inspect');
    expect(runtime.getSession(host.sessions.current.getInfo().id).promptHistory).toEqual(['Inspect now']);
    await until(() => output.includes('AGENT COMPLETE'), 'final Agent output is rendered');
  } finally {
    ink.unmount(); await host.close(); await client.close(); socket.stop(true); await server.close(); await runtime.close(); await project.close();
    stdin.destroy(); stdout.destroy(); await rm(root, { recursive: true, force: true });
  }
}, 15000);
