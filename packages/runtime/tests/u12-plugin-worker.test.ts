import { describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MemoryPluginSecretsBackend,
  PluginRegistry,
  EffectScope,
  definePlugin,
  runPluginFixtureHost,
  createDesiredPluginState,
  createMemoryPluginRuntimeDomain,
  type CandidateLoader,
  type PluginSourceAdapter,
} from '@nerax-ai/plugin';
import type { PortableAdminInventoryItem } from '@cortx-ai/sdk';
import {
  AdminDomainError,
  RestrictedPluginExecutionBoundary,
  createRestrictedPluginCandidateLoader,
  type RestrictedPluginWorkerPort,
} from '../src';

describe('U12 restricted plugin execution boundary', () => {
  test('fails closed without an out-of-process substrate and requires a current digest-bound permission review', async () => {
    const unavailable = new RestrictedPluginExecutionBoundary({
      worker: worker(false),
      productStorageRoots: ['/product-data'],
    });
    await expect(unavailable.activate({
      plugin: plugin(), reviewedPluginRevision: 4, grants: { capabilities: [], workspaceRoots: [], networkDestinations: [] },
    })).rejects.toMatchObject({ code: 'operation_failed' });

    const boundary = new RestrictedPluginExecutionBoundary({ worker: worker(true), productStorageRoots: ['/product-data'] });
    await expect(boundary.activate({
      plugin: plugin(), reviewedPluginRevision: 3, grants: { capabilities: [], workspaceRoots: [], networkDestinations: [] },
    })).rejects.toMatchObject({ code: 'renewed_confirmation_required' });
  });

  test('passes only bounded grants to the worker and denies product storage, ambient environment, arbitrary network, and secret values', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'cortx-u12-plugin-workspace-'));
    const productRoot = mkdtempSync(join(tmpdir(), 'cortx-u12-plugin-product-'));
    const observed: unknown[] = [];
    const boundary = new RestrictedPluginExecutionBoundary({
      worker: worker(true, observed),
      productStorageRoots: [productRoot],
    });
    try {
      await expect(boundary.activate({
        plugin: plugin(), reviewedPluginRevision: 4,
        grants: { capabilities: ['workspace.read'], workspaceRoots: [join(productRoot, 'plugins')], networkDestinations: [] },
      })).rejects.toMatchObject({ code: 'forbidden' });

      const linkedProductRoot = join(workspace, 'linked-product-storage');
      symlinkSync(productRoot, linkedProductRoot, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(boundary.activate({
        plugin: plugin(), reviewedPluginRevision: 4,
        grants: { capabilities: ['workspace.read'], workspaceRoots: [linkedProductRoot], networkDestinations: [] },
      })).rejects.toMatchObject({ code: 'forbidden' });

      const activated = await boundary.activate({
        plugin: plugin(), reviewedPluginRevision: 4,
        grants: {
          capabilities: ['workspace.read', 'artifact.write'],
          workspaceRoots: [workspace],
          networkDestinations: ['https://api.example.test/v1'],
        },
      });
      expect(activated).toEqual({ generation: 'worker-generation-1', isolation: 'fixture-out-of-process' });
      expect(observed).toEqual([{
        protocolVersion: 1,
        plugin: { id: 'plugin.example', revision: 4, digest: `sha256:${'a'.repeat(64)}` },
        grants: {
          capabilities: ['artifact.write', 'workspace.read'],
          workspaceRoots: [realpathSync.native(workspace)],
          networkDestinations: ['https://api.example.test/v1'],
          environment: {},
          secretHandles: [],
        },
      }]);
      expect(JSON.stringify(observed)).not.toContain('process.env');
      expect(JSON.stringify(observed)).not.toContain(productRoot);
      expect(JSON.stringify(observed)).not.toMatch(/apiKey|credential|password|token|secretValue/i);
      await boundary.unload('plugin.example', 'worker-generation-1');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(productRoot, { recursive: true, force: true });
    }
  });

  test('routes external candidates to worker RPC while only digest-audited built-ins reach the ambient loader', async () => {
    const observed: unknown[] = [];
    const unloaded: string[] = [];
    const boundary = new RestrictedPluginExecutionBoundary({
      worker: {
        ...worker(true, observed),
        async activate(request) {
          observed.push(structuredClone(request));
          return {
            generation: `worker:${request.plugin.id}:${request.plugin.revision}`,
            bindings: [{ type: 'command', id: 'read', factory: () => 'rpc-result' }],
          };
        },
        async unload(pluginId, generation) {
          unloaded.push(`${pluginId}:${generation}`);
        },
      },
      productStorageRoots: ['/product-data'],
    });
    let ambientLoads = 0;
    const ambient: CandidateLoader = async () => {
      ambientLoads++;
      return { setup() {} };
    };
    const digest = `sha256:${'b'.repeat(64)}`;
    const wrap = createRestrictedPluginCandidateLoader({
      boundary,
      auditedBuiltIns: { 'builtin.example': [digest] },
      reviewGrants: async (desired, reviewedDigest) => {
        if (desired.id === 'unreviewed.example' || reviewedDigest !== digest) return undefined;
        return { capabilities: ['workspace.read'], workspaceRoots: ['/workspace'], networkDestinations: ['https://api.example.test/v1'] };
      },
    });
    const load = wrap(ambient);
    const builtIn = desired('builtin.example', digest);
    await load(builtIn, new AbortController().signal, { desiredRevision: 2, generation: 1 });
    expect(ambientLoads).toBe(1);

    const thirdParty = desired('third-party.example', digest);
    const loaded = await load(thirdParty, new AbortController().signal, { desiredRevision: 7, generation: 3 });
    const fixture = await runPluginFixtureHost({
      plugin: definePlugin({ manifest: thirdParty.manifest, setup: loaded.setup }),
    });
    const scope = new EffectScope('worker-test-host');
    try {
      expect(ambientLoads).toBe(1);
      expect(fixture.contributions).toHaveLength(1);
      const lease = await fixture.registry.resolveContribution(thirdParty.id, 'command', 'read');
      expect(await lease.invoke({}, {
        signal: scope.signal,
        abort: (reason) => scope.abort(reason),
        dispose: (_value, reason) => scope.close(reason),
      })).toBe('rpc-result');
      expect(observed).toEqual([expect.objectContaining({
        plugin: expect.objectContaining({ id: 'third-party.example', revision: 7, hostGeneration: 3, digest }),
        grants: expect.objectContaining({ environment: {}, secretHandles: [] }),
      })]);
    } finally {
      try { await scope.close(); } finally { await fixture.close(); }
    }
    expect(unloaded).toEqual(['third-party.example:worker:third-party.example:7']);

    const unreviewedDesired = desired('unreviewed.example', digest);
    const unreviewed = await load(unreviewedDesired, new AbortController().signal, { desiredRevision: 8, generation: 1 });
    await expect(runPluginFixtureHost({
      plugin: definePlugin({ manifest: unreviewedDesired.manifest, setup: unreviewed.setup }),
    })).rejects.toThrow('Plugin setup for unreviewed.example@1 failed');
    expect(ambientLoads).toBe(1);
    expect(observed).toHaveLength(1);
  });

  test('keeps restricted generations under the real Manager lifecycle and never calls the ambient loader', async () => {
    const approved = new Set<string>();
    const unloads: string[] = [];
    const digest = (value: string) => `sha256:${value.repeat(64)}`;
    let nextVersion = '1.0.0';
    let nextDigest = digest('a');
    approved.add(nextDigest);
    const externalDesired = () => createDesiredPluginState({
      packageName: 'manager.worker.plugin',
      manifest: {
        manifestVersion: 1,
        id: 'manager.worker.plugin',
        name: 'Manager worker plugin',
        version: nextVersion,
        runtime: { main: 'index.js' },
        permissions: ['workspace.read'],
        contributes: { command: [{ id: 'read', executable: true }] },
      },
      artifactKey: `/plugins/manager.worker.plugin/${nextVersion}`,
      artifactIdentity: nextDigest,
      integrity: nextDigest,
      enabled: true,
    });
    const source: PluginSourceAdapter = {
      runtimeDomainId: 'restricted-manager-domain',
      async prepareInstall() { return { desired: externalDesired() }; },
      async prepareRefresh() { return { desired: externalDesired() }; },
    };
    let ambientLoads = 0;
    const managerRoot = mkdtempSync(join(tmpdir(), 'cortx-u12-plugin-manager-'));
    const boundary = new RestrictedPluginExecutionBoundary({
      worker: {
        available: true,
        isolation: 'fixture-rpc-worker',
        async activate(request) {
          const generation = `${request.plugin.version}@${request.plugin.hostGeneration}`;
          return {
            generation,
            bindings: [{ type: 'command', id: 'read', factory: () => generation }],
          };
        },
        async unload(pluginId, generation) { unloads.push(`${pluginId}:${generation}`); },
      },
      productStorageRoots: ['/product-data'],
    });
    const registry = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId: 'restricted-manager-domain',
        root: managerRoot,
        secretsBackend: new MemoryPluginSecretsBackend('restricted-manager-secrets'),
        source,
        loadExternal: async () => {
          ambientLoads++;
          throw new Error('ambient loader must not execute third-party plugin code');
        },
        wrapExternalCandidateLoader: createRestrictedPluginCandidateLoader({
          boundary,
          reviewGrants: async (_desired, reviewedDigest) => approved.has(reviewedDigest)
            ? { capabilities: ['workspace.read'], workspaceRoots: [], networkDestinations: [] }
            : undefined,
        }),
      }),
    });

    try {
      await registry.start();
      const installed = await registry.install('fixture:manager', { enabled: true });
      if (!installed.accepted) throw new Error('restricted install rejected');
      expect((await installed.operation.wait()).status).toBe('succeeded');
      expect(await (await registry.resolveContribution('manager.worker.plugin', 'command', 'read')).invoke({}, hostContext())).toBe('1.0.0@1');

      nextVersion = '2.0.0';
      nextDigest = digest('b');
      const failed = await registry.refresh('manager.worker.plugin');
      if (!failed.accepted) throw new Error('restricted refresh rejected');
      expect((await failed.operation.wait()).status).toBe('failed');
      expect((await registry.snapshot()).plugins['manager.worker.plugin']).toMatchObject({ state: 'active', generation: 1 });
      expect(await (await registry.resolveContribution('manager.worker.plugin', 'command', 'read')).invoke({}, hostContext())).toBe('1.0.0@1');

      approved.add(nextDigest);
      const retried = await registry.retry('manager.worker.plugin');
      if (!retried.accepted) throw new Error('restricted retry rejected');
      expect((await retried.operation.wait()).status).toBe('succeeded');
      // The denied replacement consumed generation 2; retries must not reuse it.
      expect(await (await registry.resolveContribution('manager.worker.plugin', 'command', 'read')).invoke({}, hostContext())).toBe('2.0.0@3');
      expect(unloads).toEqual(['manager.worker.plugin:1.0.0@1']);

      const disabled = await registry.disable('manager.worker.plugin');
      if (!disabled.accepted) throw new Error('restricted disable rejected');
      await disabled.operation.wait();
      const enabled = await registry.enable('manager.worker.plugin');
      if (!enabled.accepted) throw new Error('restricted enable rejected');
      await enabled.operation.wait();
      const uninstalled = await registry.uninstall('manager.worker.plugin');
      if (!uninstalled.accepted) throw new Error('restricted uninstall rejected');
      await uninstalled.operation.wait();
      expect(unloads).toEqual([
        'manager.worker.plugin:1.0.0@1',
        'manager.worker.plugin:2.0.0@3',
        'manager.worker.plugin:2.0.0@4',
      ]);
      expect(ambientLoads).toBe(0);
    } finally {
      await registry.close().catch(() => undefined);
      rmSync(managerRoot, { recursive: true, force: true });
    }
  });
});

