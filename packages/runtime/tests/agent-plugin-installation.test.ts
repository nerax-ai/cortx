import { afterEach, expect, test, spyOn } from 'bun:test';
import * as fs from 'node:fs/promises';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as inventory from '../src/assets/agent-plugin-registry.js';
import { resolveAgentPlugin } from '../src/assets/agent-plugin.js';
import { runPluginGit, validateGitSource } from '../src/assets/plugin-snapshot.js';
import { inventoryTransaction } from '../src/assets/plugin-inventory-files.js';
import { CortxRuntime, FileDurableRunStore } from '../src/index.js';
import type { LanguageClient } from '@synax-ai/core';
import type { ToolContext } from '@cortx-ai/sdk';
import { pluginPromptResources, pluginPromptSkills } from '../src/assets/plugin-prompts.js';
import { createSkillTool } from '../src/capabilities/skills/tool.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-install-')));
  roots.push(root);
  const sourcePath = join(root, 'source');
  await mkdir(join(sourcePath, 'commands'), { recursive: true });
  await writeFile(join(sourcePath, 'plugin.json'), JSON.stringify({ name: 'ops', version: '1' }));
  await writeFile(join(sourcePath, 'commands/check.md'), 'first');
  const options = { registryPath: join(root, 'state/registry.json'), sourcePath, creatorPrincipalId: 'alice' };
  return { root, options };
}

test('installed content is a fixed snapshot, not a mutable source alias', async () => {
  const { options } = await setup();
  const installed = await inventory.installAgentPlugin(options);
  await writeFile(join(options.sourcePath, 'commands/check.md'), 'mutated');
  const plugin = await inventory.resolveAgentPluginReference(installed.id, options);
  expect(plugin.resources[0]).toMatchObject({ body: 'first' });
  expect(plugin.path).not.toBe(options.sourcePath);
});

test('selection, disable and fingerprint-bound trust govern ID and source aliases', async () => {
  const { options } = await setup();
  const installed = await inventory.installAgentPlugin(options);
  expect(installed.trust).toBeUndefined();
  const manage = { ...options, id: installed.id };
  await inventory.manageAgentPlugin({ ...manage, change: { enabled: false } });
  for (const reference of [installed.id, options.sourcePath, installed.plugin.path])
    await expect(inventory.resolveAgentPluginReference(reference, options)).rejects.toThrow('disabled');
  await inventory.manageAgentPlugin({ ...manage, change: { enabled: true, selection: [] } });
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).resources).toEqual([]);
  await inventory.manageAgentPlugin({ ...manage, change: { selection: null, trust: { fingerprint: installed.fingerprint!, granted: true } } });
  expect((await inventory.listInstalledAgentPlugins(options.registryPath))[0].trust?.fingerprint).toBe(installed.fingerprint!);
  await writeFile(join(options.sourcePath, 'commands/check.md'), 'second');
  const updated = await inventory.updateAgentPlugin(manage);
  expect(updated.id).toBe(installed.id);
  expect(updated.creatorPrincipalId).toBe('alice');
  expect(updated.fingerprint).not.toBe(installed.fingerprint);
  expect(updated.trust).toBeUndefined();
  await expect(inventory.manageAgentPlugin({ ...manage, change: { trust: { fingerprint: installed.fingerprint!, granted: true } } })).rejects.toThrow('fingerprint');
  await inventory.uninstallAgentPlugin(manage);
  expect(await inventory.listInstalledAgentPlugins(options.registryPath)).toEqual([]);
  expect(await readFile(join(options.sourcePath, 'commands/check.md'), 'utf8')).toBe('second');
});

