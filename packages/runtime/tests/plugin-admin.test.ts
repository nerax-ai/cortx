import { afterEach, describe, expect, test } from 'bun:test';
import {
  MemoryPluginSecretsBackend,
  createMemoryPluginRuntimeDomain,
  definePlugin,
  type DeclarativePlugin,
} from '@nerax-ai/plugin';
import type { PluginAdminContext } from '@synax-ai/sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CortxPluginAdminService, ProjectDomain } from '../src';

const roots: string[] = [];
const domains: ProjectDomain[] = [];

afterEach(async () => {
  await Promise.allSettled(domains.splice(0).map((domain) => domain.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('CortxPluginAdminService', () => {
  test('uses inspect, observe, and manage as independent grants', async () => {
    const domain = await createDomain(adminPlugin(), false);
    const service = new CortxPluginAdminService({ projectDomain: domain });
    const observer = context('observer', ['plugins.inspect', 'plugins.observe']);

    const catalog = await service.execute({ type: 'catalog.list' }, observer);
    expect(catalog.ok).toBe(true);
    expect(catalog.ok ? catalog.data : undefined).toEqual([
      expect.objectContaining({
        id: 'test.admin',
        candidateFingerprint: expect.any(String),
        portable: false,
      }),
    ]);
    expect((await service.execute({ type: 'snapshot.get' }, observer)).ok).toBe(true);
    expect(await service.execute({ type: 'plugin.enable', pluginId: 'test.admin' }, observer)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  test('catalog exposes only supported public digest metadata', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const service = new CortxPluginAdminService({
      projectDomain: {
        registry: {
          listCatalog: async () => [
            {
              id: 'opaque.integrity',
              manifest: { name: 'Opaque integrity' },
              version: '1.0.0',
              candidateFingerprint: 'opaque-fingerprint',
              integrity: 'private-access-token',
              portable: true,
            },
            {
              id: 'digest.integrity',
              manifest: { name: 'Digest integrity' },
              version: '2.0.0',
              candidateFingerprint: 'digest-fingerprint',
              integrity: {
                integrity: digest,
                sha256: 'b'.repeat(64),
                digest: `sha256-${'c'.repeat(43)}=`,
                hash: `sha256:${'d'.repeat(64)}`,
                credential: 'private-access-token',
                metadata: { authorization: 'Bearer private-access-token' },
              },
              portable: false,
            },
          ],
          snapshot: async () => ({ plugins: { 'digest.integrity': { state: 'active' } } }),
        },
      } as unknown as ProjectDomain,
    });

    const result = await service.execute({ type: 'catalog.list' }, context('observer', ['plugins.inspect']));

    expect(result).toEqual({
      ok: true,
      action: 'catalog.list',
      data: [
        {
          id: 'opaque.integrity',
          name: 'Opaque integrity',
          version: '1.0.0',
          state: 'not_installed',
          enabled: true,
          candidateFingerprint: 'opaque-fingerprint',
          portable: true,
        },
        {
          id: 'digest.integrity',
          name: 'Digest integrity',
          version: '2.0.0',
          state: 'active',
          enabled: true,
          candidateFingerprint: 'digest-fingerprint',
          integrity: {
            integrity: digest,
            sha256: 'b'.repeat(64),
            digest: `sha256-${'c'.repeat(43)}=`,
            hash: `sha256:${'d'.repeat(64)}`,
          },
          portable: false,
        },
      ],
    });
  });

  test('projects every Project contribution type and keeps tool profiles metadata-only', async () => {
    const domain = await createDomain(projectDescriptorPlugin(), false);
    const service = new CortxPluginAdminService({ projectDomain: domain });
    const result = await service.execute(
      { type: 'descriptor.list' },
      context('inspector', ['plugins.inspect']),
    );

    expect(result.ok).toBe(true);
    const descriptors = result.ok ? (result.data as Array<{ type: string; canonicalId: string; resolvable: boolean }>) : [];
    expect(new Set(descriptors.map((descriptor) => descriptor.type))).toEqual(
      new Set([
        'agent.tool',
        'agent.systemTransform',
        'agent.messagesTransform',
        'agent.lifecycle',
        'agent.eventObserver',
        'runtime.workspaceProvider',
        'runtime.toolProfile',
        'provider',
        'dispatcher',
        'endpoint',
        'api',
      ]),
    );
    expect(descriptors.find((descriptor) => descriptor.type === 'runtime.toolProfile')).toMatchObject({
      canonicalId: 'test.descriptors/default',
      executable: false,
      metadata: { tools: ['test.descriptors/agent-tool'] },
      pluginState: 'installed',
      resolvable: false,
    });
    expect(structuredClone(result)).toEqual(result);
  });

  test('bounds subscriptions and rechecks grants after context revocation', async () => {
    const domain = await createDomain(adminPlugin(), true);
    let allowed = true;
    const service = new CortxPluginAdminService({
      projectDomain: domain,
      authorize: () => allowed,
      limits: {
        global: 1,
        perPrincipal: 1,
        creationsPerMinute: 2,
        idleTimeoutMs: 20,
        maximumLifetimeMs: 100,
        snapshotBytes: 1024 * 1024,
      },
    });
    const observer = context('observer', ['plugins.observe']);
    const first = await service.subscribe({}, observer);
    await expect(service.subscribe({}, observer)).rejects.toThrow('capacity');
    allowed = false;
    await expect(first.next()).rejects.toThrow();
  });

  test('releases never-consumed subscriptions on idle and service close', async () => {
    const domain = await createDomain(adminPlugin(), true);
    const service = new CortxPluginAdminService({
      projectDomain: domain,
      limits: {
        global: 1,
        perPrincipal: 1,
        creationsPerMinute: 10,
        idleTimeoutMs: 10,
        maximumLifetimeMs: 100,
        snapshotBytes: 1024 * 1024,
      },
    });
    const observer = context('observer', ['plugins.observe']);
    await service.subscribe({}, observer);
    await Bun.sleep(20);
    const replacement = await service.subscribe({}, observer);
    await service.close();
    expect((await replacement.next()).done).toBe(true);
    await expect(service.subscribe({}, observer)).rejects.toThrow('closed');
  });

  test('rejects forged plugin ids before mutation', async () => {
    const domain = await createDomain(adminPlugin(), true);
    const service = new CortxPluginAdminService({ projectDomain: domain });
    const before = await domain.registry.snapshot();

    expect(
      await service.execute(
        { type: 'plugin.disable', pluginId: '../test.admin' },
        context('operator', ['plugins.manage']),
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect((await domain.registry.snapshot()).desiredRevision).toBe(before.desiredRevision);
  });

  test('ordinary plugin administration cannot disable or uninstall first-party workspace infrastructure', async () => {
    const domain = await createDomain(workspaceInfrastructurePlugin(), true);
    const service = new CortxPluginAdminService({ projectDomain: domain });
    const operator = context('operator', ['plugins.manage']);

    expect(await service.execute({ type: 'plugin.disable', pluginId: '@cortx-ai/workspace-tools' }, operator)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await service.execute({ type: 'plugin.uninstall', pluginId: '@cortx-ai/workspace-tools' }, operator)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect((await domain.registry.snapshot()).plugins['@cortx-ai/workspace-tools']?.state).toBe('active');
  });

  test('decodes every action at the runtime boundary and normalizes malformed input', async () => {
    const domain = await createDomain(adminPlugin(), true);
    const service = new CortxPluginAdminService({ projectDomain: domain });
    const operator = context('operator', ['plugins.manage']);
    const before = await domain.registry.snapshot();

    for (const [input, action] of [
      [null, 'unknown'],
      [{}, 'unknown'],
      [{ type: 'plugin.enable' }, 'plugin.enable'],
      [{ type: 'plugin.configure', pluginId: 'test.admin', configuration: null }, 'plugin.configure'],
      [{ type: 'plugin.disable', pluginId: '../test.admin' }, 'plugin.disable'],
      [{ type: 'not-a-plugin-action' }, 'unknown'],
    ] as const) {
      expect(await service.execute(input as never, operator)).toMatchObject({
        ok: false,
        action,
        error: { code: 'invalid_request' },
      });
    }

    expect((await domain.registry.snapshot()).desiredRevision).toBe(before.desiredRevision);
  });
});

async function createDomain(plugin: DeclarativePlugin, enabled: boolean): Promise<ProjectDomain> {
  const root = mkdtempSync(join(tmpdir(), 'cortx-plugin-admin-'));
  roots.push(root);
  const domain = new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `cortx-admin:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('cortx-admin-test'),
    }),
  });
  domains.push(domain);
  await domain.start();
  await domain.register(plugin, { enabled });
  return domain;
}

function adminPlugin(): DeclarativePlugin {
  return definePlugin({
    manifest: {
      manifestVersion: 1,
      id: 'test.admin',
      name: 'Admin Test',
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: { 'agent.eventObserver': { id: 'main', executable: true } },
    },
    setup(ctx) {
      ctx.bind({ type: 'agent.eventObserver', id: 'main', factory: () => ({ onAgentEvent() {} }) });
    },
  });
}

function workspaceInfrastructurePlugin(): DeclarativePlugin {
  return definePlugin({
    manifest: {
      manifestVersion: 1,
      id: '@cortx-ai/workspace-tools',
      name: 'Workspace Tools',
      version: '0.2.0',
      runtime: { main: 'inline' },
      contributes: { 'agent.tool': { id: 'read', executable: true } },
    },
    setup(ctx) {
      ctx.bind({ type: 'agent.tool', id: 'read', factory: () => ({ name: 'read', inputSchema: {}, execute: async () => ({ success: true }) }) });
    },
  });
}

function projectDescriptorPlugin(): DeclarativePlugin {
  const types = [
    'agent.tool',
    'agent.systemTransform',
    'agent.messagesTransform',
        'agent.lifecycle',
    'agent.eventObserver',
    'runtime.workspaceProvider',
    'provider',
    'dispatcher',
    'endpoint',
    'api',
  ];
  return definePlugin({
    manifest: {
      manifestVersion: 1,
      id: 'test.descriptors',
      name: 'Descriptor Test',
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: {
        ...Object.fromEntries(
          types.map((type) => [type, { id: type.replaceAll('.', '-'), executable: true }]),
        ),
        'runtime.toolProfile': {
          id: 'default',
          executable: false,
          metadata: { tools: ['test.descriptors/agent-tool'] },
        },
      },
    },
    setup() {},
  });
}

function context(principalId: string, grants: PluginAdminContext['grants']): PluginAdminContext {
  return { principalId, grants, transport: 'direct' };
}
