import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { ProjectDomain, ProductDomainService, MemoryProductDomainRepository } from '@cortx-ai/runtime';
import { createServerRuntime } from '../src/server.js';
import { authorizeWebExtensionAssets, WebExtensionHost } from '../src/web-extension-host.js';
import { WebExtensionRuntime } from '../../client/src/web-extension.js';
import { createHttpConnection } from '../../client/src/http/http-client.js';
import type { UiItem } from '@cortx-ai/sdk/ui';
import Ajv2020 from 'ajv/dist/2020.js';
import { generateUiOpenApi } from '../../../scripts/generate-ui-openapi.js';

test('mixed Web modules keep panels and commands when renderer conflicts are suppressed and recover after removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-mixed-conflict-'));
  const items: UiItem[] = [
    { id: 'panel', title: 'Panel', kind: 'panel', scope: 'application' },
    { id: 'settings', title: 'Settings', kind: 'settings', scope: 'application' },
    { id: 'report', title: 'Report', kind: 'tool', match: 'diagnose', scope: 'session' },
    { id: 'message', title: 'Message', kind: 'message', match: 'assistant', scope: 'session' },
  ];
  // Actual prebuilt module import/registration; element below is a unit-test stub,
  // not browser DOM or native visibility evidence.
  const source = `export function activate(host) {
    for (const id of ['panel', 'settings', 'report', 'message']) host.register(id, ({element}) => {
      element.textContent = id; return { update(projection) { element.textContent = id + ':' + projection.sessionId; }, dispose() { element.replaceChildren(); } };
    });
  }`;
  await writeFile(join(root, 'entry.js'), source);
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'mixed-conflict', root, secretsBackend: new MemoryPluginSecretsBackend('mixed-conflict') }) });
  let calls = 0;
  for (const id of ['one', 'two']) await project.register({ manifest: { manifestVersion: 1, id, name: id, version: '1', runtime: { main: 'inline' }, contributes: { 'web.extension': [{ id: 'web', executable: true }], 'runtime.command': [{ id: 'command', executable: true }] } }, setup(ctx) {
    ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: structuredClone(items) }) });
    ctx.bind({ type: 'runtime.command', id: 'command', factory: () => ({ name: `/${id}`, description: id, handler() { calls++; } }) });
  } });
  const grants = await Promise.all(['one', 'two'].map(id => authorizeWebExtensionAssets(project, `${id}/web`, { root, files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript' }] })));
  const setEnabled = async (enabled: boolean) => { const result = await project.registry[enabled ? 'enable' : 'disable']('two'); if (!result.accepted) throw new Error('Mutation rejected'); expect((await result.operation.wait()).status).toBe('succeeded'); };
  await setEnabled(false);
  const handle = createServerRuntime({ apiKey: 'mixed-key', apiKeys: [{ id: 'restricted', key: 'restricted-key', allowedContributions: ['one/web', 'one/command'] }], projectDomain: project,
    productDomainService: new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] }),
    language: { async *stream() { throw new Error('No model calls'); } } as never, model: 'fixture', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], workspaceProviderRequired: false, toolMode: 'none', automationSchedulerIntervalMs: false, webExtensionAssets: grants });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 255, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const baseUrl = `http://127.0.0.1:${socket.port}`;
  let client: WebExtensionRuntime | undefined;
  const until = async (predicate: () => boolean) => { const deadline = Date.now() + 1500; while (!predicate() && Date.now() < deadline) await Bun.sleep(5); expect(predicate()).toBe(true); };
  const element = () => { const target = { textContent: '', replaceChildren() { target.textContent = ''; } }; return target as unknown as HTMLElement; };
  try {
    const created = await fetch(`${baseUrl}/projects`, { method: 'POST', headers: { Authorization: 'Bearer restricted-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ commandId: 'mixed', title: 'Mixed', workspacePath: root }) });
    const { project: owned } = await created.json() as { project: { projectId: string } };
    client = new WebExtensionRuntime(createHttpConnection('restricted-key', baseUrl), owned.projectId); client.start();
    await until(() => client!.getSnapshot().items.length === 4);
    const oldReport = client.getSnapshot().items.find(item => item.item.id === 'report')!;
    const oldPanel = client.getSnapshot().items.find(item => item.item.id === 'panel')!;
    const oldElement = element(); await client.mount(oldPanel, oldElement, {}, () => {}); expect(oldElement.textContent).toBe('panel');
    await setEnabled(true); await client.refresh();
    await until(() => client!.getSnapshot().items.length === 2);
    expect(client.getSnapshot().items.map(item => item.item.id).sort()).toEqual(['panel', 'settings']);
    expect(client.getSnapshot().items[0].descriptor.suppressedItemIds).toEqual(['report', 'message']);
    const directory = await (await fetch(`${baseUrl}/projects/${owned.projectId}/ui`, { headers: { Authorization: 'Bearer restricted-key' } })).json();
    const schemas = new Ajv2020({ strict: false });
    schemas.addSchema({ $id: 'https://fixture.test/mixed-ui', components: generateUiOpenApi().components });
    const conforms = schemas.getSchema('https://fixture.test/mixed-ui#/components/schemas/Directory')!;
    expect(conforms(directory), JSON.stringify(conforms.errors)).toBe(true);
    expect(client.getSnapshot().diagnostics.map(item => item.owner)).toEqual(['one', 'one']);
    expect(JSON.stringify(client.getSnapshot())).not.toContain('"two"');
    expect(oldElement.textContent).toBe('');
    await expect(client.mount(oldReport, element(), {}, () => {})).rejects.toThrow('unavailable');
    const panel = client.getSnapshot().items.find(item => item.item.id === 'panel')!;
    await expect(client.mount({ ...panel, item: { ...panel.item, id: 'report' } }, element(), {}, () => {})).rejects.toThrow('unavailable');
    // A consumer holding the original item must not mutate the host's own
    // declaration alias and thereby turn a panel into a suppressed renderer.
    try { panel.item.id = 'report'; } catch (error) { if (!(error instanceof TypeError)) throw error; }
    const aliasTarget = element(); const aliasMount = await client.mount(panel, aliasTarget, {}, () => {});
    expect(aliasTarget.textContent).toBe('panel'); await aliasMount.dispose();
    const beforeMutation = JSON.stringify(client.getSnapshot());
    for (const mutate of [
      () => { panel.item = { ...panel.item, id: 'report' }; },
      () => { panel.descriptor.items = [{ ...panel.item, id: 'report' }]; },
      () => { panel.descriptor.items.push({ ...panel.item, id: 'report' }); },
      () => { panel.descriptor.suppressedItemIds![0] = 'panel'; },
      () => { panel.descriptor.assets[0].sha256 = 'a'.repeat(64); },
      () => { panel.descriptor.assets = []; },
      () => { (client!.getSnapshot().items as unknown as unknown[]).splice(0, 1); },
      () => { client!.getSnapshot().commands[0].name = '/rewritten'; },
      () => { client!.getSnapshot().connected = false; },
    ]) expect(mutate).toThrow(TypeError);
    expect(JSON.stringify(client.getSnapshot())).toBe(beforeMutation);
    for (const item of client.getSnapshot().items) { const target = element(); const mounted = await client.mount(item, target, {}, () => {}); expect(target.textContent).toBe(item.item.id); await mounted.update?.({ sessionId: 'updated' }); expect(target.textContent).toBe(`${item.item.id}:updated`); await mounted.dispose(); expect(target.textContent).toBe(''); }
    await client.command('/one'); expect(calls).toBe(1);
    await setEnabled(false); await client.refresh(); await until(() => client!.getSnapshot().items.length === 4);
    expect(client.getSnapshot().diagnostics).toEqual([]);
    expect(client.getSnapshot().items[0].descriptor.suppressedItemIds).toBeUndefined();
    const restored = client.getSnapshot().items.find(item => item.item.id === 'report')!;
    const target = element(); const mounted = await client.mount(restored, target, { sessionId: 'session' }, () => {}); expect(target.textContent).toBe('report'); await mounted.dispose(); expect(target.textContent).toBe('');
  } finally { await client?.close(); socket.stop(true); await handle.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});

test('a trusted external Web contribution is served through the authenticated project boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-http-'));
  const assets = join(root, 'assets');
  await mkdir(assets);
  const source = 'export function activate(host) { host.register("panel", () => ({ dispose() {} })); }';
  await writeFile(join(assets, 'entry.js'), source);
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: 'ui-http-test', root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('ui-http'),
  }) });
  await project.register({ manifest: { manifestVersion: 1, id: 'external', name: 'External', version: '1.0.0', runtime: { main: 'inline' }, contributes: {
    'web.extension': [{ id: 'web', executable: true }],
  } }, setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: [{ id: 'panel', title: 'External', kind: 'panel', scope: 'application' }] }) }); } });
  const grant = await authorizeWebExtensionAssets(project, 'external/web', { root: assets, files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript' }] });
  const handle = createServerRuntime({
    apiKey: 'admin-key', apiKeys: [{ id: 'owner', key: 'owner-key' }, { id: 'other', key: 'other-key' }],
    projectDomain: project, productDomainService: new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] }),
    language: { async *stream() { throw new Error('No model calls allowed'); } } as never, model: 'fixture',
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], workspaceProviderRequired: false, toolMode: 'none', automationSchedulerIntervalMs: false,
    webExtensionAssets: [grant],
  });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const request = (path: string, key = 'owner-key', init?: RequestInit) => fetch(`http://127.0.0.1:${socket.port}${path}`, {
    ...init, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  });
  try {
    const created = await request('/projects', 'owner-key', { method: 'POST', body: JSON.stringify({ commandId: 'create-ui', title: 'UI', workspacePath: root }) });
    expect(created.status).toBe(201);
    const { project: owned } = await created.json() as { project: { projectId: string } };
    const path = `/projects/${owned.projectId}/ui`;
    const directoryResponse = await request(path);
    expect(directoryResponse.status).toBe(200);
    const directory = await directoryResponse.json() as { extensions: Array<{ assets: Array<{ path: string; sha256: string }> }> };
    expect(directory.extensions).toHaveLength(1);
    const asset = directory.extensions[0].assets[0];
    const loaded = await request(asset.path);
    expect(loaded.status).toBe(200);
    expect(await loaded.text()).toBe(source);
    expect(loaded.headers.get('content-type')).toContain('javascript');
    expect((await request(path, 'other-key')).status).toBe(403);
    expect((await request(asset.path, 'other-key')).status).toBe(403);
    expect((await request(asset.path, 'bad-key')).status).toBe(401);
    // Immutable generation: modifying disk cannot replace already admitted bytes.
    await writeFile(join(assets, 'entry.js'), 'throw new Error("changed")');
    expect(await (await request(asset.path)).text()).toBe(source);
    const mutation = await project.registry.disable('external');
    if (mutation.accepted) await mutation.operation.wait();
    expect((await request(asset.path)).status).toBe(410);
    const enabled = await project.registry.enable('external');
    if (enabled.accepted) await enabled.operation.wait();
    const restarted = await (await request(path)).json() as typeof directory;
    expect(restarted.extensions).toHaveLength(1);
    expect(restarted.extensions[0].assets[0].path).not.toBe(asset.path);
    expect(await (await request(restarted.extensions[0].assets[0].path)).text()).toBe(source);
    // The same ID is not trust: replacing its executable artifact invalidates the grant.
    await project.register({ manifest: { manifestVersion: 1, id: 'external', name: 'Replacement', version: '2.0.0', runtime: { main: 'inline' }, contributes: {
      'web.extension': [{ id: 'web', executable: true }],
    } }, setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: [] }) }); } });
    expect((await (await request(path)).json() as { extensions: unknown[] }).extensions).toHaveLength(0);
    expect((await request(restarted.extensions[0].assets[0].path)).status).toBe(410);
    // Failed Registry subscriptions must return their connection capacity.
    const subscribe = project.registry.subscribe.bind(project.registry);
    project.registry.subscribe = async () => { throw new Error('Controlled subscribe failure'); };
    for (let i = 0; i < 10; i++) expect((await request(`${path}/events`)).status).toBe(500);
    project.registry.subscribe = subscribe;
    for (let i = 0; i < 10; i++) {
      const lifetime = new AbortController();
      const stream = await request(`${path}/events`, 'owner-key', { signal: lifetime.signal }); expect(stream.status).toBe(200);
      const reader = stream.body!.getReader(); await reader.read(); lifetime.abort(); await reader.cancel().catch(() => undefined);
      // Native fetch cancellation is acknowledged by the loopback server on a
      // later socket turn, not by the local reader.cancel promise itself.
      await Bun.sleep(10);
    }
    const alreadyAborted = new AbortController(); alreadyAborted.abort();
    const abortedResponse = await handle.app.fetch(new Request(`http://127.0.0.1${path}/events`, { headers: { Authorization: 'Bearer owner-key' }, signal: alreadyAborted.signal }), { remoteAddress: '127.0.0.1' });
    expect((await abortedResponse.body!.getReader().read()).done).toBe(true);
    const open = await request(`${path}/events`); const reader = open.body!.getReader(); await reader.read();
    await handle.close();
    expect((await reader.read()).done).toBe(true);
  } finally { socket.stop(true); await handle.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});

