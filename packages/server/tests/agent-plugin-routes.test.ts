import { afterEach, beforeEach, describe, expect, test, spyOn } from 'bun:test';
import * as fs from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { FileDurableRunStore, ProjectDomain } from '@cortx-ai/runtime';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server.js';
import type { ServerConfig } from '../src/types.js';
import { CortxApiClient } from '../../client/src/session/api-client.js';
import { RemoteRuntimeClient } from '../../client/src/session/remote-runtime-client.js';

let root: string;
let allowed: string;
let source: string;
let project: ProjectDomain;
let handle: ServerRuntimeHandle;
let requests: unknown[];
let config: ServerConfig;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-plugin-http-')));
  allowed = join(root, 'allowed');
  source = join(allowed, 'ops');
  await mkdir(join(source, 'agents'), { recursive: true });
  await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'ops', mcpServers: { private: { command: 'never-run', env: { TOKEN: 'never-expose-secret' } } } }));
  await writeFile(join(source, 'agents', 'inspect.md'), '---\ntools: []\nmodel: role-model\napprovalMode: full-access\n---\nInspect incidents, read-only.');
  project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: `plugins:${crypto.randomUUID()}`, root, secretsBackend: new MemoryPluginSecretsBackend('plugin-http') }) });
  await project.start();
  requests = [];
  config = {
    apiKey: 'root-key', apiKeys: [{ id: 'user', key: 'user-key', allowedWorkspaceRoots: [allowed], approvalMode: 'deny', capabilities: { subAgents: false } }],
    projectDomain: project, model: 'host-model', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
    toolMode: 'none', workspaceProviderRequired: false, approvalMode: 'deny', capabilities: { subAgents: false }, automationSchedulerIntervalMs: false,
    language: { async *stream(request: unknown) { requests.push(request); yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } }; } } as ServerConfig['language'],
  };
  handle = createServerRuntime(config);
});
afterEach(async () => { await handle.close(); await project.close(); await rm(root, { recursive: true, force: true }); });

