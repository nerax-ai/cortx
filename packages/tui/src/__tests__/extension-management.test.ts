import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createFilesystemPluginRegistry, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { CortxRuntime, CortxPluginAdminService, ProjectDomain } from '@cortx-ai/runtime';
import { HttpPluginAdminClient, type PluginAdminAction, type PluginAdminResult } from '@synax-ai/sdk';
import { createServerRuntime } from '@cortx-ai/server';
import { createLocalRuntimeSession } from '../runtime-session.js';
import { createTuiHost } from '../tui-host.js';
import { submitInput } from '../app.js';

test('submitInput preserves command arguments rather than tokenizing JSON and source strings', async () => {
  const received: Array<[string, string]> = [];
  const deps = { registryStatus: 'ready' as const, registryError: null,
    registry: { async executeCommand(name: string, args: string) { received.push([name, args]); return true; } },
    session: { abort() {}, async prompt() { throw new Error('Command must not become a model prompt'); } },
    store: { addUserMessage() {}, dispatch() {} } };
  await submitInput('/extension configure test.extension {"banner":"a  b","tab":"x\\ty"}', deps);
  await submitInput('/extension inspect file:/workspace/two  spaces/plugin', deps);
  expect(received).toEqual([
    ['/extension', 'configure test.extension {"banner":"a  b","tab":"x\\ty"}'],
    ['/extension', 'inspect file:/workspace/two  spaces/plugin'],
  ]);
});

