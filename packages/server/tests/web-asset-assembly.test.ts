import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain, createDesiredPluginState, type DeclarativePlugin } from '@nerax-ai/plugin';
import { ProjectDomain, ProductDomainService, MemoryProductDomainRepository } from '@cortx-ai/runtime';
import * as assets from '../src/web-extension-host.js';
import { createServerRuntime } from '../src/server.js';
import { WebExtensionRuntime } from '../../client/src/web-extension.js';
import { createHttpConnection } from '../../client/src/http/http-client.js';

const source = 'export function activate() {}';
const digest = createHash('sha256').update(source).digest('hex');
const browserSource = 'export function activate(host) { host.register("panel", ({element}) => { element.textContent = "live"; return { dispose() { element.textContent = ""; } }; }); }';

async function fixture(runtimeDomainId?: string) {
  const root = await mkdtemp(join(tmpdir(), 'cortx-reviewed-web-'));
  await writeFile(join(root, 'entry.js'), source);
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: runtimeDomainId ?? root, root, secretsBackend: new MemoryPluginSecretsBackend(root),
  }) });
  const register = (id = 'external', version = '1') => project.register({
    manifest: { manifestVersion: 1, id, name: id, version, runtime: { main: 'inline' },
      contributes: { 'web.extension': [{ id: 'web', executable: true }] } },
    setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({
      entry: 'main', items: [{ id: 'panel', title: id, kind: 'panel', scope: 'application' }],
    }) }); },
  });
  await register();
  const candidate = (await project.registry.getCatalogEntry('external'))!;
  const declaration = { reference: 'external/web', candidateFingerprint: candidate.candidateFingerprint,
    root: '.', files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript' as const, sha256: digest }] };
  const enabled = async (value: boolean) => {
    const mutation = await project.registry[value ? 'enable' : 'disable']('external');
    if (!mutation.accepted) throw new Error('Rejected fixture mutation');
    expect((await mutation.operation.wait()).status).toBe('succeeded');
  };
  return { root, project, register, declaration, enabled,
    async close() { await project.close(); await rm(root, { recursive: true, force: true }); } };
}

test('reviewed assets become available after activation and expire with the original Registry lease', async () => {
  const f = await fixture();
  let host: assets.WebExtensionHost | undefined;
  try {
    await f.enabled(false);
    const resolver = assets.createWebExtensionAssetResolver(f.project, [f.declaration], f.root);
    host = new assets.WebExtensionHost(f.project, resolver);
    expect((await host.directory('project')).extensions).toHaveLength(0);
    await f.enabled(true);
    const [first, concurrent] = await Promise.all([host.directory('project'), host.directory('project')]);
    expect(first.extensions).toHaveLength(1);
    expect(concurrent.extensions).toEqual(first.extensions);
    const descriptor = first.extensions[0];
    expect(JSON.stringify(first)).not.toContain(f.root);
    expect(new TextDecoder().decode((await host.asset('external', 'web', descriptor.generation, 'main', digest))!.data)).toBe(source);
    await writeFile(join(f.root, 'entry.js'), 'throw new Error("unreviewed")');
    await f.enabled(false);
    expect(await host.asset('external', 'web', descriptor.generation, 'main', digest)).toBeUndefined();
    await f.enabled(true);
    const next = (await host.directory('project')).extensions[0];
    expect(next.generation).not.toBe(descriptor.generation);
    expect(new TextDecoder().decode((await host.asset('external', 'web', next.generation, 'main', digest))!.data)).toBe(source);
    await f.register('external', '2');
    expect((await host.directory('project')).extensions).toHaveLength(0);
    expect(await host.asset('external', 'web', next.generation, 'main', digest)).toBeUndefined();
  } finally { await host?.close(); await f.close(); }
});

test('an embedded Web-only host does not instantiate commands owned by its application host', async () => {
  const f = await fixture();
  let calls = 0;
  const host = new assets.WebExtensionHost(f.project, [], { commands: false });
  try {
    await f.project.register({ manifest: { manifestVersion: 1, id: 'commands', name: 'Commands', version: '1.0.0', runtime: { main: 'inline' },
      contributes: { 'runtime.command': [{ id: 'command', executable: true }] } },
      setup(ctx) { ctx.bind({ type: 'runtime.command', id: 'command', factory: () => { calls++; return { name: 'status', description: '', handler() {} }; } }); } });
    expect((await host.directory('embedded')).commands).toEqual([]);
    expect(calls).toBe(0);
    await expect(host.execute('commands/command', 1, '', new AbortController().signal)).rejects.toThrow();
  } finally { await host.close(); await f.close(); }
});