function desired(id: string, digest: string) {
  return createDesiredPluginState({
    packageName: id,
    manifest: {
      manifestVersion: 1,
      id,
      name: id,
      version: '1.0.0',
      runtime: { main: 'index.js' },
      contributes: { command: [{ id: 'read', executable: true }] },
    },
    artifactKey: `/plugins/${id}`,
    artifactIdentity: digest,
    integrity: digest,
    enabled: true,
  });
}

function plugin(): PortableAdminInventoryItem {
  return {
    schemaVersion: 1,
    kind: 'plugin',
    id: 'plugin.example',
    name: 'Example plugin',
    profileId: 'profile-1',
    scope: { type: 'global' },
    revision: 4,
    source: 'catalog',
    enabled: true,
    configured: true,
    effectiveConfiguration: {},
    validation: { status: 'valid', issues: [] },
    health: { status: 'healthy' },
    integrity: { digest: `sha256:${'a'.repeat(64)}`, pinned: true, auditedBuiltIn: false, execution: 'restricted-worker' },
  };
}

function worker(available: boolean, observed: unknown[] = []): RestrictedPluginWorkerPort {
  return {
    available,
    isolation: 'fixture-out-of-process',
    async activate(request) {
      observed.push(structuredClone(request));
      return { generation: 'worker-generation-1' };
    },
    async unload() {},
  };
}

function hostContext() {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: (reason?: unknown) => controller.abort(reason),
    async dispose() {},
  };
}