test('concurrent UI directory reads instantiate one command and direct execution rejects both conflicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-command-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ui-command', root, secretsBackend: new MemoryPluginSecretsBackend('ui-command') }) });
  let factories = 0; let calls = 0;
  const plugin = (id: string) => ({ manifest: { manifestVersion: 1 as const, id, name: id, version: '1.0.0', runtime: { main: 'inline' }, contributes: { 'runtime.command': [{ id: 'command', executable: true }] } },
    setup(ctx: import('@nerax-ai/plugin').DeclarativePluginContext) { ctx.bind({ type: 'runtime.command', id: 'command', factory: async () => {
      factories++; await Bun.sleep(5); return { name: '/same', description: 'same', handler() { calls++; } };
    } }); },
  });
  const host = new WebExtensionHost(project);
  try {
    await project.register(plugin('one'));
    const [first, second] = await Promise.all([host.directory('project'), host.directory('project')]);
    expect(first.commands).toHaveLength(1); expect(second.commands).toHaveLength(1); expect(factories).toBe(1);
    await host.execute('one/command', first.commands[0].generation, '', new AbortController().signal);
    expect(calls).toBe(1);
    await project.register(plugin('two'));
    expect((await host.directory('project')).commands).toHaveLength(0);
    await expect(host.execute('one/command', first.commands[0].generation, '', new AbortController().signal)).rejects.toThrow('conflicting');
    expect(calls).toBe(1);
  } finally { await host.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});