test('pinned Codex format composes through installation and management without activating Hook or MCP declarations', async () => {
  const { root, options } = await setup();
  const sourcePath = join(root, 'codex-source');
  await cp(join(import.meta.dir, 'fixtures/agent-plugins/codex'), sourcePath, { recursive: true });
  // These executable canaries are test additions, not claims about the upstream sample.
  const hookMarker = join(root, 'hook-executed');
  const mcpMarker = join(root, 'mcp-executed');
  await mkdir(join(sourcePath, 'hooks'));
  await writeFile(join(sourcePath, 'hooks/hooks.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `printf executed > ${JSON.stringify(hookMarker)}` }] }] },
  }));
  await writeFile(join(sourcePath, '.mcp.json'), JSON.stringify({
    mcpServers: { canary: { command: '/bin/sh', args: ['-c', 'printf executed > "$1"', 'fixture', mcpMarker] } },
  }));
  const assertNotActivated = async () => {
    for (const marker of [hookMarker, mcpMarker]) await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  };
  const parsed = await resolveAgentPlugin(sourcePath);
  expect(parsed).toMatchObject({ name: 'compound-engineering', version: '3.28.2', format: 'codex' });
  expect(parsed.resources.map(({ kind }) => kind).sort()).toEqual(['hook', 'mcp', 'skill']);
  const installed = await inventory.installAgentPlugin({ ...options, sourcePath });
  const manage = { ...options, id: installed.id };
  const skillId = 'compound-engineering:skill:ce-brainstorm';
  expect(installed.plugin.format).toBe('codex');
  expect(installed.plugin.resources.map(({ id }) => id)).toEqual(parsed.resources.map(({ id }) => id));
  expect(installed.plugin.diagnostics.map(({ code, field }) => ({ code, field })))
    .toEqual(parsed.diagnostics.map(({ code, field }) => ({ code, field })));
  expect(installed.trust).toBeUndefined();
  await assertNotActivated();
  await inventory.manageAgentPlugin({ ...manage, change: { selection: [skillId] } });
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).resources.map(({ id }) => id)).toEqual([skillId]);
  await inventory.manageAgentPlugin({ ...manage, change: { enabled: false } });
  for (const reference of [installed.id, sourcePath, installed.plugin.path])
    await expect(inventory.resolveAgentPluginReference(reference, options)).rejects.toThrow('disabled');
  await inventory.manageAgentPlugin({ ...manage, change: { enabled: true, selection: null } });
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).resources).toHaveLength(3);
  await inventory.manageAgentPlugin({ ...manage, change: { trust: { fingerprint: installed.fingerprint!, granted: true } } });
  expect((await inventory.listInstalledAgentPlugins(options.registryPath))[0].trust?.fingerprint).toBe(installed.fingerprint!);
  await assertNotActivated();
  await inventory.manageAgentPlugin({ ...manage, change: { selection: [skillId] } });
  const skillPath = join(sourcePath, 'skills/ce-brainstorm/SKILL.md');
  const originalSkill = await readFile(skillPath, 'utf8');
  await writeFile(skillPath, `${originalSkill}\nUpdated composition fixture.\n`);
  const updated = await inventory.updateAgentPlugin(manage);
  expect(updated).toMatchObject({ id: installed.id, name: installed.name, creatorPrincipalId: 'alice', selection: [skillId] });
  expect(updated.fingerprint).not.toBe(installed.fingerprint);
  expect(updated.trust).toBeUndefined();
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).resources).toEqual([
    expect.objectContaining({ id: skillId, kind: 'skill', body: expect.stringContaining('Updated composition fixture.') }),
  ]);
  await expect(inventory.manageAgentPlugin({ ...manage, change: { trust: { fingerprint: installed.fingerprint!, granted: true } } })).rejects.toThrow('fingerprint');
  expect(await inventory.uninstallAgentPlugin(manage)).toEqual({ id: installed.id, cleanupPending: false });
  expect(await inventory.listInstalledAgentPlugins(options.registryPath)).toEqual([]);
  await expect(inventory.resolveAgentPluginReference(installed.id, options)).rejects.toThrow('not installed');
  await expect(readFile(join(updated.plugin.path, '.codex-plugin/plugin.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(skillPath, 'utf8')).toBe(`${originalSkill}\nUpdated composition fixture.\n`);
  await assertNotActivated();
});

test('invalid updates and unsafe symlinks leave the old version intact', async () => {
  const { root, options } = await setup();
  const installed = await inventory.installAgentPlugin(options);
  await writeFile(join(options.sourcePath, 'plugin.json'), '{invalid');
  await expect(inventory.updateAgentPlugin({ ...options, id: installed.id })).rejects.toThrow();
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).version).toBe('1');
  await writeFile(join(options.sourcePath, 'plugin.json'), JSON.stringify({ name: 'ops' }));
  await symlink(root, join(options.sourcePath, 'escape'));
  await expect(inventory.updateAgentPlugin({ ...options, id: installed.id })).rejects.toThrow('symlink');
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).version).toBe('1');
});

