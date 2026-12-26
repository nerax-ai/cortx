import { expect, test } from 'bun:test';
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { CortxRuntime, ProjectDomain } from '@cortx-ai/runtime';
import { createServerRuntime } from '@cortx-ai/server';

if (process.env.CORTX_CLI_PACKAGED !== undefined && process.env.CORTX_CLI_PACKAGED !== '1') throw new Error('CORTX_CLI_PACKAGED must be 1 or unset');
const packed = process.env.CORTX_CLI_PACKAGED === '1';
const packageRoot = packed ? join(import.meta.dir, 'node_modules/@cortx-ai/tui') : resolve(import.meta.dir, '../..');
let installedBin: string | undefined;
if (packed) {
  const consumerRoot = await realpath(import.meta.dir);
  const modulesRoot = join(consumerRoot, 'node_modules');
  if (await realpath(modulesRoot) !== modulesRoot) throw new Error('Packed consumer node_modules must not link to a workspace');
  const modules: Record<string, string> = {};
  for (const name of ['@cortx-ai/tui', '@cortx-ai/server', '@cortx-ai/runtime', '@cortx-ai/client', '@nerax-ai/plugin']) {
    const entry = await realpath(fileURLToPath(import.meta.resolve(name)));
    if (!entry.startsWith(`${modulesRoot}${sep}`) || !/\/dist\/index\.(?:js|mjs)$/.test(entry)) throw new Error(`Packed consumer resolved outside installed dist: ${name}`);
    modules[name] = entry;
  }
  const installedRoot = await realpath(packageRoot);
  const manifest = JSON.parse(await readFile(join(installedRoot, 'package.json'), 'utf8'));
  if (typeof manifest.bin?.cortx !== 'string') throw new Error('Installed TUI package has no declared cortx bin');
  const declared = await realpath(resolve(installedRoot, manifest.bin.cortx));
  installedBin = join(modulesRoot, '.bin/cortx');
  const binTarget = await realpath(installedBin);
  if (!declared.startsWith(`${installedRoot}${sep}`) || binTarget !== declared) throw new Error('Installed cortx bin does not belong to its declared package');
  const provenance = { consumerRoot, bin: installedBin, binTarget, modules };
  console.log(`published-cli-provenance ${JSON.stringify(provenance)}`);
  if (process.env.CORTX_CLI_EVIDENCE_DIR) {
    await mkdir(process.env.CORTX_CLI_EVIDENCE_DIR, { recursive: true });
    await writeFile(join(process.env.CORTX_CLI_EVIDENCE_DIR, 'cli-bin-provenance.json'), JSON.stringify(provenance, null, 2));
  }
}
const languageFixture = packed ? join(import.meta.dir, 'cli-controlled-language.mjs') : join(packageRoot, 'tests-fixtures/cli-controlled-language.mjs');
const fixtureLanguage = await import(languageFixture);

async function until(check: () => boolean | Promise<boolean>, description: string, details: () => string = () => '') {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) { if (await check()) return; await Bun.sleep(10); }
  throw new Error(`${description}\n${details().slice(-8000)}`);
}

