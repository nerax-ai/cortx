import { afterEach, describe, expect, test } from 'bun:test';
import {
  MemoryPluginSecretsBackend,
  createMemoryPluginRuntimeDomain,
  type DeclarativePlugin,
  type JsonObject,
  type SecretRef,
} from '@nerax-ai/plugin';
import { Synax, type SynaxContributionAuthorizationRequest } from '@synax-ai/core';
import type { Provider } from '@synax-ai/sdk';
import { ACTION_CAPABILITIES, AdminDomainService, EncryptedSecretStore, EphemeralKeyCustodian, MemoryAdminRepository, createActor, ProjectDomain, type SynaxProviderConfiguration } from '@cortx-ai/runtime';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SynaxProviderActivationBridge } from '../src/synax-provider-activation';
import { listServerModels } from '../src/routes/catalog-routes';
import { bootstrapAdminProviders } from '../src/provider-admin-bootstrap';
import { Hono } from 'hono';
import { createAuthMiddleware } from '../src/auth';
import { mountAdminRoutes } from '../src/routes/admin-routes';
import { currentSynaxModelCatalog } from '../src/synax-model-catalog';
import { CortxRuntime } from '@cortx-ai/runtime';

const roots: string[] = [];
const domains: ProjectDomain[] = [];
const synaxes: Synax[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  await Promise.allSettled(synaxes.splice(0).map((synax) => synax.close()));
  await Promise.allSettled(domains.splice(0).map((domain) => domain.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('SynaxProviderActivationBridge', () => {
  test('removal preserves user groups and externally replaced managed groups without advertising dead routes', async () => {
    const domain = await providerDomain([]);
    const bridge = new SynaxProviderActivationBridge();
    const userGroup = { id: 'zhipu', members: [{ provider: 'zhipu', model: 'fixture-model' }] };
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [userGroup], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);
    await bridge.activate(synax, configuration('user-group'));
    await bridge.remove(synax, 'zhipu');
    expect(synax.getGroup('zhipu')).toBe(userGroup);
    expect(currentSynaxModelCatalog(synax)).toEqual([]);
    synax.markGroupRemoved('zhipu');
    await bridge.activate(synax, configuration('managed-group'));
    const replacement = { id: 'zhipu', members: [{ provider: 'another', model: 'other-model' }] };
    synax.addGroup(replacement);
    await bridge.remove(synax, 'zhipu');
    expect(synax.getGroup('zhipu')).toBe(replacement);
    expect(currentSynaxModelCatalog(synax)).toEqual([]);
  });

  test('aborted and expired preparations cannot resolve their transient SecretRefs again', async () => {
    const authorized: SynaxContributionAuthorizationRequest[] = [];
    const domain = await providerDomain([]);
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [], logger: testLogger(), resolveSecret: bridge.resolveSecret,
      authorizeContributionConfiguration(request) { authorized.push(request); return true; } });
    synaxes.push(synax);
    const prepared = await bridge.prepare(synax, configuration('aborted'));
    await prepared.abort();
    const expired = await bridge.prepare(synax, configuration('expired'), { timeoutMs: 15 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(expired.commit()).rejects.toThrow();
    for (const request of authorized) {
      expect(await bridge.resolveSecret(request.configuration.apiKey as unknown as SecretRef, {
        type: 'provider', canonicalId: 'test.provider/main', instanceId: 'zhipu', field: 'apiKey',
      })).toBeUndefined();
    }
  });

  test('Admin to live Synax to HTTP catalog and language call; disable, rotate, restart and delete remain consistent', async () => {
    const domain = await providerDomain([]);
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);
    const root = mkdtempSync(join(tmpdir(), 'provider-admin-chain-')); roots.push(root);
    const repository = new MemoryAdminRepository();
    const service = new AdminDomainService({
      profile: { profileId: 'chain', canonicalOrigin: 'https://cortx.test' }, repository,
      secrets: new EncryptedSecretStore({ root, namespace: 'chain', custodian: new EphemeralKeyCustodian() }),
      providerAdapter: { prepare: (config) => bridge.prepare(synax, { ...config, use: 'test.provider/main' }), remove: (id) => bridge.remove(synax, id) },
    });
    const actor = createActor({ actorId: 'admin', principalId: 'admin', kind: 'human', authenticated: true,
      capabilities: [ACTION_CAPABILITIES.serverAdmin, ACTION_CAPABILITIES.secretSubmit] });
    let serial = 0;
    const app = new Hono();
    app.use('*', createAuthMiddleware({ apiKey: 'fixture-admin' }));
    mountAdminRoutes(app, { service });
    app.get('/models', (c) => c.json(listServerModels({ model: 'unavailable-default', getModelCatalog: () => currentSynaxModelCatalog(synax) })));
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch }); servers.push(server);
    const request = (path: string, init: RequestInit = {}) => fetch(new URL(path, server.url), {
      ...init, headers: { authorization: 'Bearer fixture-admin', 'content-type': 'application/json' },
    });
    const execute = async (action: Parameters<AdminDomainService['execute']>[0]['action'], input: Parameters<AdminDomainService['execute']>[0]['input']) => {
      const response = await request('/admin/commands', { method: 'POST', body: JSON.stringify({
        commandId: `chain-${++serial}`, expectedRevision: (await service.inventory({ scope: { type: 'global' } }, actor)).revision, action, input,
      }) });
      expect(response.status).toBe(200);
      return response.json();
    };
    const models = async () => (await (await request('/models')).json()) as Array<{ id: string }>;
    expect(await models()).toEqual([]);
    await execute('provider.configure', { id: 'zhipu', use: '@fixture/provider/main', baseURL: 'https://provider.example/v1', credential: 'key', upstreamModel: 'fixture-model' });
    expect((await models()).map((model) => model.id)).toEqual(['zhipu', 'zhipu/fixture-model']);
    const runtime = new CortxRuntime({ language: synax.language, model: 'zhipu', getModelCatalog: () => currentSynaxModelCatalog(synax) });
    try {
      const session = await runtime.createSession({ model: 'zhipu', toolMode: 'none' });
      expect(runtime.getSession(session.id).contextWindowTokens).toBe(4096);
    } finally { await runtime.close(); }
    await synax.language.generate({ model: 'zhipu/fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] });
    await execute('capability.disable', { kind: 'provider', id: 'zhipu' });
    expect(await models()).toEqual([]);
    await expect(synax.language.generate({ model: 'zhipu/fixture-model', messages: [] })).rejects.toThrow();
    let restored = 0;
    await bootstrapAdminProviders({ service, legacyProviders: [], actor, async activateProvider() { restored++; } });
    expect(restored).toBe(0);
    await execute('provider.secret.rotate', { id: 'zhipu', credential: 'rotated' });
    expect(await models()).toEqual([]);
    await execute('capability.enable', { kind: 'provider', id: 'zhipu' });
    expect((await models()).length).toBe(2);
    await execute('capability.delete', { kind: 'provider', id: 'zhipu' });
    expect(await models()).toEqual([]);
  });

  test('deadline and cancellation prevent late probes and expired preparations from publishing', async () => {
    let resolveProbe!: () => void;
    const pendingProbe = new Promise<void>((resolve) => { resolveProbe = resolve; });
    const domain = await providerDomain([], (candidate, options) => {
      if (options.apiKey === 'slow') candidate.language!.generate = async () => {
        await pendingProbe;
        return { id: 'late', created: 0, model: 'fixture-model', choices: [] };
      };
      return candidate;
    });
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);
    await bridge.activate(synax, configuration('original'));
    const original = synax.getProvider('zhipu');
    const slow = configuration('slow'); slow.options.apiKey = 'slow';
    await expect(bridge.prepare(synax, slow, { timeoutMs: 15 })).rejects.toThrow();
    resolveProbe();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(synax.getProvider('zhipu')).toBe(original);
    const expired = await bridge.prepare(synax, configuration('expired'), { timeoutMs: 15 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(expired.commit()).rejects.toThrow();
    expect(synax.getProvider('zhipu')).toBe(original);
    const controller = new AbortController();
    const cancelled = await bridge.prepare(synax, configuration('cancelled'), { signal: controller.signal });
    controller.abort();
    await expect(cancelled.commit()).rejects.toThrow();
    expect(synax.getProvider('zhipu')).toBe(original);
  });

  test('does not overwrite another Provider group even with case-insensitive IDs', async () => {
    const domain = await providerDomain([]);
    const bridge = new SynaxProviderActivationBridge();
    const group = { id: 'ZHIPU', members: [{ provider: 'other', model: 'other-model' }] };
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [group], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);
    await expect(bridge.prepare(synax, configuration('collision'))).rejects.toThrow('conflicts');
    expect(synax.getGroup('zhipu')).toBe(group);
    expect(synax.getProvider('zhipu')).toBeUndefined();
  });

  test('rejects a failed candidate probe before replacing the live Provider', async () => {
    const domain = await providerDomain([], (candidate, options) => {
      if (options.apiKey === 'rejected-credential') {
        candidate.language!.generate = async () => { throw new Error('private upstream rejection'); };
      }
      return candidate;
    });
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);
    await bridge.activate(synax, configuration('original'));
    const original = synax.getProvider('zhipu');
    const rejected = configuration('replacement');
    rejected.options.apiKey = 'rejected-credential';

    await expect(bridge.activate(synax, rejected)).rejects.toThrow();
    expect(synax.getProvider('zhipu')).toBe(original);
  });

  test('requires an explicit upstream model when no unique existing member supplies one', async () => {
    const domain = await providerDomain([], (candidate) => {
      candidate.language!.models = async () => [];
      return candidate;
    });
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);

    const missing = configuration('empty');
    delete missing.upstreamModel;
    await expect(bridge.activate(synax, missing)).rejects.toThrow('upstream model');
    expect(synax.getProvider('zhipu')).toBeUndefined();
  });

  test('prepares without publishing and aborts without replacing the live instance', async () => {
    const domain = await providerDomain([]);
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);
    await bridge.activate(synax, configuration('original'));
    const original = synax.getProvider('zhipu');
    const aborted = await bridge.prepare(synax, configuration('cancelled'));
    expect(synax.getProvider('zhipu')).toBe(original);
    await aborted.abort();
    await aborted.abort();
    await expect(aborted.commit()).rejects.toThrow();
    expect(synax.getProvider('zhipu')).toBe(original);
    const next = await bridge.prepare(synax, configuration('next'));
    expect(synax.getProvider('zhipu')).toBe(original);
    await next.commit();
    await next.commit();
    expect(synax.getProvider('zhipu')).not.toBe(original);
  });

  test('a same-ID provider replacement after the probe cannot claim the managed group', async () => {
    const domain = await providerDomain([]);
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);
    const update = synax.updateProvider.bind(synax);
    synax.updateProvider = async (config, options) => {
      await update(config, options);
      await update(provider(config.id, 'replacement'));
    };
    await expect(bridge.activate(synax, configuration('original'))).rejects.toThrow('publication');
    expect(synax.getGroup('zhipu')).toBeUndefined();
    expect(synax.getProvider('zhipu')?.name).toBe('replacement');
  });

  test('uses a unique member upstream ID, not the public group ID, with empty discovery', async () => {
    const models: string[] = [];
    const domain = await providerDomain([], (candidate) => {
      candidate.language!.models = async () => [];
      candidate.language!.generate = async (request) => {
        models.push(request.model);
        return { id: 'probe', created: 0, model: request.model, choices: [] };
      };
      return candidate;
    });
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({ registry: domain.registry, providers: [], groups: [{ id: 'public', members: [{ provider: 'zhipu', model: 'actual-upstream' }] }], logger: testLogger(), resolveSecret: bridge.resolveSecret });
    synaxes.push(synax);
    const config = configuration('empty discovery');
    delete config.upstreamModel;
    await bridge.activate(synax, config);
    expect(models).toEqual(['actual-upstream']);
  });

  test('hydrates an admin credential through a scoped one-shot SecretRef', async () => {
    const seen: JsonObject[] = [];
    const authorized: SynaxContributionAuthorizationRequest[] = [];
    const domain = await providerDomain(seen);
    const bridge = new SynaxProviderActivationBridge();
    const synax = new Synax({
      registry: domain.registry,
      providers: [],
      groups: [],
      logger: testLogger(),
      resolveSecret: bridge.resolveSecret,
      authorizeContributionConfiguration(request) {
        authorized.push(request);
        return true;
      },
    });
    synaxes.push(synax);

    await bridge.activate(synax, configuration('first-name'));
    await bridge.activate(synax, configuration('updated-name'));

    expect(seen).toEqual([
      { apiKey: 'runtime-secret', baseURL: 'https://provider.example/v1' },
      { apiKey: 'runtime-secret', baseURL: 'https://provider.example/v1' },
    ]);
    expect(synax.getProvider('zhipu')?.id).toBe('zhipu');
    expect(authorized).toHaveLength(2);
    const ref = authorized[0]!.configuration.apiKey as unknown as SecretRef;
    expect(ref).toMatchObject({ backend: 'cortx-admin-transient', name: 'provider:zhipu:apiKey' });
    expect(JSON.stringify(authorized)).not.toContain('runtime-secret');
    expect(await bridge.resolveSecret(ref, {
      type: 'provider',
      canonicalId: 'test.provider/main',
      instanceId: 'zhipu',
      field: 'apiKey',
    })).toBeUndefined();
  });
});