for (const mode of ['local', 'remote'] as const) test(`${mode} Extension commands use the real typed service and distinguish admission from completion`, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-extension-commands-')));
  const source = join(root, 'extension'); await mkdir(source);
  const configuredBanner = join(root, 'configured-banner.txt');
  await writeFile(join(source, 'manifest.json'), JSON.stringify({ manifestVersion: 1, id: 'test.extension', name: 'Test Extension', version: '1.0.0', runtime: { main: 'index.js' } }));
  await writeFile(join(source, 'index.js'), `import { writeFile } from 'node:fs/promises';
export default { async setup(ctx) {
  if (typeof ctx.configuration.banner === 'string') await writeFile(${JSON.stringify(configuredBanner)}, ctx.configuration.banner, 'utf8');
} };`);
  const runtimeDomainId = `extension-command:${crypto.randomUUID()}`;
  const previousData = process.env.XDG_DATA_HOME;
  let registry: ReturnType<typeof createFilesystemPluginRegistry>;
  try {
    process.env.XDG_DATA_HOME = root;
    registry = createFilesystemPluginRegistry({ appName: `extension-${crypto.randomUUID()}`, runtimeDomainId,
      secretsBackend: new MemoryPluginSecretsBackend('extension-command'), installDependencies: false });
  } finally {
    if (previousData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previousData;
  }
  const project = new ProjectDomain({ registry });
  await project.start();
  const language = { async *stream() { throw new Error('No model call expected'); } };
  const runtime = new CortxRuntime({ projectDomain: project, language: language as never, model: 'controlled',
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none', capabilities: { skills: false, subAgents: false, approval: false } });
  const service = new CortxPluginAdminService({ projectDomain: project });
  const server = createServerRuntime({ apiKey: 'fixture-key', apiKeys: [{ id: 'observer', key: 'observer-key', pluginGrants: ['plugins.inspect', 'plugins.observe'] }],
    projectDomain: project, runtime: { value: runtime, ownership: 'borrowed' }, language: language as never, model: 'controlled',
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], workspaceProviderRequired: false, toolMode: 'none', automationSchedulerIntervalMs: false });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => server.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const remote = new HttpPluginAdminClient({ baseUrl: `http://127.0.0.1:${socket.port}`, authToken: 'fixture-key', transport: 'cli' });
  const observer = new HttpPluginAdminClient({ baseUrl: `http://127.0.0.1:${socket.port}`, authToken: 'observer-key', transport: 'cli' });
  const calls: PluginAdminAction[] = []; const results: PluginAdminResult[] = []; const notices: string[] = []; const errors: string[] = [];
  const host = await createTuiHost({ session: await createLocalRuntimeSession({ runtime }),
    executeExtension: async action => {
      calls.push(action);
      const result = mode === 'local' ? await service.execute(action, { principalId: 'local-user', transport: 'cli', grants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'] }) : await remote.execute(action);
      results.push(result); return result;
    }, actions: { showNotice: message => notices.push(message), showError: message => errors.push(message) } });
  const command = async (args: string) => {
    expect(await host.registry.executeCommand('/extension', args, { abort() {} })).toBe(true);
  };
  const complete = async () => {
    const last = results.at(-1)!;
    expect(last.ok && 'accepted' in last.data && last.data.accepted).toBe(true);
    if (!last.ok || !('operationId' in last.data) || !last.data.operationId) throw new Error('Expected operation admission');
    expect(notices.at(-1)).toContain('accepted');
    expect(notices.at(-1)).not.toContain('succeeded');
    await command(`operation wait ${last.data.operationId}`);
    expect(results.at(-1)).toMatchObject({ ok: true, data: { status: 'succeeded' } });
    expect(notices.at(-1)).toContain('succeeded');
  };
  try {
    await command(`inspect file:${source}`);
    expect(notices.at(-1)).toContain('test.extension');
    await command(`install file:${source}`); await complete();
    expect(calls.find(action => action.type === 'plugin.install')).toMatchObject({ expectedRevision: expect.any(Number) });
    expect(await host.registry.executeCommand('/extensions', '', { abort() {} })).toBe(true);
    expect(notices.at(-1)).toContain('test.extension');
    expect(notices.at(-1)).toContain('active');
    expect(await host.sessions.listAgentPlugins()).toEqual([]);
    for (const args of ['configure test.extension {"token":"never-print-this","enabled":true}', 'disable test.extension', 'enable test.extension', 'refresh test.extension', 'retry test.extension']) {
      await command(args); await complete();
    }
    expect(notices.join('\n')).not.toContain('never-print-this');
    const beforeConflict = calls.length;
    await command('--revision 0 disable test.extension');
    expect(errors.at(-1)).toContain('revision');
    expect(results.at(-1)).toMatchObject({ ok: true, data: { accepted: false } });
    expect(calls.slice(beforeConflict)).toEqual([{ type: 'plugin.disable', pluginId: 'test.extension', expectedRevision: 0 }]);
    const beforeInvalid = calls.length;
    await command('configure test.extension ["not an object"]');
    await command('--revision -1 disable test.extension');
    expect(calls).toHaveLength(beforeInvalid);
    expect(await observer.execute({ type: 'plugin.disable', pluginId: 'test.extension' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    await command('uninstall test.extension'); await complete();
    const catalog = await remote.execute({ type: 'catalog.list' });
    expect(catalog.ok && Array.isArray(catalog.data) && catalog.data.some(item => 'id' in item && item.id === 'test.extension')).toBe(false);
    for (const status of ['pending', 'failed'] as const) {
      const diagnosticSource = join(root, status); await mkdir(diagnosticSource);
      await writeFile(join(diagnosticSource, 'manifest.json'), JSON.stringify({ manifestVersion: 1, id: `test.${status}`, name: status, version: '1.0.0', runtime: { main: 'index.js' },
        ...(status === 'pending' ? { services: { required: ['fixture.missing'] } } : {}) }));
      await writeFile(join(diagnosticSource, 'index.js'), `export default { setup() { ${status === 'failed' ? 'throw new Error("controlled activation failure");' : ''} } };`);
      await command(`install file:${diagnosticSource}`);
      const accepted = results.at(-1)!;
      if (!accepted.ok || !('operationId' in accepted.data) || !accepted.data.operationId) throw new Error('Expected operation admission');
      await command(`operation wait ${accepted.data.operationId}`);
      expect(results.at(-1)).toMatchObject({ ok: true, data: { status } });
      expect(notices.at(-1)).toContain(status);
      expect(notices.at(-1)).not.toContain('succeeded');
      await command(`operation query ${accepted.data.operationId}`);
      expect(notices.at(-1)).toContain(status);
      await command(`operation cancel ${accepted.data.operationId}`);
      expect(notices.at(-1)).toContain('cancellation');
      await command(`uninstall test.${status}`); await complete();
    }
    await exerciseRealBin(mode, root, source, `http://127.0.0.1:${socket.port}`, async () => {
      // Observe the configuration received by the actual activated Extension,
      // not a command echo or a mocked management response.
      const bytes = await readFile(configuredBanner);
      expect([...bytes]).toEqual([...new TextEncoder().encode('a  b')]);
      expect(bytes.toString('utf8')).toBe('a  b');
    });
  } finally {
    await host.close(); await service.close(); socket.stop(true); await server.close(); await runtime.close(); await project.close(); await rm(root, { recursive: true, force: true });
  }
}, 30000);

async function exerciseRealBin(mode: 'local' | 'remote', root: string, source: string, baseUrl: string, verifyConfiguration: () => Promise<void>) {
  // Native PTY exercises the published cortx bin, App input and CLI composition.
  // No user configuration, model credentials, or network provider are inherited.
  let output = '';
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, '--no-env-file', resolve(import.meta.dir, '../../dist/cli.js')], {
    cwd: root, terminal: { cols: 200, rows: 50, data: (_terminal, bytes) => {
      output = (output + decoder.decode(bytes, { stream: true })).slice(-1_000_000);
    } }, env: {
      PATH: process.env.PATH, TERM: 'xterm-256color', NO_COLOR: '1',
      XDG_CONFIG_HOME: join(root, 'cli-config'), XDG_DATA_HOME: join(root, 'cli-data'), XDG_CACHE_HOME: join(root, 'cli-cache'), XDG_STATE_HOME: join(root, 'cli-state'),
      CORTX_TUI_MODE: mode, CORTX_SERVER_URL: baseUrl, CORTX_API_KEY: 'fixture-key', CORTX_WORKING_DIRECTORY: root,
    },
  });
  const text = () => output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const until = async (check: () => boolean, label: string) => {
    const deadline = Date.now() + 8000;
    while (!check() && Date.now() < deadline && child.exitCode === null) await Bun.sleep(10);
    expect(check(), `${mode} CLI ${label}: ${text().slice(-4000)}`).toBe(true);
  };
  const input = async (value: string) => {
    child.terminal!.write(value);
    await until(() => text().includes(`cortx › ${value}_`), 'input rendered');
    child.terminal!.write('\r');
  };
  const mutate = async (value: string) => {
    output = '';
    await input(value);
    await until(() => /Extension operation accepted: ([\w:-]+)/.test(text()), 'mutation admission');
    const id = /Extension operation accepted: ([\w:-]+)/.exec(text())![1];
    output = '';
    await input(`/extension operation wait ${id}`);
    await until(() => text().includes(`${id}: succeeded`), 'operation completion');
  };
  try {
    await until(() => text().includes('cortx ›'), 'mounted');
    // Ink paints before its input effect enables PTY raw mode.
    await Bun.sleep(100);
    await input('/extensions');
    await until(() => text().includes('Extensions · revision'), 'typed snapshot');
    await mutate(`/extension install file:${source}`);
    await mutate('/extension configure test.extension {"banner":"a  b"}');
    await verifyConfiguration();
    await mutate('/extension disable test.extension');
    await mutate('/extension enable test.extension');
    await mutate('/extension uninstall test.extension');
    await input('/exit');
    await until(() => child.exitCode !== null, 'graceful exit');
    expect(await child.exited).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited; child.terminal!.close();
  }
}

test('localized extension usage leaves command input untouched', async () => {
  const { executeExtensionCommand } = await import('../plugins/extension-command.js');
  const { zhCN } = await import('../display-locale.js');
  const actions: unknown[] = [];
  await expect(executeExtensionCommand('', async action => { actions.push(action); throw new Error('unexpected'); }, 'zh-CN'))
    .rejects.toThrow(zhCN['extension.usage']);
  expect(actions).toEqual([]);
});