for (const mode of ['local', 'remote'] as const) test(`declared cortx bin in a real PTY manages Agent Plugins: ${mode}`, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-cli-plugin-')));
  const workspace = join(root, 'workspace');
  const configDir = join(root, 'config', 'cortx');
  const providerSource = join(root, 'provider');
  const modelRecord = join(root, 'model.jsonl');
  const hookRecord = join(root, 'hooks.jsonl');
  const source = join(workspace, 'ops-source');
  const outsideSource = join(root, 'outside-ops');
  await Promise.all([mkdir(configDir, { recursive: true }), mkdir(providerSource), mkdir(join(source, 'agents'), { recursive: true })]);
  await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'ops', hooks: { hooks: { UserPromptSubmit: [
    { hooks: [{ type: 'command', command: process.execPath, args: ['${PLUGIN_ROOT}/hook.cjs'] }] },
  ] } } }));
  await writeFile(join(source, 'hook.cjs'), `require('node:fs').appendFileSync(${JSON.stringify(hookRecord)}, 'executed\\n');
console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:'TRUSTED_HOOK_CONTEXT'}}));`);
  await writeFile(join(source, 'agents/inspect.md'), '---\ntools: []\n---\nInspect safely.');
  // The denied source is the same complete, valid resource Plugin as the
  // positive control, differing only in its location outside the workspace.
  await cp(source, outsideSource, { recursive: true });
  await writeFile(join(providerSource, 'manifest.json'), JSON.stringify({ manifestVersion: 1, id: 'test.cli-provider', name: 'CLI Provider', version: '1.0.0',
    runtime: { main: 'index.js' }, contributes: { provider: { id: 'main', executable: true } } }));
  await copyFile(languageFixture, join(providerSource, 'language.mjs'));
  await writeFile(join(providerSource, 'index.js'), `import { createLanguage } from './language.mjs';
export default { setup(ctx) { ctx.bind({ type: 'provider', id: 'main', factory: (_options, host) => ({
  id: host.instanceId, name: 'Controlled', language: createLanguage(${JSON.stringify(modelRecord)})
}) }); } };`);

  let bin = installedBin;
  if (!packed) {
    // Workspace regression only. The packed branch uses the actual installed
    // .bin/cortx without copying dist, creating links, or repairing permissions.
    const staged = join(root, 'tui');
    await mkdir(staged);
    await cp(join(packageRoot, 'dist'), join(staged, 'dist'), { recursive: true });
    await copyFile(join(packageRoot, 'package.json'), join(staged, 'package.json'));
    await symlink(join(packageRoot, 'node_modules'), join(staged, 'node_modules'), 'dir');
    const manifest = JSON.parse(await readFile(join(staged, 'package.json'), 'utf8'));
    const target = resolve(staged, manifest.bin.cortx);
    await chmod(target, 0o755);
    bin = join(root, 'cortx');
    await symlink(target, bin);
  }
  if (!bin) throw new Error('No verified CLI bin');

  let project: ProjectDomain | undefined;
  let runtime: CortxRuntime | undefined;
  let server: ReturnType<typeof createServerRuntime> | undefined;
  let socket: ReturnType<typeof Bun.serve> | undefined;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let output = '';
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({ cols: 180, rows: 55, data(_term, data) { output += decoder.decode(data, { stream: true }); } });
  try {
    if (mode === 'remote') {
      project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: `cli:${crypto.randomUUID()}`,
        root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('cli-fixture') }) });
      await project.start();
      const language = fixtureLanguage.createLanguage(modelRecord);
      runtime = new CortxRuntime({ projectDomain: project, language, model: 'controlled', defaultWorkingDirectory: workspace,
        allowedWorkspaceRoots: [workspace], toolMode: 'none', capabilities: { skills: false, subAgents: false, approval: false } });
      server = createServerRuntime({ projectDomain: project, runtime: { value: runtime, ownership: 'borrowed' }, apiKey: 'fixture-admin',
        apiKeys: [{ id: 'cli-owner', key: 'fixture-owner', allowedWorkspaceRoots: [workspace] },
          { id: 'other-owner', key: 'fixture-other', allowedWorkspaceRoots: [workspace] }], language, model: 'controlled',
        defaultWorkingDirectory: workspace, allowedWorkspaceRoots: [workspace], workspaceProviderRequired: false, toolMode: 'none', automationSchedulerIntervalMs: false });
      socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => server!.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
      // An unrelated user's fixture is seeded over HTTP, never by a privileged
      // registry mutation in the CLI under test. The CLI must not see/manage it.
      const hiddenSource = join(workspace, 'hidden-source');
      await mkdir(hiddenSource);
      await writeFile(join(hiddenSource, 'plugin.json'), '{"name":"hidden-private"}');
      const seed = await fetch(`http://127.0.0.1:${socket.port}/agent-plugins/install`, {
        method: 'POST', headers: { authorization: 'Bearer fixture-other', 'content-type': 'application/json' },
        body: JSON.stringify({ path: hiddenSource, id: 'hidden-private' }),
      });
      expect(seed.status).toBe(201);
    }
    await writeFile(join(configDir, 'cortx.json'), JSON.stringify({ model: mode === 'local' ? 'fixture' : 'controlled', workingDirectory: workspace,
      plugins: mode === 'local' ? [providerSource] : [], providers: mode === 'local' ? [{ id: 'controlled', use: 'test.cli-provider/main' }] : [],
      groups: mode === 'local' ? [{ id: 'fixture', members: [{ provider: 'controlled', model: 'controlled' }] }] : [],
      runtime: mode === 'local' ? { mode } : { mode, server: { baseUrl: `http://127.0.0.1:${socket!.port}`, apiKey: 'fixture-owner' } } }));
    child = Bun.spawn([bin], { cwd: workspace, terminal, env: {
      PATH: `${dirname(process.execPath)}:${process.env.PATH}`, TERM: 'xterm-256color', NO_COLOR: '1',
      XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
    } });
    await until(() => stripVTControlCharacters(output).includes('cortx ›') && output.includes('\u001b[?2004h'), 'Original CLI must become interactive', () => output);
    async function command(input: string, expected: string) {
      const offset = output.length;
      terminal.write(input);
      await until(() => stripVTControlCharacters(output.slice(offset)).includes(`${input}_`), 'Input must be rendered before pressing Enter', () => output.slice(offset));
      const submitted = output.length;
      terminal.write('\r');
      await until(() => stripVTControlCharacters(output.slice(submitted)).includes(expected), `${input}: expected ${expected}`, () => output.slice(submitted));
      return stripVTControlCharacters(output.slice(submitted));
    }
    const lines = async (path: string) => (await readFile(path, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
    const records = async () => JSON.parse(await readFile(join(workspace, '.cortx/agent-plugins/registry.json'), 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return '{"plugins":[]}';
    })).plugins as
      Array<{ id: string; fingerprint: string; selection?: string[]; enabled: boolean; trust?: { fingerprint: string } }>;
    const installed = async () => (await records()).find(item => item.id === 'ops')!;
    await command('/plugins', 'No AgentPlugins installed.');
    await command(`/plugin install ${outsideSource} forbidden`, mode === 'local'
      ? `working directory is outside allowed workspace roots: ${outsideSource}`
      : 'workspace is outside the current API key scope');
    expect((await records()).map(item => item.id)).toEqual(mode === 'local' ? [] : ['hidden-private']);
    if (mode === 'remote') await command('/plugin install https://example.invalid/forbidden.git denied-git', 'Remote Git installation requires an administrator');
    await command(`/plugin install ${source} ops`, 'Installed AgentPlugin: ops');
    const listed = await command('/plugins', 'Installed AgentPlugins:');
    expect(listed).toContain('ops:agent:inspect');
    expect(listed).toContain('not trusted');
    expect(listed).not.toContain('hidden-private');
    const fingerprint = listed.match(/sha256:[a-f0-9]{64}/)![0];
    expect(fingerprint).toBe((await installed()).fingerprint);
    expect((await records()).map(item => item.id)).toEqual(mode === 'local' ? ['ops'] : ['hidden-private', 'ops']);
    if (mode === 'remote') {
      await command('/plugin uninstall hidden-private', 'Plugin operation failed:');
      expect((await records()).some(item => item.id === 'hidden-private')).toBe(true);
    }
    await command('/agents', 'Available agents:');
    // Markdown resources remain usable without granting executable Hook rights.
    await command('/agent ops/ops:agent:inspect CHECK_UNTRUSTED', 'CLI COMPLETE CHECK_UNTRUSTED');
    expect(await lines(hookRecord)).toHaveLength(0);
    await command('/plugin trust ops sha256:wrong', 'Confirm the current Plugin fingerprint');
    expect((await installed()).trust).toBeUndefined();
    await command('/plugin select ops none', 'Updated Plugin: ops');
    await until(async () => (await installed()).selection?.length === 0, 'Selection persisted');
    await command('/agent ops/ops:agent:inspect MUST_NOT_RUN', 'No Agent found');
    expect(await lines(modelRecord)).toHaveLength(2);
    await command('/plugin select ops all', 'Updated Plugin: ops');
    await until(async () => (await installed()).selection === undefined, 'All resources selected');
    await command(`/plugin trust ops ${fingerprint}`, 'Updated Plugin: ops');
    await until(async () => (await installed()).trust?.fingerprint === fingerprint, 'Fingerprint trust persisted');
    await command('/agent ops/ops:agent:inspect CHECK_TRUSTED', 'CLI COMPLETE CHECK_TRUSTED');
    expect(await lines(hookRecord)).toHaveLength(1);
    await command('/agent ops/ops:agent:inspect HOLD_FOR_CANCEL', 'CLI STREAM START HOLD_FOR_CANCEL');
    await until(async () => (await lines(modelRecord)).some(line => line.includes('HOLD_FOR_CANCEL')), 'Held run actually entered provider');
    terminal.write('\u0003'); // Actual terminal Ctrl+C, not direct Runtime.abort.
    await until(async () => (await lines(modelRecord)).some(line => JSON.parse(line).type === 'abort'), 'Ctrl+C cancels the actual provider', () => output);
    expect(await lines(hookRecord)).toHaveLength(2);
    await command(`/plugin revoke ops ${fingerprint}`, 'Updated Plugin: ops');
    await until(async () => (await installed()).trust === undefined, 'Revocation persisted');
    await command('/agent ops/ops:agent:inspect CHECK_REVOKED', 'CLI COMPLETE CHECK_REVOKED');
    expect(await lines(hookRecord)).toHaveLength(2);
    // Updating the source changes the installed fingerprint and cannot carry trust.
    await command(`/plugin trust ops ${fingerprint}`, 'Updated Plugin: ops');
    await writeFile(join(source, 'agents/inspect.md'), '---\ntools: []\n---\nInspect the updated resource safely.');
    await command('/plugin update ops', 'Updated Plugin: ops');
    await until(async () => (await installed()).fingerprint !== fingerprint, 'Updated snapshot gets a fresh fingerprint');
    expect((await installed()).trust).toBeUndefined();
    await command(`/plugin trust ops ${fingerprint}`, 'Confirm the current Plugin fingerprint');
    expect((await installed()).trust).toBeUndefined();
    await command('/agent ops/ops:agent:inspect CHECK_UPDATED_UNTRUSTED', 'CLI COMPLETE CHECK_UPDATED_UNTRUSTED');
    expect(await lines(hookRecord)).toHaveLength(2);
    await command('/plugin disable ops', 'Updated Plugin: ops');
    await until(async () => !(await installed()).enabled, 'Plugin disabled');
    const beforeDisabled = (await lines(modelRecord)).length;
    await command('/agent ops/ops:agent:inspect MUST_NOT_RUN_DISABLED', 'No Agent found');
    expect(await lines(modelRecord)).toHaveLength(beforeDisabled);
    await command('/plugin uninstall ops', 'Uninstalled Plugin: ops');
    await until(async () => !(await records()).some(item => item.id === 'ops'), 'Plugin removed from inventory');
    await command('/plugins', 'No AgentPlugins installed.');
    await command('/agent ops/ops:agent:inspect MUST_NOT_RUN_UNINSTALLED', 'No Agent found');
    expect(await lines(modelRecord)).toHaveLength(beforeDisabled);
    const exitOffset = output.length;
    terminal.write('/exit');
    await until(() => stripVTControlCharacters(output.slice(exitOffset)).includes('/exit_'), 'Exit input rendered');
    terminal.write('\r');
    await until(() => child!.exitCode !== null, 'Original CLI must exit cleanly', () => output);
    expect(child.exitCode).toBe(0);
    const modelEvents = (await lines(modelRecord)).map(line => JSON.parse(line) as { type: string; input: string });
    expect(modelEvents.map(event => event.type)).toEqual(['start', 'finish', 'start', 'finish', 'start', 'abort', 'start', 'finish', 'start', 'finish']);
    expect(modelEvents.filter(event => event.type === 'start').map(event => event.input.match(/[A-Z][A-Z_]+/)![0])).toEqual([
      'CHECK_UNTRUSTED', 'CHECK_TRUSTED', 'HOLD_FOR_CANCEL', 'CHECK_REVOKED', 'CHECK_UPDATED_UNTRUSTED',
    ]);
    expect(modelEvents.filter(event => event.type === 'start' && event.input.includes('TRUSTED_HOOK_CONTEXT'))).toHaveLength(2);
  } finally {
    if (child && child.exitCode === null) { child.kill(); await child.exited; }
    terminal.close();
    socket?.stop(true); await server?.close(); await runtime?.close(); await project?.close();
    if (process.env.CORTX_CLI_EVIDENCE_DIR) {
      await mkdir(process.env.CORTX_CLI_EVIDENCE_DIR, { recursive: true });
      await writeFile(join(process.env.CORTX_CLI_EVIDENCE_DIR, `cli-plugin-${mode}.pty.log`), output);
      await copyFile(modelRecord, join(process.env.CORTX_CLI_EVIDENCE_DIR, `cli-plugin-${mode}.model.jsonl`)).catch(() => {});
      await copyFile(hookRecord, join(process.env.CORTX_CLI_EVIDENCE_DIR, `cli-plugin-${mode}.hooks.jsonl`)).catch(() => {});
    }
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('local terminal can reopen the same workspace after exit and interruption', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-reopen-'));
  const cli = packed ? [installedBin!] : [process.execPath, '--no-env-file', join(packageRoot, 'dist/cli.js')];
  try {
    for (const interrupt of [false, true, false]) {
      let output = '';
      const decoder = new TextDecoder();
      const terminal = new Bun.Terminal({ cols: 110, rows: 36, data(_, bytes) { output += decoder.decode(bytes, { stream: true }); } });
      const child = Bun.spawn(cli, { cwd: root, terminal, env: {
        PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: root, TERM: 'xterm-256color', NO_COLOR: '1',
      } });
      try {
        await until(() => stripVTControlCharacters(output).includes('cortx ›') && output.includes('\u001b[?2004h'), 'Expected interactive TUI', () => output);
        expect(stripVTControlCharacters(output)).toContain('Not configured');
        expect(stripVTControlCharacters(output)).toContain('cortx.json');
        if (!interrupt) {
          terminal.write('say hello');
          await until(() => stripVTControlCharacters(output).includes('say hello_'), 'Expected input');
          terminal.write('\r');
          await until(() => stripVTControlCharacters(output).includes('Message not sent'), 'Expected setup guidance', () => output);
          expect(output).not.toContain("Group 'default' not found");
        }
        if (interrupt) child.kill('SIGKILL');
        else terminal.write('\u0003');
        await until(() => child.exitCode !== null || child.signalCode !== null, 'Expected TUI exit', () => output);
        if (!interrupt) expect(await child.exited).toBe(0);
      } finally {
        if (child.exitCode === null && !child.signalCode) child.kill();
        await child.exited;
        terminal.close();
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);