test('offline Git acquisition pins a revision and does not execute hooks or package scripts', async () => {
  const { root, options } = await setup();
  const git = async (...args: string[]) => {
    const proc = Bun.spawn(['git', ...args], { cwd: options.sourcePath, stdout: 'pipe', stderr: 'pipe' });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    return output.trim();
  };
  await git('init', '--template=');
  await writeFile(join(options.sourcePath, 'package.json'), JSON.stringify({ scripts: { postinstall: `touch ${join(root, 'executed')}` } }));
  await git('add', '.');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'initial');
  const commit = await git('rev-parse', 'HEAD');
  const installed = await inventory.installAgentPlugin({ registryPath: options.registryPath,
    source: { kind: 'git', url: options.sourcePath, revision: commit }, allowLocalGit: true });
  expect(installed.source).toMatchObject({ kind: 'git', commit });
  await expect(readFile(join(root, 'executed'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(installed.trust).toBeUndefined();
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).resources[0]).toMatchObject({ body: 'first' });
  for (const url of ['ext::touch bad', 'ssh://host/repo', 'file:///tmp/repo', 'https://user:secret@host/repo', 'https://host/repo?token=secret'])
    expect(() => validateGitSource({ kind: 'git', url })).toThrow();
  for (const revision of ['--upload-pack=evil', '../../bad', 'HEAD;touch bad', 'a\n-b'])
    expect(() => validateGitSource({ kind: 'git', url: 'https://example.invalid/repo', revision })).toThrow();
});

test('Git cancellation, timeout and output limits reject without leaking process output', async () => {
  const { root } = await setup();
  const controller = new AbortController(); controller.abort();
  await expect(runPluginGit(['--version'], root, { signal: controller.signal })).rejects.toThrow('cancelled');
  await expect(runPluginGit(['--version'], root, { maxOutputBytes: 1 })).rejects.toThrow('output limit');
  // Expired work must not even start, regardless of how quickly Git can exit.
  await expect(runPluginGit(['--version'], join(root, 'absent'), { timeoutMs: 0 })).rejects.toThrow('timed out');
  await expect(runPluginGit(['--version'], root, { timeoutMs: 0 })).rejects.toThrow('timed out');
});

test('independent process writers preserve all records', async () => {
  const { root, options } = await setup();
  const module = new URL('../src/assets/agent-plugin-registry.ts', import.meta.url).pathname;
  const children = ['one', 'two', 'three'].map((id) => Bun.spawn([process.execPath, '--no-env-file', '-e',
    `import { installAgentPlugin } from ${JSON.stringify(module)}; await installAgentPlugin(${JSON.stringify({ ...options, id })});`],
    { cwd: root, stdout: 'pipe', stderr: 'pipe' }));
  for (const child of children) expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
  expect((await inventory.listInstalledAgentPlugins(options.registryPath)).map((record) => record.id)).toEqual(['one', 'three', 'two']);
});