function request(path: string, body?: unknown, key = 'user-key', method = body === undefined ? 'GET' : 'POST') {
  return handle.app.request(path, { method, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, { remoteAddress: '127.0.0.1' });
}
async function install(id = 'ops-install', key = 'user-key') {
  const response = await request('/agent-plugins/install', { path: source, id }, key);
  expect(response.status).toBe(201);
  return (await response.json()).plugin;
}

describe('Agent Plugin HTTP resource contract', () => {
  test('create binds an idle Agent through the same ownership and principal boundary', async () => {
    await install();
    const response = await request('/sessions', { workingDirectory: allowed, agent: { plugin: 'ops-install', id: 'inspect' }, creatorPrincipalId: 'forged' });
    expect(response.status).toBe(201);
    const { session } = await response.json();
    expect(session).toMatchObject({ agent: 'ops:agent:inspect', plugins: ['ops-install'], creatorPrincipalId: 'user', approvalMode: 'deny', isRunning: false, promptHistory: [] });
    expect(session.system).toContain('Inspect incidents');
    expect(requests).toEqual([]);
    for (const agent of [null, {}, { plugin: '', id: 'inspect' }, { plugin: 'ops-install', id: 'inspect', trusted: true }]) {
      expect((await request('/sessions', { workingDirectory: allowed, agent })).status).toBe(400);
    }
    expect((await request(`/sessions/${session.id}`, { agent: { plugin: 'ops-install', id: 'inspect' } }, 'user-key', 'PATCH')).status).toBe(400);
    expect((await request('/agents/launch', { plugin: 'ops-install', agent: 'inspect', prompt: 'Inspect', session: { workingDirectory: allowed, agent: { plugin: 'ops-install', id: 'inspect' } } })).status).toBe(400);
    await install('admin-owned', 'root-key');
    expect((await request('/sessions', { workingDirectory: allowed, agent: { plugin: 'admin-owned', id: 'inspect' } })).status).toBe(403);
    expect(handle.runtime.listSessions()).toHaveLength(1);
  });
  test('installation uses the canonical path that passed source authorization', async () => {
    const alias = join(allowed, 'alias');
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'plugin.json'), '{"name":"ops","version":"outside"}');
    await symlink(source, alias);
    const original = fs.realpath;
    let changed = false;
    const spy = spyOn(fs, 'realpath').mockImplementation(async (...args: Parameters<typeof realpath>) => {
      const result = await original(...args);
      if (String(args[0]) === alias && !changed) {
        changed = true;
        await rm(alias);
        await symlink(outside, alias);
      }
      return result;
    });
    try {
      const response = await request('/agent-plugins/install', { path: alias });
      expect(response.status).toBe(201);
      expect((await response.json()).plugin.version).toBeUndefined();
      expect(changed).toBe(true);
    } finally { spy.mockRestore(); }
  });
  test('update binds source authorization to the inspected installation across an admin change', async () => {
    await install();
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'plugin.json'), '{"name":"ops","version":"admin"}');
    let reached!: () => void;
    let release!: () => void;
    const authorized = new Promise<void>((resolve) => { reached = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const original = fs.realpath;
    let paused = false;
    const spy = spyOn(fs, 'realpath').mockImplementation(async (...args: Parameters<typeof realpath>) => {
      const result = await original(...args);
      if (String(args[0]) === source && !paused) { paused = true; reached(); await resume; }
      return result;
    });
    const pending = request('/agent-plugins/ops-install/update', {});
    try {
      await Promise.race([authorized, Bun.sleep(2000).then(() => { throw new Error('source authorization barrier not reached'); })]);
      const changed = await request('/agent-plugins/ops-install/update', { path: outside }, 'root-key');
      expect(changed.status).toBe(200);
      release();
      expect((await pending).status).toBe(409);
      expect((await (await request('/agent-plugins')).json()).plugins[0].version).toBe('admin');
    } finally { release(); await pending; spy.mockRestore(); }
  });
  test('Web and remote clients use the same resource catalog and explicit task launch', async () => {
    const fetcher = (input: string | URL | Request, init?: RequestInit) => handle.app.request(input, init, { remoteAddress: '127.0.0.1' });
    const web = new CortxApiClient('user-key', 'http://localhost', fetcher as typeof fetch);
    const remote = new RemoteRuntimeClient({ apiKey: 'user-key', baseUrl: 'http://localhost', fetch: fetcher });
    try {
      for (const client of [web, remote]) {
        const plugin = await client.installAgentPlugin({ path: source, id: 'shared' });
        expect(plugin).toMatchObject({ id: 'shared', status: 'available' });
        expect(await client.listAgentPlugins()).toHaveLength(1);
        const [agent] = await client.listAgents();
        const session = await client.launchAgent({ plugin: agent.plugin, agent: agent.id, prompt: 'Inspect the current incident.', session: { workingDirectory: allowed } });
        expect(session.plugins).toEqual(['shared']);
        expect(session.agent).toBe(agent.id);
        expect(session.promptHistory).toEqual(['Inspect the current incident.']);
        expect(session.system).toContain('Inspect incidents, read-only.');
        expect(session.system).not.toContain('Inspect the current incident.');
      }
    } finally { await remote.close(); }
  });

  test('one inventory projects Plugins and Agents without exposing executable declarations', async () => {
    const plugin = await install();
    expect(plugin).toMatchObject({ id: 'ops-install', name: 'ops', status: 'available', resources: [{ id: 'ops:agent:inspect', kind: 'agent', name: 'inspect' }, { id: expect.any(String), kind: 'mcp', name: 'private' }] });
    const response = await request('/agent-plugins');
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain('never-expose-secret');
    expect(text).not.toContain('never-run');
    expect(text).not.toContain('Inspect incidents');
    expect(JSON.parse(text).plugins).toHaveLength(1);
    expect(await (await request('/agents')).json()).toMatchObject({ agents: [{ id: 'ops:agent:inspect', plugin: 'ops-install', name: 'inspect' }] });
  });

  test('launch requires independent task input, applies principal bounds and keeps server-owned identity', async () => {
    await install();
    const response = await request('/agents/launch', { plugin: 'ops-install', agent: 'ops:agent:inspect', prompt: 'Explain this incident.', session: { workingDirectory: allowed, model: 'selected-model', creatorPrincipalId: 'forged', metadata: { serverProfileId: 'forged' } } });
    expect(response.status).toBe(201);
    const { session } = await response.json();
    expect(session).toMatchObject({ creatorPrincipalId: 'user', workingDirectory: allowed, model: 'selected-model', approvalMode: 'deny', agent: 'ops:agent:inspect', plugins: ['ops-install'] });
    expect(session.system).toContain('Inspect incidents');
    expect(session.system).not.toContain('Explain this incident.');
    expect(session.promptHistory).toEqual(['Explain this incident.']);
    expect(session.metadata.serverProfileId).not.toBe('forged');
    for (let i = 0; i < 100 && handle.runtime.getSession(session.id).isRunning; i++) await Bun.sleep(5);
    expect(JSON.stringify(requests)).toContain('Explain this incident.');
    for (const body of [
      { plugin: 'ops-install', agent: 'ops:agent:inspect' },
      { plugin: 'ops-install', agent: 'ops:agent:inspect', prompt: ' ' },
      { plugin: 'ops-install', agent: 'missing', prompt: 'test', session: { workingDirectory: allowed } },
    ]) expect((await request('/agents/launch', body)).status).toBe(400);
    expect(handle.runtime.listSessions()).toHaveLength(1);
    expect((await request('/agents/launch', { plugin: 'ops-install', agent: 'inspect', prompt: 'test', session: { workingDirectory: allowed, approvalMode: 'full-access' } })).status).toBe(403);
  });

  test('session creation and update authorize every Plugin path and reject unowned installation IDs', async () => {
    await install('admin-owned', 'root-key');
    expect(await (await request('/agent-plugins')).json()).toEqual({ plugins: [] });
    expect(await (await request('/agents')).json()).toEqual({ agents: [] });
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'plugin.json'), '{"name":"outside"}');
    for (const plugin of [outside, 'admin-owned']) {
      expect((await request('/sessions', { workingDirectory: allowed, plugins: [plugin] })).status).toBe(plugin === outside ? 400 : 403);
      expect((await request('/agents/launch', { plugin, agent: 'inspect', prompt: 'test', session: { workingDirectory: allowed } })).status).toBe(plugin === outside ? 400 : 403);
    }
    const { session } = await (await request('/sessions', { workingDirectory: allowed })).json();
    expect((await request(`/sessions/${session.id}`, { plugins: [outside] }, 'user-key', 'PATCH')).status).toBe(400);
    expect(handle.runtime.getSession(session.id).plugins ?? []).toEqual([]);
    expect((await request('/agent-plugins/install', { path: source, id: 'admin-owned' })).status).toBe(403);
  });

  test('unavailable sources remain visible and corrupt requests do not start sessions', async () => {
    const installed = await install();
    const records = JSON.parse(await readFile(join(root, '.cortx/agent-plugins/registry.json'), 'utf8'));
    await rm(join(root, '.cortx/agent-plugins/registry.json.content', records.plugins.find((entry: { id: string }) => entry.id === installed.id).contentKey, 'files/plugin.json'));
    expect(await (await request('/agent-plugins')).json()).toMatchObject({ plugins: [{ id: 'ops-install', status: 'unavailable', resources: [] }] });
    expect(await (await request('/agents')).json()).toEqual({ agents: [] });
    expect((await request('/agents/launch', { plugin: 'ops-install', agent: 'inspect', prompt: 'test', session: { workingDirectory: allowed } })).status).toBe(400);
    expect(handle.runtime.listSessions()).toEqual([]);
    expect(await readFile(join(source, 'agents', 'inspect.md'), 'utf8')).toContain('Inspect incidents');
  });

  test('capabilities require boolean fields on launch, create and update before applying ceilings', async () => {
    await writeFile(join(source, 'agents', 'inspect.md'), 'Inspect incidents.');
    await install();
    const { session } = await (await request('/sessions', { workingDirectory: allowed })).json();
    const invalid = [null, [], 'true', 1, ...['skills', 'subAgents', 'approval'].flatMap((key) =>
      ['true', 'false', 0, 1, null, {}, []].map((value) => ({ [key]: value })))];
    for (const capabilities of invalid) {
      const options = { workingDirectory: allowed, capabilities };
      expect((await request('/agents/launch', { plugin: 'ops-install', agent: 'inspect', prompt: 'Inspect.', session: options })).status).toBe(400);
      expect((await request('/sessions', options)).status).toBe(400);
      expect((await request(`/sessions/${session.id}`, { capabilities }, 'user-key', 'PATCH')).status).toBe(400);
    }
    expect((await request('/agents/launch', { plugin: 'ops-install', agent: 'inspect', prompt: 'Inspect.', session: { workingDirectory: allowed, capabilities: { subAgents: true } } })).status).toBe(403);
    expect(handle.runtime.listSessions()).toHaveLength(1);
    expect(requests).toEqual([]);
  });

  test('source authorization is separate from owned snapshot visibility after source relocation', async () => {
    const unrelated = join(allowed, 'unrelated');
    await mkdir(unrelated);
    await writeFile(join(unrelated, 'plugin.json'), '{"name":"unrelated"}');
    expect((await request('/agent-plugins/install', { path: unrelated, id: 'unrelated' })).status).toBe(201);
    await handle.close();
    const alias = join(root, 'alias');
    await symlink(allowed, alias);
    handle = createServerRuntime({ ...config, apiKeys: [{ id: 'user', key: 'user-key', allowedWorkspaceRoots: [join(alias, 'ops')] }] });
    expect((await request('/agent-plugins/install', { path: join(alias, 'ops'), id: 'ops-install' })).status).toBe(201);
    // The inventory stores the canonical source, while this principal grants an alias root.
    expect((await request('/agent-plugins/ops-install/update', {})).status).toBe(200);
    expect((await request('/agent-plugins/ops-install/update', { path: unrelated })).status).toBe(403);
    expect((await request('/agents')).status).toBe(200);
    await rename(source, join(allowed, 'moved'));
    const plugins = await request('/agent-plugins');
    expect(plugins.status).toBe(200);
    const inventory = await plugins.json();
    expect(inventory.plugins.find((entry: { id: string }) => entry.id === 'ops-install')).toMatchObject({ status: 'available' });
    expect(inventory.plugins).toHaveLength(2);
    expect(JSON.stringify(inventory)).not.toContain(root);
    const agents = await request('/agents');
    expect(agents.status).toBe(200);
    expect(await agents.json()).toMatchObject({ agents: [{ id: 'ops:agent:inspect' }] });
    expect((await request('/agents/launch', { plugin: 'ops-install', agent: 'inspect', prompt: 'Inspect.', session: { workingDirectory: join(alias, 'ops') } })).status).toBe(403);
    expect(handle.runtime.listSessions()).toEqual([]);
  });

  test('a missing root does not hide available Plugins in another allowed root', async () => {
    await install();
    await handle.close();
    handle = createServerRuntime({ ...config, apiKeys: [{ id: 'user', key: 'user-key', allowedWorkspaceRoots: [join(root, 'missing'), allowed] }] });
    const plugins = await request('/agent-plugins');
    expect(plugins.status).toBe(200);
    expect(await plugins.json()).toMatchObject({ plugins: [{ id: 'ops-install', status: 'available' }] });
    expect(await (await request('/agents')).json()).toMatchObject({ agents: [{ id: 'ops:agent:inspect' }] });
  });

  test('Agent launch preserves host storage failures as server errors', async () => {
    await install();
    await handle.close();
    const durableStore = new FileDurableRunStore(join(root, 'runs'));
    durableStore.saveRuntimeSession = async () => { throw Object.assign(new Error('storage full'), { code: 'ENOSPC' }); };
    handle = createServerRuntime({ ...config, durableStore });
    const response = await request('/agents/launch', { plugin: 'ops-install', agent: 'inspect', prompt: 'Inspect.', session: { workingDirectory: allowed } });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: 'runtime_failure' } });
    expect(handle.runtime.listSessions()).toEqual([]);
  });

  test('old external distribution endpoints are removed', async () => {
    for (const path of ['/agent-specs', '/skill-packs']) expect((await request(path)).status).toBe(404);
    for (const path of ['/agent-specs/launch', '/skill-packs/install']) expect((await request(path, {})).status).toBe(404);
  });

  test('the canonical inventory reads legacy metadata once and writes only the new location', async () => {
    const legacyPath = join(root, '.cortx', 'skill-packs', 'registry.json');
    const legacy = JSON.stringify({ schemaVersion: 1, packs: [{ schemaVersion: 1, id: 'old-install', name: 'ops', sourcePath: source, installedAt: 1, creatorPrincipalId: 'user' }] });
    await mkdir(join(root, '.cortx', 'skill-packs'), { recursive: true });
    await writeFile(legacyPath, legacy);
    expect(await (await request('/agent-plugins')).json()).toMatchObject({ plugins: [{ id: 'old-install' }] });
    await install('new-install');
    expect((await (await request('/agent-plugins')).json()).plugins).toHaveLength(2);
    expect(await readFile(legacyPath, 'utf8')).toBe(legacy);
    expect(JSON.parse(await readFile(join(root, '.cortx', 'agent-plugins', 'registry.json'), 'utf8'))).toMatchObject({ schemaVersion: 3, plugins: expect.any(Array) });
  });
});
