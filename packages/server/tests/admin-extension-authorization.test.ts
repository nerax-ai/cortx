import { beforeAll, expect, test } from 'bun:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { createFilesystemProjectDomain } from '@cortx-ai/runtime';
import type { LanguageClient } from '@synax-ai/core';
import type { PortableAdminInventory, PortableAdminCommandResult } from '@cortx-ai/sdk';
import { generateResourceOpenApi } from '../../../scripts/generate-resource-openapi';
import { createServerRuntime } from '../src/server';
import type { ServerAuthKey } from '../src/auth';
import { isInternalAdminPluginContext } from '../src/admin-composition';

let api: ReturnType<typeof generateResourceOpenApi>;
let schemas: Ajv2020;
beforeAll(() => {
  api = generateResourceOpenApi();
  schemas = new Ajv2020({ strict: false, allErrors: true });
  schemas.addSchema({ $id: 'https://cortx.test/extension-authorization', components: api.components });
}, 30_000);
function assertSchema(ref: string, value: unknown) {
  const validate = schemas.getSchema(ref.replace('#/', 'https://cortx.test/extension-authorization#/'))!;
  expect(validate, ref).toBeDefined();
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

async function fixture(additionalKeys: ServerAuthKey[] = []) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-admin-extension-auth-')));
  const allowed = join(root, 'allowed'), outside = join(root, 'outside'), marker = join(root, 'effects.log');
  await mkdir(allowed); await mkdir(outside);
  const sourceDir = join(allowed, 'source'); await mkdir(sourceDir);
  for (const source of [sourceDir, outside]) {
    await writeFile(join(source, 'manifest.json'), JSON.stringify({ manifestVersion: 1, id: 'source-fixture', name: 'Source fixture', version: '1.0.0', runtime: { main: 'index.mjs' } }));
    await writeFile(join(source, 'index.mjs'), `import { appendFile } from 'node:fs/promises'; export async function setup(ctx) { await appendFile(${JSON.stringify(marker)}, 'activate\\n'); ctx.effect(() => () => appendFile(${JSON.stringify(marker)}, 'dispose\\n')); }`);
  }
  await symlink(outside, join(allowed, 'escape'));
  // The public filesystem composition root derives every path from XDG. Limit
  // these process-local overrides to construction and never use user storage.
  const previous = new Map<string, string | undefined>();
  let project: ReturnType<typeof createFilesystemProjectDomain>;
  try {
    for (const area of ['DATA', 'CONFIG', 'CACHE', 'STATE']) {
      const key = `XDG_${area}_HOME`; previous.set(key, process.env[key]); process.env[key] = join(root, area.toLowerCase());
    }
    project = createFilesystemProjectDomain({ appName: `extension-auth-${crypto.randomUUID()}`, runtimeDomainId: crypto.randomUUID(), secretsBackend: new MemoryPluginSecretsBackend('source-test'), installDependencies: false });
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  await project.start();
  const keys: ServerAuthKey[] = [
    { id: 'scoped', key: 'scoped-fixture', admin: true, allowedWorkspaceRoots: [allowed] },
    { id: 'ungranted', key: 'ungranted-fixture', allowedWorkspaceRoots: [allowed], actionCapabilities: ['server.admin', 'permission.manage'] },
    { id: 'manager', key: 'manager-fixture', allowedWorkspaceRoots: [allowed], actionCapabilities: ['server.admin', 'permission.manage'], pluginGrants: ['plugins.inspect', 'plugins.manage'] },
    ...additionalKeys,
  ];
  const handle = createServerRuntime({ apiKey: 'root-fixture', apiKeys: keys,
    projectDomain: project, language: {} as LanguageClient, model: 'unused',
    host: '127.0.0.1', defaultWorkingDirectory: allowed, allowedWorkspaceRoots: [root],
    productStorageRoot: join(root, 'product'), pluginRegistryPath: join(root, 'agent-plugins.json'),
    toolMode: 'none', workspaceProviderRequired: false, automationSchedulerIntervalMs: false,
  });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const request = (key: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${socket.port}${path}`, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  async function action(route: 'native' | 'admin', input: Record<string, unknown>, key = 'scoped-fixture') {
    const path = route === 'native' ? '/api/plugins/actions' : '/admin/commands';
    let body: unknown = input;
    if (route === 'admin') {
      const inventory = await (await request(key, '/admin/inventory?scope=global')).json() as { inventory: PortableAdminInventory };
      body = { commandId: crypto.randomUUID(), expectedRevision: inventory.inventory.revision, action: 'plugin.lifecycle', input: { pluginAction: input } };
    }
    assertSchema(api.paths[path].post.requestBody!.content['application/json'].schema.$ref, body);
    const response = await request(key, path, body);
    const content = api.paths[path].post.responses[response.status]?.content as { 'application/json': { schema: { $ref: string } } };
    expect(content?.['application/json'], `${path} ${response.status}`).toBeDefined();
    assertSchema(content['application/json'].schema.$ref, await response.clone().json());
    return response;
  }
  return { root, allowed, source: sourceDir, outside, marker, keys, project, action,
    async close() { socket.stop(true); try { await handle.close(); } finally { try { await project.close(); } finally { await rm(root, { recursive: true, force: true }); } } },
  };
}

for (const route of ['native', 'admin'] as const) for (const type of ['source.inspect', 'plugin.install'] as const) {
  test(`${route} ${type} refuses principal-external paths and symlink escapes before source execution`, async () => {
    const f = await fixture();
    try {
      for (const source of [f.outside, pathToFileURL(f.outside).href, join(f.allowed, 'escape')]) {
        const response = await f.action(route, { type, source, ...(type === 'plugin.install' ? { enabled: true } : {}) });
        expect(response.status).toBe(403);
        expect(await readFile(f.marker, 'utf8').catch(() => '')).toBe('');
        expect((await f.project.registry.snapshot()).plugins['source-fixture']).toBeUndefined();
      }
    } finally { await f.close(); }
  });
}

test('unified lifecycle cannot elevate administration permission into an Extension grant', async () => {
  const f = await fixture();
  try {
    for (const route of ['native', 'admin'] as const) {
      const response = await f.action(route, { type: 'plugin.install', source: f.source, enabled: true }, 'ungranted-fixture');
      expect(response.status).toBe(403);
      expect(await readFile(f.marker, 'utf8').catch(() => '')).toBe('');
    }
  } finally { await f.close(); }
});

test('authorized source installation activates the original Registry and uninstall cleans its effect', async () => {
  const f = await fixture([{ id: 'full-manager', key: 'full-fixture', actionCapabilities: ['server.admin', 'permission.manage'], pluginGrants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'] }]);
  try {
    const inspect = await f.action('native', { type: 'source.inspect', source: f.source });
    expect(inspect.status).toBe(200);
    expect(await readFile(f.marker, 'utf8').catch(() => '')).toBe('');
    const install = await f.action('admin', { type: 'plugin.install', source: f.source, enabled: true }, 'full-fixture');
    const installed = await install.json() as { result: PortableAdminCommandResult };
    expect({ status: install.status, body: installed }).toMatchObject({ status: 200, body: { result: { operation: { state: 'succeeded' } } } });
    expect((await f.project.registry.snapshot()).plugins['source-fixture']?.state).toBe('active');
    expect(await readFile(f.marker, 'utf8')).toBe('activate\n');
    const uninstall = await f.action('admin', { type: 'plugin.uninstall', pluginId: 'source-fixture' }, 'full-fixture');
    expect(uninstall.status).toBe(200);
    expect(await readFile(f.marker, 'utf8')).toBe('activate\ndispose\n');
  } finally { await f.close(); }
});

test('unified lifecycle rechecks current grants instead of its captured internal administrator', async () => {
  const f = await fixture();
  try {
    const inspect = await f.action('admin', { type: 'source.inspect', source: f.source }, 'manager-fixture');
    expect(inspect.status).toBe(200);
    f.keys[2]!.pluginGrants = [];
    const denied = await f.action('admin', { type: 'plugin.install', source: f.source, enabled: true }, 'manager-fixture');
    expect(denied.status).toBe(403);
    expect(await readFile(f.marker, 'utf8').catch(() => '')).toBe('');
  } finally { await f.close(); }
});

test('unified lifecycle validates source payloads before asking the host to authorize them', async () => {
  const f = await fixture();
  try {
    const response = await f.action('admin', { type: 'plugin.install', source: { arbitrary: 'not a path' } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
    expect(await readFile(f.marker, 'utf8').catch(() => '')).toBe('');
  } finally { await f.close(); }
});

test('internal inventory authority cannot be reconstructed from public context fields', () => {
  expect(isInternalAdminPluginContext({ principalId: '__cortx_admin_domain__', transport: 'direct', grants: [] })).toBe(false);
});

for (const id of ['__cortx_admin_domain__', 'scoped', 'default']) {
  test(`unified lifecycle refuses an ungranted credential colliding with ${id}`, async () => {
    const f = await fixture([{ id, key: 'collision-fixture', actionCapabilities: ['server.admin', 'permission.manage'] }]);
    try {
      const response = await f.action('admin', { type: 'plugin.install', source: f.source, enabled: true }, 'collision-fixture');
      expect(response.status).toBe(403);
      expect((await f.project.registry.snapshot()).plugins['source-fixture']).toBeUndefined();
      expect(await readFile(f.marker, 'utf8').catch(() => '')).toBe('');
    } finally { await f.close(); }
  });
}

test('unified mutation requires observation before accepting any side effect', async () => {
  const f = await fixture();
  try {
    const response = await f.action('admin', { type: 'plugin.install', source: f.source, enabled: true }, 'manager-fixture');
    expect(response.status).toBe(403);
    expect((await f.project.registry.snapshot()).plugins['source-fixture']).toBeUndefined();
    expect(await readFile(f.marker, 'utf8').catch(() => '')).toBe('');
  } finally { await f.close(); }
});

test('both management entrances return a typed 400 for malformed file URLs', async () => {
  const f = await fixture();
  try {
    for (const route of ['native', 'admin'] as const) {
      const response = await f.action(route, { type: 'source.inspect', source: 'file://remote-host/invalid-source' });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }
    expect(await readFile(f.marker, 'utf8').catch(() => '')).toBe('');
  } finally { await f.close(); }
});