test('embedded Web contributions retain selected immutable native factory options', async () => {
  const f = await fixture();
  let host: assets.WebExtensionHost | undefined;
  try {
    await f.project.register({ manifest: { manifestVersion: 1, id: 'configured', name: 'Configured', version: '1.0.0', runtime: { main: 'inline' },
      contributes: { 'web.extension': [{ id: 'web', executable: true, schema: { fields: [{ name: 'title', type: 'string', required: true }] } }] } },
      setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: options => ({ entry: 'main',
        items: [{ id: 'panel', title: options.title, kind: 'panel', scope: 'application' }] }) }); } });
    const grant = await assets.authorizeWebExtensionAssets(f.project, 'configured/web', { root: f.root, files: f.declaration.files });
    const settings = { title: 'selected' };
    host = new assets.WebExtensionHost(f.project, [grant], { commands: false, webContributions: [{ use: 'configured/web', options: settings }] });
    settings.title = 'mutated';
    expect((await host.directory('embedded')).extensions[0]?.items[0]?.title).toBe('selected');
  } finally { await host?.close(); await f.close(); }
});

test('an embedded host projects reviewed assets under its own validated route', async () => {
  const f = await fixture();
  const host = new assets.WebExtensionHost(f.project, assets.createWebExtensionAssetResolver(f.project, [f.declaration], f.root));
  try {
    const custom = (await host.directory('unused', undefined, '/v1/instances/instance-1/ui')).extensions[0];
    const entry = custom.assets[0];
    expect(entry.path).toBe(`/v1/instances/instance-1/ui/assets/external/web/${custom.generation}/main/${digest}`);
    const original = (await host.directory('project with space')).extensions[0];
    expect(original.assets[0].path).toBe(`/projects/project%20with%20space/ui/assets/external/web/${original.generation}/main/${digest}`);
    for (const path of ['', '/', '//other.test/ui', 'https://other.test/ui', '/ui?x=1', '/ui#fragment',
      '/ui\\escape', '/ui/../escape', '/ui/%2e%2e', '/ui/%252e%252e', '/ui//assets', '/ui/']) {
      await expect(host.directory('unused', undefined, path)).rejects.toThrow('Invalid UI host path');
    }
    await f.enabled(false);
    expect(await host.asset('external', 'web', custom.generation, 'main', digest)).toBeUndefined();
  } finally { await host.close(); await f.close(); }
});