test('restricted principals cannot resurrect globally conflicting commands or see hidden diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-conflict-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ui-conflict', root, secretsBackend: new MemoryPluginSecretsBackend('ui-conflict') }) });
  let calls = 0;
  for (const [id, name] of [['one', '/same'], ['two', '/same'], ['unique', '/unique']]) await project.register({
    manifest: { manifestVersion: 1, id, name: id, version: '1.0.0', runtime: { main: 'inline' }, contributes: { 'runtime.command': [{ id: 'command', executable: true }] } },
    setup(ctx) { ctx.bind({ type: 'runtime.command', id: 'command', factory: () => ({ name, description: name, handler() { calls++; } }) }); },
  });
  const generation = (await project.resolveContribution('runtime.command', 'one/command')).generation;
  const handle = createServerRuntime({ apiKey: 'admin-key', apiKeys: [{ id: 'restricted', key: 'restricted-key', allowedContributions: ['one/command', 'unique/command'] }], projectDomain: project,
    productDomainService: new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] }),
    language: { async *stream() { throw new Error('No model calls'); } } as never, model: 'fixture', toolMode: 'none',
    workspaceProviderRequired: false, automationSchedulerIntervalMs: false, defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
  });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const request = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${socket.port}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer restricted-key', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  try {
    const created = await request('/projects', { commandId: 'restricted-project', title: 'Restricted', workspacePath: root });
    expect(created.status).toBe(201);
    const { project: owned } = await created.json() as { project: { projectId: string } };
    const path = `/projects/${owned.projectId}/ui`;
    const response = await request(path);
    expect(response.status).toBe(200);
    const directory = await response.json() as import('@cortx-ai/sdk').UiDirectory;
    expect(directory.commands.map(command => command.name)).toEqual(['/unique']);
    expect(directory.diagnostics.map(item => item.owner)).toEqual(['one']);
    expect((await request(`${path}/commands`, { reference: 'one/command', generation, args: '' })).status).toBe(400);
    expect(calls).toBe(0);
    expect((await request(`${path}/commands`, { reference: 'unique/command', generation: directory.commands[0].generation, args: '' })).status).toBe(200);
    expect(calls).toBe(1);
  } finally { socket.stop(true); await handle.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});