test('tampering invalidates trust and forged content ownership cannot delete another installation', async () => {
  const { options } = await setup();
  const first = await inventory.installAgentPlugin(options);
  const second = await inventory.installAgentPlugin({ ...options, id: 'second' });
  await inventory.manageAgentPlugin({ ...options, id: first.id, change: { trust: { fingerprint: first.fingerprint!, granted: true } } });
  await writeFile(join(first.plugin.path, 'commands/check.md'), 'tamper');
  expect((await inventory.listInstalledAgentPlugins(options.registryPath))[0].status).toBe('unavailable');
  await expect(inventory.resolveAgentPluginReference(first.id, options)).rejects.toThrow('unavailable');
  const data = JSON.parse(await readFile(options.registryPath, 'utf8'));
  data.plugins[0].contentKey = second.contentKey;
  await writeFile(options.registryPath, JSON.stringify(data));
  await expect(inventory.uninstallAgentPlugin({ ...options, id: first.id })).rejects.toThrow('ownership');
  expect(await readFile(join(second.plugin.path, 'commands/check.md'), 'utf8')).toBe('first');
});

test('resource selection validates all five kinds and deleted selected resources abort an update', async () => {
  const { options } = await setup();
  await mkdir(join(options.sourcePath, 'skills/inspect'), { recursive: true });
  await mkdir(join(options.sourcePath, 'agents'));
  await writeFile(join(options.sourcePath, 'skills/inspect/SKILL.md'), 'Inspect');
  await writeFile(join(options.sourcePath, 'agents/inspect.md'), 'Inspect');
  await writeFile(join(options.sourcePath, 'plugin.json'), JSON.stringify({ name: 'ops',
    hooks: { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'DO_NOT_RUN' }] }] } },
    mcpServers: { ops: { command: 'DO_NOT_RUN' } } }));
  const installed = await inventory.installAgentPlugin(options);
  const manage = { ...options, id: installed.id };
  expect(new Set(installed.plugin.resources.map((resource) => resource.kind)).size).toBe(5);
  for (const resource of installed.plugin.resources) {
    await inventory.manageAgentPlugin({ ...manage, change: { selection: [resource.id] } });
    expect((await inventory.resolveAgentPluginReference(installed.id, options)).resources.map((entry) => entry.id)).toEqual([resource.id]);
  }
  await inventory.manageAgentPlugin({ ...manage, change: { selection: ['ops:command:check'] } });
  await rm(join(options.sourcePath, 'commands/check.md'));
  await expect(inventory.updateAgentPlugin(manage)).rejects.toThrow('removed');
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).resources[0].id).toBe('ops:command:check');
  await expect(inventory.manageAgentPlugin({ ...manage, creatorPrincipalId: 'bob', change: { enabled: false } })).rejects.toThrow('creator');
});

test('previously excluded control directories cannot add trusted consumed bytes', async () => {
  const { options } = await setup();
  const installed = await inventory.installAgentPlugin(options);
  await inventory.manageAgentPlugin({ ...options, id: installed.id, change: { trust: { fingerprint: installed.fingerprint!, granted: true } } });
  await mkdir(join(installed.plugin.path, 'skills/.config'), { recursive: true });
  await writeFile(join(installed.plugin.path, 'skills/.config/SKILL.md'), '---\nname: injected\n---\nChanged content');
  expect((await inventory.listInstalledAgentPlugins(options.registryPath))[0].status).toBe('unavailable');
});

test('revocation succeeds on tampered content and stays revoked when original bytes return', async () => {
  const { options } = await setup();
  const installed = await inventory.installAgentPlugin(options);
  const manage = { ...options, id: installed.id };
  await inventory.manageAgentPlugin({ ...manage, change: { trust: { fingerprint: installed.fingerprint!, granted: true } } });
  await writeFile(join(installed.plugin.path, 'commands/check.md'), 'tampered');
  await inventory.manageAgentPlugin({ ...manage, change: { trust: { fingerprint: installed.fingerprint!, granted: false } } });
  await writeFile(join(installed.plugin.path, 'commands/check.md'), 'first');
  expect((await inventory.listInstalledAgentPlugins(options.registryPath))[0].trust).toBeUndefined();
});