test('embedded server and browser hosts share asset identity, authenticated configuration and revocation', async () => {
  const f = await fixture();
  const module = 'export function activate(host) { host.register("panel", async context => { await context.configure({ mode: "compact" }); context.element.textContent = "embedded"; return { dispose() { context.element.replaceChildren(); } }; }); }';
  await writeFile(join(f.root, 'entry.js'), module);
  const hash = createHash('sha256').update(module).digest('hex');
  const review = { ...f.declaration, files: [{ ...f.declaration.files[0], sha256: hash }] };
  const host = new assets.WebExtensionHost(f.project, assets.createWebExtensionAssetResolver(f.project, [review], f.root));
  const basePath = '/v1/instances/instance-1/ui';
  const configurePath = `${basePath}/configure`;
  const configurations: unknown[] = [];
  const requested: string[] = [];
  const browser = new WebExtensionRuntime(createHttpConnection('fixture-key', 'https://fixture.test', async (url, init) => {
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer fixture-key');
    const path = new URL(url).pathname;
    requested.push(path);
    if (path === `${basePath}/events`) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(': ready\n\n')); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
    if (path === basePath) return Response.json(await host.directory('unused', undefined, basePath));
    if (path === configurePath && init?.method === 'POST') {
      expect(headers.get('X-Cortx-UI-Contribution')).toBe('external/web');
      expect(Number(headers.get('X-Cortx-UI-Generation'))).toBe((await host.directory('unused', undefined, basePath)).extensions[0].generation);
      configurations.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    const descriptor = (await host.directory('unused', undefined, basePath)).extensions[0];
    if (descriptor?.assets[0].path === path) {
      const asset = await host.asset('external', 'web', descriptor.generation, 'main', hash);
      if (asset) return new Response(new Uint8Array(asset.data).buffer, { headers: { 'Content-Type': asset.mediaType } });
    }
    return new Response(null, { status: 404 });
  }), 'unused', { basePath, configurePath });
  const element = { textContent: '', replaceChildren() { this.textContent = ''; } };
  try {
    browser.start();
    const deadline = Date.now() + 1500;
    while (!browser.getSnapshot().items.length && Date.now() < deadline) await Bun.sleep(5);
    expect(browser.getSnapshot().diagnostics).toEqual([]);
    expect(browser.getSnapshot().items).toHaveLength(1);
    const item = browser.getSnapshot().items[0];
    const mount = await browser.mount(item, element as unknown as HTMLElement, {}, () => {});
    expect(element.textContent).toBe('embedded');
    expect(configurations).toEqual([{ type: 'plugin.configure', pluginId: 'external', configuration: { mode: 'compact' } }]);
    expect(requested.every(path => path.startsWith(basePath))).toBe(true);
    await f.enabled(false); await browser.refresh();
    expect(browser.getSnapshot().items).toEqual([]);
    expect(element.textContent).toBe('');
    await expect(browser.mount(item, element as unknown as HTMLElement, {}, () => {})).rejects.toThrow('unavailable');
    expect(await host.asset('external', 'web', item.descriptor.generation, 'main', hash)).toBeUndefined();
    await mount.dispose();
  } finally { await browser.close(); await host.close(); await f.close(); }
});

test('review binds both executable identity and prebuilt bytes without granting other candidates', async () => {
  const f = await fixture();
  try {
    for (const declaration of [
      { ...f.declaration, candidateFingerprint: 'unreviewed' },
      { ...f.declaration, files: [{ ...f.declaration.files[0], sha256: '0'.repeat(64) }] },
    ]) {
      const host = new assets.WebExtensionHost(f.project, assets.createWebExtensionAssetResolver(f.project, [declaration], f.root));
      try { const directory = await host.directory('project'); expect(directory.extensions).toHaveLength(0); expect(directory.diagnostics).toHaveLength(1); }
      finally { await host.close(); }
    }
    const resolver = assets.createWebExtensionAssetResolver(f.project, [f.declaration], f.root);
    // Caller mutation must not change the already-reviewed declaration.
    f.declaration.files[0].sha256 = '0'.repeat(64);
    f.declaration.candidateFingerprint = 'changed';
    const host = new assets.WebExtensionHost(f.project, resolver);
    try { expect((await host.directory('project')).extensions).toHaveLength(1); }
    finally { await host.close(); }
  } finally { await f.close(); }
});

test('a failed replacement must not label the still-active old lease with the desired candidate fingerprint', async () => {
  const f = await fixture();
  let host: assets.WebExtensionHost | undefined;
  try {
    const before = (await f.project.registry.getCatalogEntry('external'))!.candidateFingerprint;
    const changed = await f.project.registry.register({
      manifest: { manifestVersion: 1, id: 'external', name: 'External', version: '2', runtime: { main: 'inline' }, contributes: { 'web.extension': [{ id: 'web', executable: true }] } },
      setup() { throw new Error('Controlled replacement failure'); },
    });
    if (!changed.accepted) throw new Error('Rejected fixture mutation');
    expect((await changed.operation.wait()).status).not.toBe('succeeded');
    const snapshot = await f.project.registry.snapshot();
    expect(snapshot.plugins.external.state).toBe('active');
    expect(snapshot.plugins.external.degraded).toBe(true);
    const desired = (await f.project.registry.getCatalogEntry('external'))!.candidateFingerprint;
    expect(desired).not.toBe(before);
    expect((await f.project.resolveContribution('web.extension', 'external/web')).candidateFingerprint).toBe(before);
    host = new assets.WebExtensionHost(f.project, assets.createWebExtensionAssetResolver(f.project,
      [{ ...f.declaration, candidateFingerprint: desired }], f.root));
    expect((await host.directory('project')).extensions).toHaveLength(0);
    const lease = await f.project.resolveContribution('web.extension', 'external/web');
    expect(await host.asset('external', 'web', lease.generation, 'main', digest)).toBeUndefined();
  } finally { await host?.close(); await f.close(); }
});