test('asset grants reject traversal, symlink escapes, sourcemaps, oversized assets and undeclared resource identities', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-assets-'));
  const assets = join(root, 'assets'); await mkdir(assets);
  await writeFile(join(root, 'outside.js'), 'private');
  await writeFile(join(assets, 'main.js'), 'export function activate(){}');
  await writeFile(join(assets, 'large.js'), new Uint8Array(4 * 1024 * 1024 + 1));
  await symlink(join(root, 'outside.js'), join(assets, 'escape.js'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ui-assets', root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('ui-assets') }) });
  try {
    await project.register({ manifest: { manifestVersion: 1, id: 'asset', name: 'Asset', version: '1', runtime: { main: 'inline' }, contributes: { 'web.extension': [{ id: 'web', executable: true }] } }, setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: [] }) }); } });
    for (const file of ['../outside.js', join(root, 'outside.js'), 'escape.js', 'main.js.map', 'large.js']) await expect(authorizeWebExtensionAssets(project, 'asset/web', { root: assets, files: [{ id: 'main', file, mediaType: 'text/javascript' }] })).rejects.toThrow();
    await expect(authorizeWebExtensionAssets(project, 'resource-plugin/web', { root: assets, files: [{ id: 'main', file: 'main.js', mediaType: 'text/javascript' }] })).rejects.toThrow();
    await expect(authorizeWebExtensionAssets(project, 'asset/web', { root: assets, files: [{ id: 'main', file: 'main.js', mediaType: 'text/javascript' }, { id: 'main', file: 'main.js', mediaType: 'text/javascript' }] })).rejects.toThrow('Invalid asset grant');
    const lease = await project.resolveContribution('web.extension', 'asset/web');
    expect(() => new WebExtensionHost(project, [{ lease, candidateFingerprint: 'forged', root: assets, files: [] }])).toThrow('authorized');
    const grant = await authorizeWebExtensionAssets(project, 'asset/web', { root: assets, files: [{ id: 'main', file: 'main.js', mediaType: 'text/javascript' }] });
    const host = new WebExtensionHost(project, [grant]);
    try {
      const descriptor = (await host.directory('project')).extensions[0];
      expect(await host.asset('asset', 'web', descriptor.generation, '../outside.js', descriptor.assets[0].sha256)).toBeUndefined();
      expect(await host.asset('asset', 'web', descriptor.generation, '%2e%2e%2foutside.js', descriptor.assets[0].sha256)).toBeUndefined();
      expect(await host.asset('asset', 'web', descriptor.generation, 'unlisted', descriptor.assets[0].sha256)).toBeUndefined();
      expect(await host.asset('asset', 'web', descriptor.generation, 'main', 'a'.repeat(64))).toBeUndefined();
    } finally { await host.close(); }
  } finally { await project.close(); await rm(root, { recursive: true, force: true }); }
});