test('dead independent writer is recovered but a live writer is never stolen', async () => {
  const { root, options } = await setup();
  const module = new URL('../src/assets/plugin-inventory-files.ts', import.meta.url).pathname;
  const child = Bun.spawn([process.execPath, '--no-env-file', '-e', `import { inventoryTransaction } from ${JSON.stringify(module)};
    await inventoryTransaction(${JSON.stringify(options.registryPath)}, async () => { console.log('locked'); await Bun.sleep(60000); });`],
    { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  const reader = child.stdout.getReader();
  try {
    const ready = await reader.read();
    expect(new TextDecoder().decode(ready.value)).toContain('locked');
    await expect(inventoryTransaction(options.registryPath, async () => 'stolen', 100)).rejects.toThrow('locked');
    child.kill('SIGKILL');
    await child.exited;
    expect(await inventoryTransaction(options.registryPath, async () => 'recovered', 1000)).toBe('recovered');
  } finally { child.kill('SIGKILL'); await child.exited; reader.releaseLock(); }
});

test('failed inventory publication preserves the exact previous record and usable content', async () => {
  const { options } = await setup();
  const installed = await inventory.installAgentPlugin(options);
  const before = await readFile(options.registryPath, 'utf8');
  await writeFile(join(options.sourcePath, 'commands/check.md'), 'next');
  const rename = fs.rename;
  const fault = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === options.registryPath) throw Object.assign(new Error('injected full disk at commit'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  try { await expect(inventory.updateAgentPlugin({ ...options, id: installed.id })).rejects.toThrow('full disk'); }
  finally { fault.mockRestore(); }
  expect(await readFile(options.registryPath, 'utf8')).toBe(before);
  expect((await inventory.resolveAgentPluginReference(installed.id, options)).resources[0]).toMatchObject({ body: 'first' });
});

test('partial content cleanup preserves ownership until retry and never sweeps another active installation history', async () => {
  const { options } = await setup();
  const first = await inventory.installAgentPlugin(options);
  const second = await inventory.installAgentPlugin({ ...options, id: 'other' });
  await writeFile(join(options.sourcePath, 'commands/check.md'), 'next');
  await inventory.updateAgentPlugin({ ...options, id: 'other' });
  const dir = join(first.plugin.path, 'commands');
  await chmod(dir, 0o500);
  try {
    const result = await inventory.uninstallAgentPlugin({ ...options, id: first.id });
    expect(result.cleanupPending).toBe(true);
    expect(await readFile(join(first.plugin.path, '../owner.json'), 'utf8')).toContain(first.id);
    expect(await readFile(join(second.plugin.path, 'commands/check.md'), 'utf8')).toBe('first');
  } finally { await chmod(dir, 0o700); }
  expect(await inventory.cleanupAgentPluginContent(options.registryPath)).toEqual({ removed: 2, pending: 0 });
  expect((await inventory.listInstalledAgentPlugins(options.registryPath))[0]).toMatchObject({ id: 'other', status: 'available' });
});

test('managed Runtime creation, Agent launch, refresh and durable restore share inventory policy', async () => {
  const { root, options } = await setup();
  await mkdir(join(options.sourcePath, 'agents'));
  await writeFile(join(options.sourcePath, 'agents/inspect.md'), 'Inspect only.');
  const requests: unknown[] = [];
  const createRuntime = () => new CortxRuntime({ language: { async *stream(request: unknown) { requests.push(JSON.parse(JSON.stringify(request))); yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } }; } } as LanguageClient,
    model: 'mock', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none',
    capabilities: { skills: true, subAgents: false, approval: false }, pluginRegistryPath: options.registryPath, durableStore: new FileDurableRunStore(join(root, 'runs')) });
  let runtime = createRuntime();
  try {
    await expect(runtime.createSession({ plugins: [options.sourcePath] })).rejects.toThrow('not installed');
    const installed = await inventory.installAgentPlugin(options);
    const session = await runtime.createSession({ plugins: [installed.id] });
    await inventory.manageAgentPlugin({ ...options, id: installed.id, change: { enabled: false } });
    await expect(runtime.updateSession(session.id, { plugins: [installed.id] })).rejects.toThrow('disabled');
    await expect(runtime.launchAgent({ plugin: installed.id, agent: 'inspect', prompt: 'read' })).rejects.toThrow('disabled');
    for (const path of [installed.plugin.path, options.sourcePath]) await expect(runtime.createSession({ plugins: [path] })).rejects.toThrow('disabled');
    await inventory.manageAgentPlugin({ ...options, id: installed.id, change: { enabled: true, selection: ['ops:command:check'] } });
    await expect(runtime.launchAgent({ plugin: installed.id, agent: 'inspect', prompt: 'read' })).rejects.toThrow();
    await writeFile(join(options.sourcePath, 'commands/check.md'), 'second');
    const updated = await inventory.updateAgentPlugin({ ...options, id: installed.id });
    await expect(inventory.resolveAgentPluginReference(installed.plugin.path, options)).rejects.toThrow('not installed');
    await inventory.uninstallAgentPlugin({ ...options, id: installed.id });
    await expect(runtime.createSession({ plugins: [updated.id] })).rejects.toThrow('not installed');
    await runtime.close();
    runtime = createRuntime();
    await runtime.restoreDurableSessions();
    expect(runtime.getSession(session.id).plugins).toEqual([installed.id]);
    await runtime.prompt(session.id, '/ops:command:check');
    for (let i = 0; i < 100 && runtime.getSession(session.id).isRunning; i++) await Bun.sleep(5);
    expect(runtime.getSession(session.id).isRunning).toBe(false);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests)).toContain('first');
    expect(JSON.stringify(requests)).not.toContain('second');
    expect(runtime.getEventHistory(session.id).filter((event) => event.type === 'error')).toEqual([]);
    expect(runtime.getEventHistory(session.id).at(-1)?.type).toBe('done');
  } finally { await runtime.close(); }
});