test('failed replacement preserves reviewed and static grants for the actual candidate but a new same-version artifact does not inherit them', async () => {
  const f = await fixture();
  const hosts: assets.WebExtensionHost[] = [];
  try {
    const before = await assets.authorizeWebExtensionAssets(f.project, 'external/web', {
      root: f.root, files: f.declaration.files,
    });
    hosts.push(new assets.WebExtensionHost(f.project, [before]));
    const changed = await f.project.registry.register({
      manifest: { manifestVersion: 1, id: 'external', name: 'External', version: '1', runtime: { main: 'inline' }, contributes: { 'web.extension': [{ id: 'web', executable: true }] } },
      setup() { throw new Error('Controlled same-version replacement failure'); },
    });
    if (!changed.accepted) throw new Error('Rejected fixture mutation');
    expect((await changed.operation.wait()).status).not.toBe('succeeded');
    const desired = (await f.project.registry.getCatalogEntry('external'))!.candidateFingerprint;
    expect(desired).not.toBe(before.lease.candidateFingerprint);
    const after = await assets.authorizeWebExtensionAssets(f.project, 'external/web', {
      root: f.root, files: f.declaration.files,
    });
    expect(after.candidateFingerprint).toBe(before.lease.candidateFingerprint);
    expect(after.lease.candidateFingerprint).toBe(before.lease.candidateFingerprint);
    hosts.push(new assets.WebExtensionHost(f.project, [after]));
    hosts.push(new assets.WebExtensionHost(f.project, assets.createWebExtensionAssetResolver(f.project, [f.declaration], f.root)));
    const oldGeneration = before.lease.generation;
    for (const host of hosts) {
      expect((await host.directory('project')).extensions).toHaveLength(1);
      expect(await host.asset('external', 'web', oldGeneration, 'main', digest)).toBeDefined();
    }
    // Same manifest version, new artifact: neither static nor reviewed grants transfer.
    await f.register('external', '1');
    expect(before.lease.signal.aborted).toBe(true);
    for (const host of hosts) {
      expect((await host.directory('project')).extensions).toHaveLength(0);
      expect(await host.asset('external', 'web', oldGeneration, 'main', digest)).toBeUndefined();
    }
  } finally { await Promise.all(hosts.map(host => host.close())); await f.close(); }
});

test('failed replacement keeps the actual command set and diagnoses only actual ungranted Web bindings', async () => {
  const f = await fixture();
  let host: assets.WebExtensionHost | undefined;
  let calls = 0;
  try {
    await f.project.register({
      manifest: { manifestVersion: 1, id: 'external', name: 'External', version: '1', runtime: { main: 'inline' }, contributes: {
        'web.extension': [{ id: 'web', executable: true }, { id: 'unreviewed-a', executable: true }],
        'runtime.command': [{ id: 'command-a', executable: true }],
      } },
      setup(ctx) {
        for (const id of ['web', 'unreviewed-a']) ctx.bind({ type: 'web.extension', id, factory: () => ({ entry: 'main', items: [] }) });
        ctx.bind({ type: 'runtime.command', id: 'command-a', factory: () => ({ name: '/actual-a', description: 'Actual A', handler() { calls++; } }) });
      },
    });
    const lease = await f.project.resolveContribution('web.extension', 'external/web');
    host = new assets.WebExtensionHost(f.project, assets.createWebExtensionAssetResolver(f.project,
      [{ ...f.declaration, candidateFingerprint: lease.candidateFingerprint }], f.root));
    const before = await host.directory('project');
    expect(before.commands.map(command => command.contributionId)).toEqual(['command-a']);
    const changed = await f.project.registry.register({
      manifest: { manifestVersion: 1, id: 'external', name: 'External', version: '2', runtime: { main: 'inline' }, contributes: {
        'web.extension': [{ id: 'unreviewed-b', executable: true }],
        'runtime.command': [{ id: 'command-b', executable: true }],
      } },
      setup() { throw new Error('Controlled changed-contribution replacement failure'); },
    });
    if (!changed.accepted) throw new Error('Rejected fixture mutation');
    expect((await changed.operation.wait()).status).not.toBe('succeeded');
    const after = await host.directory('project');
    expect(after.extensions).toHaveLength(1);
    expect(after.commands).toEqual(before.commands);
    expect(after.diagnostics.map(item => item.contributionId)).toEqual(['unreviewed-a']);
    await host.execute('external/command-a', before.commands[0].generation, '', new AbortController().signal);
    expect(calls).toBe(1);
  } finally { await host?.close(); await f.close(); }
});

