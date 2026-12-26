import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as server from '@cortx-ai/server/web-extension-host';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ProjectDomain } from '@cortx-ai/runtime';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';

test('built public host entry points load on Node without Bun or a TypeScript loader', () => {
  assert.equal(typeof globalThis.Bun, 'undefined');
  assert.equal(typeof server.WebExtensionHost, 'function');
  assert.equal(typeof server.createWebExtensionAssetResolver, 'function');
  assert.equal(typeof server.authorizeWebExtensionAssets, 'function');
  assert.equal('createServerRuntime' in server, false);
  assert.equal('createServer' in server, false);
});

test('built server host admits reviewed bytes on Node and invalidates assets after native revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-node-web-host-'));
  const source = 'export function activate() {}';
  const sha256 = createHash('sha256').update(source).digest('hex');
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: root, root, secretsBackend: new MemoryPluginSecretsBackend(root),
  }) });
  let host;
  try {
    await writeFile(join(root, 'entry.js'), source);
    await project.register({ manifest: { manifestVersion: 1, id: 'example', name: 'Example', version: '1.0.0', runtime: { main: 'inline' },
      contributes: { 'web.extension': [{ id: 'web', executable: true,
        schema: { fields: [{ name: 'title', type: 'string', required: true }] } }] } },
      setup(ctx) { ctx.bind({ type: 'web.extension', id: 'web', factory: options => ({ entry: 'main',
        items: [{ id: 'panel', title: options.title, kind: 'panel', scope: 'application' }] }) }); },
    });
    const entry = await project.registry.getCatalogEntry('example');
    const settings = { title: 'Selected on Node' };
    host = new server.WebExtensionHost(project, server.createWebExtensionAssetResolver(project, [{
      reference: 'example/web', candidateFingerprint: entry.candidateFingerprint, root: '.',
      files: [{ id: 'main', file: 'entry.js', mediaType: 'text/javascript', sha256 }],
    }], root), { webContributions: [{ use: 'example/web', options: settings }] });
    settings.title = 'Must not mutate an admitted host';
    const descriptor = (await host.directory('unused', undefined, '/v1/instances/i/ui')).extensions[0];
    assert.equal(descriptor.items[0].title, 'Selected on Node');
    assert.equal(descriptor.assets[0].path, `/v1/instances/i/ui/assets/example/web/${descriptor.generation}/main/${sha256}`);
    const asset = await host.asset('example', 'web', descriptor.generation, 'main', sha256);
    assert.equal(new TextDecoder().decode(asset.data), source);
    const disabled = await project.registry.disable('example');
    assert.equal(disabled.accepted, true);
    assert.equal((await disabled.operation.wait()).status, 'succeeded');
    assert.equal(await host.asset('example', 'web', descriptor.generation, 'main', sha256), undefined);
  } finally { await host?.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});