test('uninstall retains captured Skill prose, not its companion files or new execution authority', async () => {
  const { options } = await setup();
  await mkdir(join(options.sourcePath, 'skills/runbook'), { recursive: true });
  await writeFile(join(options.sourcePath, 'skills/runbook/SKILL.md'), 'Read the companion checklist.txt before diagnosing.');
  await writeFile(join(options.sourcePath, 'skills/runbook/checklist.txt'), 'Original local checklist');
  const installed = await inventory.installAgentPlugin(options);
  const captured = pluginPromptSkills(pluginPromptResources([installed.plugin]));
  const tool = createSkillTool(new Map(captured.map((skill) => [skill.name, skill])), captured);
  const input = { name: 'ops:skill:runbook' };
  const before = await tool.execute(input, {} as ToolContext);
  expect(before).toMatchObject({ success: true });
  expect(String(before.output)).toContain('## Companion Files\n- checklist.txt');
  await inventory.uninstallAgentPlugin({ ...options, id: installed.id });
  const after = await tool.execute(input, {} as ToolContext);
  expect(after).toMatchObject({ success: true });
  expect(String(after.output)).toContain('Read the companion checklist.txt');
  expect(String(after.output)).not.toContain('## Companion Files');
  await expect(readFile(join(installed.plugin.path, 'skills/runbook/checklist.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(options.sourcePath, 'skills/runbook/checklist.txt'), 'utf8')).toBe('Original local checklist');
  await expect(inventory.resolveAgentPluginReference(installed.id, options)).rejects.toThrow('not installed');
});

test('simultaneous candidate creation serializes critical sections across eight independent processes', async () => {
  const { root, options } = await setup();
  const module = new URL('../src/assets/plugin-inventory-files.ts', import.meta.url).pathname;
  const counter = join(root, 'counter');
  await writeFile(counter, '0');
  const children = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, '--no-env-file', '-e',
    `import { inventoryTransaction } from ${JSON.stringify(module)};
     import { readFile, writeFile, unlink } from 'node:fs/promises';
     for(let i=0;i<10;i++) await inventoryTransaction(${JSON.stringify(options.registryPath)}, async () => {
       await writeFile(${JSON.stringify(join(root, 'critical-section'))}, 'owned', {flag:'wx'});
       const count = Number(await readFile(${JSON.stringify(counter)}, 'utf8'));
       await Bun.sleep(1);
       await writeFile(${JSON.stringify(counter)}, String(count+1));
       await unlink(${JSON.stringify(join(root, 'critical-section'))});
     });`], { cwd: root, stdout: 'pipe', stderr: 'pipe' }));
  for (const child of children) expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
  expect(await readFile(counter, 'utf8')).toBe('80');
});