test('review rejects duplicate references and malformed hashes before serving requests', async () => {
  const f = await fixture();
  try {
    expect(typeof assets.createWebExtensionAssetResolver).toBe('function');
    expect(() => assets.createWebExtensionAssetResolver(f.project, [f.declaration, f.declaration], f.root)).toThrow();
    expect(() => assets.createWebExtensionAssetResolver(f.project, [{ ...f.declaration, files: [{ ...f.declaration.files[0], sha256: '' }] }], f.root)).toThrow();
  } finally { await f.close(); }
});

test('a failed byte review can retry without admitting the rejected contents', async () => {
  const f = await fixture();
  const host = new assets.WebExtensionHost(f.project, assets.createWebExtensionAssetResolver(f.project, [f.declaration], f.root));
  try {
    await writeFile(join(f.root, 'entry.js'), 'export function activate() { throw new Error("unreviewed"); }');
    expect((await host.directory('project')).extensions).toHaveLength(0);
    await writeFile(join(f.root, 'entry.js'), source);
    const entry = (await host.directory('project')).extensions[0];
    expect(entry.assets[0].sha256).toBe(digest);
    expect(new TextDecoder().decode((await host.asset('external', 'web', entry.generation, 'main', digest))!.data)).toBe(source);
  } finally { await host.close(); await f.close(); }
});

test.skipIf(process.platform === 'win32')('asset admission rejects a FIFO without waiting for a writer', async () => {
  const f = await fixture();
  try {
    expect(Bun.spawnSync(['mkfifo', join(f.root, 'pipe')]).exitCode).toBe(0);
    await expect(assets.authorizeWebExtensionAssets(f.project, 'external/web', {
      root: f.root, files: [{ id: 'main', file: 'pipe', mediaType: 'text/javascript' }],
    })).rejects.toThrow('regular file');
  } finally { await f.close(); }
});

test('a reviewed candidate installed after host construction is admitted without recreating the host', async () => {
  const f = await fixture();
  let host: assets.WebExtensionHost | undefined;
  let project: ProjectDomain | undefined;
  try {
    // Inline register() deliberately creates a new artifact identity every time.
    // Use a fixed source candidate, as an installation does, instead of treating
    // re-registering an inline object as the old reviewed artifact.
    const plugin: DeclarativePlugin = {
      manifest: { manifestVersion: 1, id: 'external', name: 'External', version: '1', runtime: { main: 'inline' }, contributes: { 'web.extension': [{ id: 'web', executable: true }] } },
      setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: [] }) }); },
    };
    const desired = createDesiredPluginState({ packageName: 'external', manifest: plugin.manifest, artifactKey: join(f.root, 'candidate'), artifactIdentity: 'fixed-reviewed-artifact', enabled: true });
    project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'deferred-install', root: join(f.root, 'deferred'), secretsBackend: new MemoryPluginSecretsBackend('deferred-install'),
      loadExternal: async () => plugin,
      source: { runtimeDomainId: 'deferred-install', prepareInstall: () => ({ desired }) },
    }) });
    await project.start();
    host = new assets.WebExtensionHost(project, assets.createWebExtensionAssetResolver(project, [{ ...f.declaration, candidateFingerprint: desired.candidateFingerprint }], f.root));
    expect((await host.directory('project')).extensions).toHaveLength(0);
    const installed = await project.registry.install('fixture:reviewed', { enabled: true });
    if (!installed.accepted) throw new Error('Rejected fixture installation');
    expect((await installed.operation.wait()).status).toBe('succeeded');
    expect((await host.directory('project')).extensions).toHaveLength(1);
    await host.close();
    await expect(host.directory('project')).rejects.toThrow();
  } finally { await host?.close(); await project?.close(); await f.close(); }
});