test('a real Server directory accepts a non-slash Runtime command without blocking an unrelated Web panel', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-command-contract-'));
  const assets = join(root, 'assets'); await mkdir(assets);
  await writeFile(join(assets, 'entry.js'), 'export function activate(host) { host.register("panel", ({element}) => { element.textContent = "panel remains available"; return { dispose() { element.replaceChildren(); } }; }); }');
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ui-command-contract', root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('ui-command-contract') }) });
  let calls = 0;
  await project.register({ manifest: { manifestVersion: 1, id: 'panel', name: 'Panel', version: '1', runtime: { main: 'inline' }, contributes: { 'web.extension': [{ id: 'web', executable: true }] } }, setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: [{ id: 'panel', title: 'Panel', kind: 'panel', scope: 'application' }] }) }); } });
  await project.register({ manifest: { manifestVersion: 1, id: 'command', name: 'Command', version: '1', runtime: { main: 'inline' }, contributes: { 'runtime.command': [{ id: 'inspect', executable: true }] } }, setup(ctx) { ctx.bind({ type: 'runtime.command', id: 'inspect', factory: () => ({ name: 'inspect', description: 'No slash required', handler() { calls++; } }) }); } });
  const grant = await authorizeWebExtensionAssets(project, 'panel/web', { root: assets, files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript' }] });
  const handle = createServerRuntime({ apiKey: 'contract-key', projectDomain: project, productDomainService: new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] }),
    language: { async *stream() { throw new Error('No model calls'); } } as never, model: 'fixture', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], workspaceProviderRequired: false, toolMode: 'none', automationSchedulerIntervalMs: false, webExtensionAssets: [grant] });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const baseUrl = `http://127.0.0.1:${socket.port}`;
  let client: WebExtensionRuntime | undefined;
  try {
    const created = await fetch(`${baseUrl}/projects`, { method: 'POST', headers: { Authorization: 'Bearer contract-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ commandId: 'non-slash', title: 'Non slash', workspacePath: root }) });
    const { project: owned } = await created.json() as { project: { projectId: string } };
    client = new WebExtensionRuntime(createHttpConnection('contract-key', baseUrl), owned.projectId); client.start();
    const deadline = Date.now() + 1500;
    while (!client.getSnapshot().items.length && Date.now() < deadline) await Bun.sleep(5);
    expect(client.getSnapshot().connected).toBe(true);
    expect(client.getSnapshot().commands.map(command => command.name)).toEqual(['inspect']);
    expect(client.getSnapshot().items.map(item => item.item.id)).toEqual(['panel']);
    await client.command('inspect'); expect(calls).toBe(1);
  } finally { await client?.close(); socket.stop(true); await handle.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});