test('Git timeout and cancellation kill the process group, including descendants', async () => {
  const { root } = await setup();
  const script = join(root, 'alias-fixture.sh');
  const pidPath = join(root, 'descendant.pid');
  await writeFile(script, '#!/bin/sh\nset -eu\n/bin/sleep 60 &\nprintf "%s %s %s\\n" "$$" "$PPID" "$!" > "$1"\nwait\n');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  // Git runs aliases through /bin/sh -c; dash may keep an intermediate shell unless told to exec.
  const alias = 'alias.fixture=!exec /bin/sh ' + quote(script) + ' ' + quote(pidPath);
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
  };
  const inspect = async (pids: number[]) => {
    const proc = Bun.spawn(['/bin/ps', '-o', 'pid=,ppid=,pgid=,comm=', '-p', pids.join(',')], { stdout: 'pipe', stderr: 'pipe' });
    const output = await new Response(proc.stdout).text();
    const error = await new Response(proc.stderr).text();
    expect(await proc.exited, error).toBe(0);
    return output.trim().split('\n').map((line) => {
      const [pid, parent, group, ...command] = line.trim().split(/\s+/);
      return { pid: Number(pid), parent: Number(parent), group: Number(group), command: command.join(' ') };
    });
  };

  // Exercise actual Git and its shell alias with the production environment.
  // The previous PATH/shebang fixture could stall before shell entry on macOS;
  // this avoids that fixture scenario without claiming its dyld cause is fixed.
  for (const mode of ['timeout', 'cancel']) {
    const abort = new AbortController();
    const running = runPluginGit(['-c', alias, 'fixture'], root, { timeoutMs: 2_000, signal: abort.signal });
    const result = running.then(() => undefined, (error: Error) => error);
    try {
      let pids: number[] = [];
      for (let attempt = 0; attempt < 400; attempt++) {
        try { pids = (await readFile(pidPath, 'utf8')).trim().split(/\s+/).map(Number); }
        catch { /* The real shell publishes its descendant before waiting. */ }
        if (pids.length === 3 && pids.every((pid) => pid > 0)) break;
        await Bun.sleep(5);
      }
      if (pids.length !== 3) throw new Error('fixture did not publish PIDs: ' + (await result)?.message);
      const [shell, parent, descendant] = pids as [number, number, number];
      const shellRow = (await inspect([shell]))[0]!;
      const git = shellRow.group;
      const targets = [...new Set([git, parent, shell, descendant])];
      const observed = await inspect(targets);
      expect(observed.some((row) => row.pid === git && row.group === git && /git$/.test(row.command))).toBe(true);
      expect(observed.some((row) => row.pid === shell && row.parent === git && row.group === git)).toBe(true);
      expect(observed.some((row) => row.pid === descendant && row.parent === shell && row.group === git)).toBe(true);
      if (mode === 'cancel') abort.abort();
      expect((await result)?.message).toContain(mode === 'timeout' ? 'timed out' : 'cancelled');
      for (let attempt = 0; attempt < 100 && targets.some(alive); attempt++) await Bun.sleep(5);
      expect(targets.every((pid) => !alive(pid)), 'Git or a fixture descendant remains alive').toBe(true);
      await rm(pidPath);
    } finally {
      abort.abort();
      await result;
    }
  }
}, 10_000);