test('an admitted grant cannot be reused by another project with matching inline plugin identity', async () => {
  const first = await fixture('shared-logical-domain'); const second = await fixture('shared-logical-domain');
  try {
    expect((await first.project.registry.getCatalogEntry('external'))!.candidateFingerprint).toBe((await second.project.registry.getCatalogEntry('external'))!.candidateFingerprint);
    const grant = await assets.authorizeWebExtensionAssets(first.project, 'external/web', {
      root: first.root, files: first.declaration.files,
    });
    expect(() => new assets.WebExtensionHost(second.project, [grant])).toThrow();
    const resolver = assets.createWebExtensionAssetResolver(first.project, [first.declaration], first.root);
    expect(() => new assets.WebExtensionHost(second.project, resolver)).toThrow();
    expect(() => new assets.WebExtensionHost(first.project, async () => [grant])).toThrow();
  } finally { await first.close(); await second.close(); }
});

test('real authenticated Client follows Registry events for deferred admission, disable and replacement', async () => {
  const f = await fixture();
  let handle: ReturnType<typeof createServerRuntime> | undefined;
  let socket: ReturnType<typeof Bun.serve> | undefined;
  let client: WebExtensionRuntime | undefined;
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 3000;
    while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
    expect(predicate()).toBe(true);
  };
  try {
    await writeFile(join(f.root, 'entry.js'), browserSource);
    f.declaration.files[0].sha256 = createHash('sha256').update(browserSource).digest('hex');
    await f.enabled(false);
    handle = createServerRuntime({ apiKey: 'fixture-key', projectDomain: f.project,
      productDomainService: new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [f.root] }),
      language: { async *stream() { throw new Error('No model calls'); } } as never, model: 'fixture',
      defaultWorkingDirectory: f.root, allowedWorkspaceRoots: [f.root], toolMode: 'none', workspaceProviderRequired: false,
      automationSchedulerIntervalMs: false,
      webExtensionAssets: assets.createWebExtensionAssetResolver(f.project, [f.declaration], f.root),
    });
    socket = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 255, fetch: request => handle!.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
    const baseUrl = `http://127.0.0.1:${socket.port}`;
    const headers = { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' };
    const response = await fetch(`${baseUrl}/projects`, { method: 'POST', headers, body: JSON.stringify({ commandId: 'dynamic-project', title: 'Dynamic', workspacePath: f.root }) });
    expect(response.status).toBe(201);
    const { project } = await response.json() as { project: { projectId: string } };
    client = new WebExtensionRuntime(createHttpConnection('fixture-key', baseUrl), project.projectId);
    client.start();
    await until(() => client!.getSnapshot().connected);
    expect(client.getSnapshot().items).toHaveLength(0);
    await f.enabled(true);
    // No client.refresh(): this must travel through the normal SSE subscription.
    await until(() => client!.getSnapshot().items.length === 1);
    const item = client.getSnapshot().items[0];
    const element = { textContent: '' } as unknown as HTMLElement;
    await client.mount(item, element, {}, () => {});
    expect(element.textContent).toBe('live');
    const path = item.descriptor.assets[0].path;
    expect((await fetch(`${baseUrl}${path}`)).status).toBe(401);
    expect((await fetch(`${baseUrl}${path}`, { headers })).status).toBe(200);
    await f.enabled(false);
    await until(() => client!.getSnapshot().items.length === 0 && element.textContent === '');
    expect((await fetch(`${baseUrl}${path}`, { headers })).status).toBe(410);
    await expect(client.mount(item, element, {}, () => {})).rejects.toThrow('unavailable');
    await f.enabled(true);
    await until(() => client!.getSnapshot().items.length === 1);
    expect(client.getSnapshot().items[0].descriptor.generation).not.toBe(item.descriptor.generation);
    await f.register('external', '2');
    await until(() => client!.getSnapshot().items.length === 0);
  } finally { await client?.close(); socket?.stop(true); await handle?.close(); await f.close(); }
});