function configuration(name: string): SynaxProviderConfiguration {
  return {
    id: 'zhipu',
    name,
    use: 'test.provider/main',
    upstreamModel: 'fixture-model',
    options: {
      apiKey: 'runtime-secret',
      baseURL: 'https://provider.example/v1',
    },
  };
}

async function providerDomain(seen: JsonObject[], customize?: (candidate: Provider, options: Readonly<JsonObject>) => Provider): Promise<ProjectDomain> {
  const root = mkdtempSync(join(tmpdir(), 'cortx-synax-provider-'));
  roots.push(root);
  const domain = new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `synax-provider:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('synax-provider-test'),
    }),
  });
  domains.push(domain);
  await domain.start();
  const mutation = await domain.registry.register(providerPlugin(seen, customize), { enabled: true });
  if (!mutation.accepted) throw new Error('Provider plugin registration was rejected');
  const result = await mutation.operation.wait();
  if (result.status !== 'succeeded') throw new Error(result.diagnostic?.message ?? result.status);
  return domain;
}

function providerPlugin(seen: JsonObject[], customize?: (candidate: Provider, options: Readonly<JsonObject>) => Provider): DeclarativePlugin {
  return {
    manifest: {
      manifestVersion: 1,
      id: 'test.provider',
      name: 'Test Provider',
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: {
        provider: {
          id: 'main',
          executable: true,
          schema: {
            fields: [
              { name: 'apiKey', type: 'string', secret: true, required: true },
              { name: 'baseURL', type: 'string', required: true },
            ],
          },
        },
      },
    },
    setup(context) {
      context.bind({
        type: 'provider',
        id: 'main',
        factory(options, host) {
          seen.push(structuredClone(options));
          const candidate = provider(host.instanceId, host.instanceId);
          return customize ? customize(candidate, options) : candidate;
        },
      });
    },
  };
}

function provider(id: string, name: string): Provider {
  return {
    id,
    name,
    models: [{ id: 'fixture-model', type: 'language', name: 'Fixture', limits: { context: 4096, output: 64 } }],
    language: {
      async generate() {
        return { id: 'response', created: 0, model: 'test', choices: [] };
      },
      async *stream() {},
      async models() {
        return [{ id: 'fixture-model', name: 'Fixture model', limits: { context: 4096, output: 64 } }];
      },
    },
  };
}

function testLogger(): any {
  const logger = { debug() {}, info() {}, warn() {}, error() {}, scope: () => logger, withContext: () => logger };
  return logger;
}
