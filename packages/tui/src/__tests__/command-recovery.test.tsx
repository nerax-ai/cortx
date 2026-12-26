import { expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { CortxRuntime, ProjectDomain } from '@cortx-ai/runtime';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { createServerRuntime } from '@cortx-ai/server';
import { CortxApiClient, FetchSseTransport, RemoteRuntimeClient, SessionController } from '@cortx-ai/client';
import { createRemoteRuntimeSession } from '../runtime-session.js';
import { createTuiHost } from '../tui-host.js';
import App from '../app.js';

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

for (const mode of ['tui', 'web'] as const) test(`${mode} explicit recovery preserves receipts and never redirects an old confirmation`, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-command-recovery-')));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: `recovery:${crypto.randomUUID()}`, root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('recovery') }) });
  await project.start();
  let effects = 0;
  const language = { async *stream() {
    effects++;
    yield { type: 'text-delta', id: 'result', delta: 'CONTROLLED EFFECT' };
    yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
  } };
  const runtime = new CortxRuntime({ projectDomain: project, language: language as never, model: 'controlled', defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root], toolMode: 'none', capabilities: { skills: false, subAgents: false, approval: false } });
  let failPreflight: 'network' | 'server' | undefined;
  const server = createServerRuntime({ projectDomain: project, apiKey: 'fixture-key', runtime: { value: runtime, ownership: 'borrowed' }, language: language as never,
    model: 'controlled', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none', workspaceProviderRequired: false,
    capabilities: { skills: false, subAgents: false, approval: false }, automationSchedulerIntervalMs: false });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => {
    if (failPreflight === 'server' && request.method === 'GET' && /\/sessions\/[^/?]+$/.test(request.url))
      return Response.json({ error: { code: 'server_unavailable', message: 'controlled preflight failure', retryable: true } }, { status: 503 });
    return server.app.fetch(request, { remoteAddress: '127.0.0.1' });
  } });
  const baseUrl = `http://127.0.0.1:${socket.port}`;
  let lose: 'response' | 'request' | undefined = 'response';
  let responseGate: Promise<void> | undefined;
  let releaseResponse: (() => void) | undefined;
  let receiptGate: Promise<void> | undefined;
  let releaseReceipt: (() => void) | undefined;
  let receiptReached = false;
  let receiptFrameObserved: (() => void) | undefined;
  const commands: Record<string, unknown>[] = [];
  const fetcher = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (failPreflight === 'network' && /\/sessions\/[^/?]+$/.test(String(input)) && (!init?.method || init.method === 'GET')) throw new Error('preflight disconnected');
    const command = String(input).endsWith('/prompt');
    if (command) commands.push(JSON.parse(String(init?.body)));
    if (command && receiptGate && commands.at(-1)?.retryOnly) {
      receiptReached = true;
      await receiptGate;
    }
    const loss = command ? lose : undefined;
    if (command) lose = undefined;
    if (loss === 'request') throw new Error('transport outcome unknown');
    const response = await fetch(input, init);
    if (loss === 'response') { await response.arrayBuffer(); await responseGate; throw new Error('transport outcome unknown'); }
    return response;
  }, { preconnect: fetch.preconnect });
  const client = new RemoteRuntimeClient({ baseUrl, apiKey: 'fixture-key', fetch: fetcher });
  const adapter = await createRemoteRuntimeSession({ client });
  const host = await createTuiHost({ session: adapter });
  const commandRuns: Array<{ name: string; args: string; returned: boolean; completion: Promise<boolean> }> = [];
  const executeCommand = host.registry.executeCommand.bind(host.registry);
  host.registry.executeCommand = async (...args) => {
    const run = { name: args[0], args: args[1], returned: false, completion: executeCommand(...args) };
    commandRuns.push(run);
    try { return await run.completion; } finally { run.returned = true; }
  };
  const controller = new SessionController({ api: new CortxApiClient('fixture-key', baseUrl, fetcher), transport: new FetchSseTransport('fixture-key', baseUrl) });
  const stdin = new PassThrough(); Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, done) { output += String(chunk); done(); } });
  Object.assign(stdout, { columns: 140, rows: 50, isTTY: false });
  const ink = mode === 'tui' ? render(<App host={host} />, { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream,
    stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false }) : undefined;
  const recovery = () => mode === 'tui' ? host.sessions.getCommandRecovery() : controller.getSnapshot().commandRecovery;
  const retry = async (choice: 'retry' | 'new-confirmed' | 'cancel') => {
    if (mode === 'web') return controller.recoverCommand(recovery()!, choice);
    const args = choice === 'retry' ? '' : choice === 'cancel' ? 'cancel' : 'new confirm';
    const value = `/retry${args ? ` ${args}` : ''}`;
    const runIndex = commandRuns.length;
    output = ''; stdin.write(value); await until(() => output.includes(`cortx › ${value}_`));
    output = ''; stdin.write('\r');
    await until(() => ['Command acknowledged.', 'Recovery choice dismissed;', 'Result unknown', 'No unresolved command'].some(message => output.includes(message)));
    receiptFrameObserved?.();
    await until(() => commandRuns.length > runIndex);
    const run = commandRuns[runIndex]!;
    expect({ name: run.name, args: run.args }).toEqual({ name: '/retry', args });
    expect(await run.completion).toBe(true);
  };
  const send = async (message: string) => {
    if (mode === 'web') {
      await until(() => controller.getSnapshot().session?.isRunning === false);
      await expect(controller.send(message)).rejects.toThrow('unknown'); return;
    }
    output = '';
    stdin.write(message); await until(() => output.includes(`cortx › ${message}_`)); stdin.write('\r');
    await until(() => Boolean(recovery()));
  };
  try {
    const sessionId = adapter.getInfo().id;
    if (mode === 'web') await controller.activate(sessionId);
    else { await until(() => output.includes('cortx ›')); await Bun.sleep(50); }
    if (mode === 'tui') {
      await adapter.awaitInteractionHost(true);
      for (const failure of ['network', 'server'] as const) {
        failPreflight = failure;
        await expect(host.sessions.prompt('must not send')).rejects.toThrow('Command was not sent');
        failPreflight = undefined;
        await retry('retry');
        expect(commands).toHaveLength(0);
        expect(effects).toBe(0);
        expect(recovery()).toBeUndefined();
      }
    }
    await send('one controlled effect');
    await until(() => effects === 1 && !runtime.getSession(sessionId).isRunning);
    expect(recovery()).toMatchObject({ sessionId, command: { action: 'prompt', message: 'one controlled effect' } });
    if (mode === 'tui') await until(() => output.includes('Result unknown'));
    await retry('retry');
    expect(effects).toBe(1);
    expect(commands[1]).toMatchObject({ commandId: commands[0]!.commandId, retryOnly: true });
    expect(recovery()).toBeUndefined();

    lose = 'request';
    await send('verify before duplicating');
    if (mode === 'web') await expect(retry('retry')).rejects.toThrow('unknown');
    else {
      receiptGate = new Promise(resolve => { releaseReceipt = resolve; });
      const frameObserved = new Promise<void>(resolve => { receiptFrameObserved = resolve; });
      let helperReturned = false;
      const retrying = retry('retry').then(() => { helperReturned = true; });
      try {
        await frameObserved;
        await until(() => receiptReached);
        await Promise.resolve(); // Flush the helper's return continuation, not a timed delay.
        // Ink debug output reprints the previous result while this exact
        // command is still awaiting its receipt: text is not completion.
        expect({ receiptReached, registryReturned: commandRuns.at(-1)?.returned, helperReturned })
          .toEqual({ receiptReached: true, registryReturned: false, helperReturned: false });
        expect(recovery()).toBeUndefined(); // It is intentionally cleared in flight.
      } finally { releaseReceipt!(); receiptGate = undefined; receiptFrameObserved = undefined; }
      await retrying;
    }
    expect(effects).toBe(1);
    expect(recovery()).toBeDefined();
    const unknown = commands.at(-1)!;
    expect(unknown.retryOnly).toBe(true);
    if (mode === 'tui') {
      const count = commands.length;
      await host.registry.executeCommand('/retry', 'yes', { abort() {} });
      expect(commands).toHaveLength(count);
      expect(recovery()).toBeDefined();
    }
    await retry('cancel');
    expect(recovery()).toBeUndefined();
    expect(effects).toBe(1);
    // Ordinary resubmission of this same unresolved payload still probes its old receipt.
    await send('verify before duplicating');
    await retry('new-confirmed');
    await until(() => effects === 2 && !runtime.getSession(sessionId).isRunning);
    expect(commands.at(-1)!.commandId).not.toBe(unknown.commandId);
    expect(commands.at(-1)!.retryOnly).toBeUndefined();
    expect(runtime.getSession(sessionId).promptHistory).toEqual(['one controlled effect', 'verify before duplicating']);

    lose = 'request'; await send('do not redirect');
    const old = recovery()!;
    const other = await client.createSession();
    if (mode === 'web') {
      await controller.activate(other.id);
      await expect(controller.recoverCommand(old, 'new-confirmed')).rejects.toThrow('changed');
    } else {
      await host.sessions.switchSession(other.id);
      await retry('new-confirmed');
    }
    expect(recovery()).toBeUndefined();
    expect(effects).toBe(2);
    expect(runtime.getSession(other.id).promptHistory).toEqual([]);

    // A late lost response from a replaced UI generation must not repopulate
    // recovery or inject its error into the newly selected conversation.
    lose = 'response'; responseGate = new Promise(resolve => { releaseResponse = resolve; });
    const late = mode === 'web' ? controller.send('late response').catch(error => error) : undefined;
    if (mode === 'tui') {
      await until(() => output.includes('cortx ›'));
      output = ''; stdin.write('late response'); await until(() => output.includes('cortx › late response_')); stdin.write('\r');
    }
    await until(() => effects === 3 && !runtime.getSession(other.id).isRunning);
    if (mode === 'web') await controller.activate(sessionId); else await host.sessions.switchSession(sessionId);
    output = '';
    releaseResponse!(); await late; await Bun.sleep(20);
    expect(recovery()).toBeUndefined();
    expect(output).not.toContain('Result unknown');
    expect(runtime.getSession(sessionId).promptHistory).toEqual(['one controlled effect', 'verify before duplicating']);
  } finally {
    releaseResponse?.();
    releaseReceipt?.();
    ink?.unmount(); controller.close(); await host.close(); await client.close(); socket.stop(true); await server.close(); await runtime.close(); await project.close();
    stdin.destroy(); stdout.destroy(); await rm(root, { recursive: true, force: true });
  }
}, 20000);
