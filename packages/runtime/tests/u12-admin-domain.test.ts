import { afterEach, describe, expect, test } from 'bun:test';
import { adminProviderFixture } from '../../../tests/fixtures/admin-provider';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PortableAdminCapabilityKind, PortableAdminInventoryItem, PortableAdminScope } from '@cortx-ai/sdk';
import {
  ACTION_CAPABILITIES,
  AdminDomainService,
  EncryptedSecretStore,
  EphemeralKeyCustodian,
  FileAdminRepository,
  MemoryAdminRepository,
  UnsupportedKeyCustodian,
  createActor,
  createProductionSecretStore,
} from '../src';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('U12 capability administration', () => {
  test('Registry-owned Extension inventory is not persisted or resurrected after uninstall', async () => {
    const profile = { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' };
    const repository = new MemoryAdminRepository();
    const extension: PortableAdminInventoryItem = { schemaVersion: 1, kind: 'plugin', id: 'external', name: 'Extension',
      profileId: profile.profileId, scope: { type: 'global' }, revision: 1, source: 'catalog', enabled: true, configured: true,
      effectiveConfiguration: {}, validation: { status: 'valid', issues: [] }, health: { status: 'healthy' } };
    let installed = true;
    const list = async () => installed ? [extension] : [];
    const service = new AdminDomainService({ profile, repository,
      secrets: new EncryptedSecretStore({ root: temporaryRoot(), namespace: profile.profileId, custodian: new EphemeralKeyCustodian() }),
      pluginAdapter: { list, async execute(input) {
        if (input.uninstall) installed = false;
        return { items: await list() };
      } },
    });
    const first = await service.execute({ commandId: 'first', expectedRevision: 1, action: 'plugin.lifecycle', input: {} }, human());
    expect(first.inventory.items).toContainEqual(extension);
    expect((await repository.load(profile)).items.filter(item => item.kind === 'plugin')).toEqual([]);
    const removed = await service.execute({ commandId: 'remove', expectedRevision: first.inventory.revision,
      action: 'plugin.lifecycle', input: { uninstall: true } }, human());
    expect(removed.inventory.items.filter(item => item.kind === 'plugin')).toEqual([]);
    expect((await service.inventory({ scope: { type: 'global' } }, human())).items.filter(item => item.kind === 'plugin')).toEqual([]);
  });

  test('unmarked legacy rows are preserved instead of inferring ownership from catalog source', async () => {
    const profile = { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' };
    const repository = new MemoryAdminRepository();
    const previous = await repository.load(profile);
    const item: PortableAdminInventoryItem = { schemaVersion: 1, kind: 'plugin', id: 'gone', name: 'Removed',
      profileId: profile.profileId, scope: { type: 'global' }, revision: 1, source: 'catalog', enabled: true, configured: true,
      effectiveConfiguration: {}, validation: { status: 'valid', issues: [] }, health: { status: 'healthy' } };
    await repository.compareAndSwap(1, { ...previous, revision: 2, items: [item, { ...item, kind: 'mcp', id: 'kept', source: 'user' }] });
    const service = new AdminDomainService({ profile, repository,
      secrets: new EncryptedSecretStore({ root: temporaryRoot(), namespace: profile.profileId, custodian: new EphemeralKeyCustodian() }),
      pluginAdapter: { async list() { return []; }, async execute() { return { items: [] }; } },
    });
    const inventory = await service.inventory({ scope: { type: 'global' } }, human());
    expect(inventory.items.map(item => item.id).sort()).toEqual(['gone', 'kept']);
  });

  test('a Registry adapter never hides or deletes Admin-owned catalog declarations', async () => {
    const profile = { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' };
    const repository = new MemoryAdminRepository();
    const service = new AdminDomainService({ profile, repository,
      secrets: new EncryptedSecretStore({ root: temporaryRoot(), namespace: profile.profileId, custodian: new EphemeralKeyCustodian() }),
      pluginAdapter: { async list() { return []; }, async execute() { return { items: [] }; } },
    });
    const created = await service.execute({ commandId: 'declare-plugin', expectedRevision: 1, action: 'capability.upsert',
      input: { kind: 'plugin', id: 'declared', source: 'catalog', configuration: {} } }, human());
    expect(created.inventory.items.map(item => item.id)).toEqual(['declared']);
    const declaration = (await repository.load(profile)).items[0];
    const lifecycle = await service.execute({ commandId: 'lifecycle', expectedRevision: created.inventory.revision,
      action: 'plugin.lifecycle', input: {} }, human());
    expect(lifecycle.inventory.items).toContainEqual(declaration!);
    expect((await repository.load(profile)).items).toContainEqual(declaration!);
  });

  test('first-run Synax Provider configuration encrypts the credential and only projects redacted health', async () => {
    const root = temporaryRoot();
    const observed: unknown[] = [];
    const service = new AdminDomainService({
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
      repository: new MemoryAdminRepository(),
      secrets: new EncryptedSecretStore({
        root,
        namespace: 'profile-1',
        custodian: new EphemeralKeyCustodian(),
      }),
      providerAdapter: adminProviderFixture(async (configuration) => {
        observed.push(structuredClone(configuration));
        return {
          status: 'healthy',
          checkedAt: 12,
          message: 'Provider accepted the Synax-compatible configuration',
          models: [{ id: 'gpt-fixture', name: 'GPT fixture' }],
        };
      }),
      now: () => 12,
      createId: sequenceIds('operation'),
    });

    const result = await service.execute({
      commandId: 'configure-provider-1',
      expectedRevision: 1,
      action: 'provider.configure',
      input: {
        id: 'openai-primary',
        name: 'OpenAI',
        use: '@synax-ai/provider-openai-responses/openai-responses',
        baseURL: 'https://api.openai.com/v1',
        streaming: false,
        credential: 'sk-private-provider-secret',
      },
    }, human());

    expect(observed).toEqual([{
      id: 'openai-primary',
      name: 'OpenAI',
      use: '@synax-ai/provider-openai-responses/openai-responses',
      options: { apiKey: 'sk-private-provider-secret', baseURL: 'https://api.openai.com/v1', streaming: false },
    }]);
    expect(result.kind).toBe('completed');
    expect(JSON.stringify(result)).not.toContain('sk-private-provider-secret');
    expect(result.inventory.items.find((item) => item.kind === 'provider')).toMatchObject({
      id: 'openai-primary',
      revision: 1,
      configured: true,
      effectiveConfiguration: { streaming: false },
      health: { status: 'healthy' },
      secret: { configured: true, redacted: true, destination: 'https://api.openai.com/v1' },
    });
    expect(result.inventory.items.find((item) => item.kind === 'model')).toMatchObject({
      id: 'openai-primary/gpt-fixture',
      source: 'provider',
      configured: true,
    });

    const persisted = readFileSync(join(root, 'profile-1', 'secrets.json'), 'utf8');
    expect(persisted).not.toContain('sk-private-provider-secret');
    expect(persisted).not.toContain('apiKey');
    expect(await service.readSecretForUse('provider', 'openai-primary', {
      profileId: 'profile-1',
      canonicalOrigin: 'https://cortx.example.test',
      destination: 'https://api.openai.com/v1',
    })).toBe('sk-private-provider-secret');
  });

  test('destination changes cannot silently reuse a secret and Agent callers receive a durable proposal only', async () => {
    const service = domain();
    await configureProvider(service, 'configure-provider');
    const before = await service.inventory({ scope: { type: 'global' } }, human());

    await expect(service.execute({
      commandId: 'redirect-without-confirmation',
      expectedRevision: before.revision,
      action: 'provider.configure',
      input: {
        id: 'openai-primary',
        use: '@synax-ai/provider-openai-responses/openai-responses',
        baseURL: 'https://gateway.example.test/v1',
      },
    }, human())).rejects.toMatchObject({ code: 'renewed_confirmation_required' });

    const proposed = await service.execute({
      commandId: 'agent-redirect',
      expectedRevision: before.revision,
      action: 'provider.configure',
      input: {
        id: 'openai-primary',
        use: '@synax-ai/provider-openai-responses/openai-responses',
        baseURL: 'https://gateway.example.test/v1',
        confirmedSecretReuse: true,
      },
    }, agent());

    expect(proposed.kind).toBe('proposal');
    if (proposed.kind !== 'proposal') throw new Error('Expected a proposal');
    expect(proposed.proposal).toMatchObject({
      useCaseId: 'uc.provider.destination.change',
      state: 'proposed',
      egress: { destinations: [{ kind: 'provider', value: 'https://gateway.example.test/v1' }] },
    });
    expect((await service.inventory({ scope: { type: 'global' } }, human())).items.find((item) => item.id === 'openai-primary'))
      .toMatchObject({ effectiveConfiguration: { baseURL: 'https://api.openai.com/v1' } });
  });

  test('rotation, revocation, delete, and profile cleanup remove exact-owner secret material', async () => {
    const service = domain();
    await configureProvider(service, 'configure-provider');
    let inventory = await service.inventory({ scope: { type: 'global' } }, human());
    await service.execute({
      commandId: 'rotate-provider', expectedRevision: inventory.revision,
      action: 'provider.secret.rotate', input: { id: 'openai-primary', credential: 'rotated-private-secret' },
    }, human());
    expect(await service.readSecretForUse('provider', 'openai-primary', owner())).toBe('rotated-private-secret');

    inventory = await service.inventory({ scope: { type: 'global' } }, human());
    await service.execute({
      commandId: 'revoke-provider', expectedRevision: inventory.revision,
      action: 'provider.secret.revoke', input: { id: 'openai-primary' },
    }, human());
    await expect(service.readSecretForUse('provider', 'openai-primary', owner())).rejects.toMatchObject({ code: 'secret_not_found' });

    inventory = await service.inventory({ scope: { type: 'global' } }, human());
    await service.execute({
      commandId: 'delete-provider', expectedRevision: inventory.revision,
      action: 'capability.delete', input: { kind: 'provider', id: 'openai-primary' },
    }, human());
    expect((await service.inventory({ scope: { type: 'global' } }, human())).items.some((item) => item.id === 'openai-primary')).toBe(false);

    await service.deleteProfile(human());
    expect((await service.inventory({ scope: { type: 'global' } }, human())).items).toEqual([]);
  });

  test('production custodians fail closed while explicit loopback development can use an ephemeral key', () => {
    const root = temporaryRoot();
    expect(() => createProductionSecretStore({
      root,
      namespace: 'profile-1',
      host: '0.0.0.0',
      custodian: new UnsupportedKeyCustodian('fixture has no OS credential service'),
    })).toThrow('supported OS key custodian');

    expect(createProductionSecretStore({
      root,
      namespace: 'profile-1',
      host: '127.0.0.1',
      allowEphemeralLoopback: true,
      custodian: new UnsupportedKeyCustodian('fixture has no OS credential service'),
    })).toBeInstanceOf(EncryptedSecretStore);
  });

  test('scoped settings inherit and reset to parent while Agent authority expansion becomes a proposal', async () => {
    const service = domain();
    let inventory = await service.inventory({ scope: { type: 'global' } }, human());
    await service.execute({
      commandId: 'global-language', expectedRevision: inventory.revision,
      action: 'setting.set', input: { section: 'language', key: 'locale', scope: { type: 'global' }, value: 'en-US' },
    }, human());
    inventory = await service.inventory({ scope: { type: 'project', projectId: 'project-1' } }, human());
    expect(inventory.settings.find((setting) => setting.key === 'locale')).toMatchObject({
      value: 'en-US', inherited: true, inheritedFrom: { type: 'global' },
    });
    await service.execute({
      commandId: 'project-language', expectedRevision: inventory.revision,
      action: 'setting.set', input: { section: 'language', key: 'locale', scope: { type: 'project', projectId: 'project-1' }, value: 'zh-CN' },
    }, human());
    inventory = await service.inventory({ scope: { type: 'project', projectId: 'project-1' } }, human());
    expect(inventory.settings.find((setting) => setting.key === 'locale')).toMatchObject({ value: 'zh-CN', inherited: false });
    await service.execute({
      commandId: 'reset-project-language', expectedRevision: inventory.revision,
      action: 'setting.reset', input: { section: 'language', key: 'locale', scope: { type: 'project', projectId: 'project-1' } },
    }, human());
    expect((await service.inventory({ scope: { type: 'project', projectId: 'project-1' } }, human())).settings.find((setting) => setting.key === 'locale'))
      .toMatchObject({ value: 'en-US', inherited: true });

    inventory = await service.inventory({ scope: { type: 'global' } }, human());
    await service.execute({
      commandId: 'agent-create', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'agent', id: 'reviewer', source: 'user', enabled: true,
        configuration: { revision: 'spec-1', authority: ['workspace.read'] },
      },
    }, human());
    inventory = await service.inventory({ scope: { type: 'global' } }, human());
    const proposed = await service.execute({
      commandId: 'agent-escalate', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'agent', id: 'reviewer', source: 'user', enabled: true,
        configuration: { revision: 'spec-2', authority: ['workspace.read', 'external.write'] },
      },
    }, agent());
    expect(proposed).toMatchObject({ kind: 'proposal', proposal: { useCaseId: 'uc.agent.authority.expand' } });
  });

  test('requires renewed human confirmation for connector or MCP destination and egress changes while Agents receive proposals', async () => {
    const service = domain();
    let inventory = await service.inventory({ scope: { type: 'global' } }, human());
    await service.execute({
      commandId: 'connector-create', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'connector', id: 'issues', source: 'user', enabled: true,
        configuration: {
          destination: 'https://issues.example.test', projectScopes: ['project-1'], dataClasses: ['issue.title'],
          redaction: ['credential'], retention: 'none', unattendedEligible: false,
        },
      },
    }, human());

    inventory = await service.inventory({ scope: { type: 'global' } }, human());
    await expect(service.execute({
      commandId: 'connector-human-redirect', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'connector', id: 'issues', source: 'user', enabled: true,
        configuration: {
          destination: 'https://gateway.example.test/api/issues', projectScopes: ['project-1'], dataClasses: ['issue.title', 'issue.body'],
          redaction: ['credential'], retention: 'none', unattendedEligible: false,
        },
      },
    }, human())).rejects.toMatchObject({ code: 'renewed_confirmation_required' });

    const proposed = await service.execute({
      commandId: 'connector-agent-redirect', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'connector', id: 'issues', source: 'user', enabled: true, confirmedEgressChange: true,
        configuration: {
          destination: 'https://gateway.example.test/api/issues', projectScopes: ['project-1'], dataClasses: ['issue.title', 'issue.body'],
          redaction: ['credential'], retention: 'none', unattendedEligible: false,
        },
      },
    }, managingAgent());
    expect(proposed).toMatchObject({
      kind: 'proposal',
      proposal: {
        useCaseId: 'uc.connector.egress.change',
        egress: { destinations: [{ kind: 'https-origin', value: 'https://gateway.example.test' }], dataClasses: ['issue.body', 'issue.title'] },
      },
    });

    inventory = await service.inventory({ scope: { type: 'global' } }, human());
    const changed = await service.execute({
      commandId: 'connector-human-confirmed', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'connector', id: 'issues', source: 'user', enabled: true, confirmedEgressChange: true,
        configuration: {
          destination: 'https://gateway.example.test/api/issues', projectScopes: ['project-1'], dataClasses: ['issue.title', 'issue.body'],
          redaction: ['credential'], retention: 'none', unattendedEligible: false,
        },
      },
    }, human());
    expect(changed).toMatchObject({ kind: 'completed', inventory: { items: [{ id: 'issues', effectiveConfiguration: { destination: 'https://gateway.example.test/api/issues' } }] } });
  });

  test('rejects unversioned or executable plugin Web contracts and keeps third-party execution restricted', async () => {
    const service = domain();
    const inventory = await service.inventory({ scope: { type: 'global' } }, human());
    // Executable UI belongs only to trusted web.extension asset grants. Removing
    // the unused frontend registry does not relax this canonical metadata guard.
    for (const key of ['component', 'module', 'code', 'react', 'render']) {
      await expect(service.execute({
        commandId: `plugin-nested-${key}`, expectedRevision: inventory.revision,
        action: 'capability.upsert', input: { kind: 'plugin', id: 'plugin.example', source: 'catalog', enabled: true,
          configuration: { webContributions: [{ schemaVersion: 1, type: 'settings', id: 'preferences', capabilities: [], lifecycle: 'plugin-generation', failure: 'isolate', nested: [{ [key]: 'forbidden' }] }] },
        },
      }, human())).rejects.toMatchObject({ code: 'invalid_request' });
    }
    await expect(service.execute({
      commandId: 'plugin-unversioned', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'plugin', id: 'plugin.example', source: 'catalog', enabled: true,
        configuration: {
          digest: `sha256:${'a'.repeat(64)}`,
          webContributions: [{ type: 'settings', id: 'preferences' }],
        },
      },
    }, human())).rejects.toMatchObject({ code: 'invalid_request' });

    await expect(service.execute({
      commandId: 'plugin-executable-web', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'plugin', id: 'plugin.example', source: 'catalog', enabled: true,
        configuration: {
          digest: `sha256:${'a'.repeat(64)}`,
          webContributions: [{
            schemaVersion: 1, type: 'artifact-preview', id: 'preview', capabilities: [],
            lifecycle: 'plugin-generation', failure: 'isolate', render: 'remote-module',
          }],
        },
      },
    }, human())).rejects.toMatchObject({ code: 'invalid_request' });

    await expect(service.execute({
      commandId: 'plugin-secret-field', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'plugin', id: 'plugin.example', source: 'catalog', enabled: true,
        configuration: {
          digest: `sha256:${'a'.repeat(64)}`,
          nested: { clientSecret: 'must-not-enter-admin-state' },
        },
      },
    }, human())).rejects.toMatchObject({ code: 'invalid_request' });

    const accepted = await service.execute({
      commandId: 'plugin-declarative', expectedRevision: inventory.revision,
      action: 'capability.upsert', input: {
        kind: 'plugin', id: 'plugin.example', source: 'catalog', enabled: true,
        configuration: {
          digest: `sha256:${'a'.repeat(64)}`,
          webContributions: [{
            schemaVersion: 1, type: 'settings', id: 'preferences', capabilities: ['settings.read'],
            lifecycle: 'plugin-generation', failure: 'isolate', fields: [{ key: 'mode', valueType: 'string' }],
          }],
        },
      },
    }, human());
    expect(accepted).toMatchObject({ kind: 'completed', inventory: { items: [{ integrity: { pinned: true, auditedBuiltIn: false, execution: 'restricted-worker' } }] } });
  });

  test('persists command receipts across restart and excludes plaintext secrets from public state and backup material', async () => {
    const root = temporaryRoot();
    const custodian = new EphemeralKeyCustodian();
    const repository = new FileAdminRepository(root, 'profile-1');
    const secrets = new EncryptedSecretStore({ root: join(root, 'secret-root'), namespace: 'profile-1', custodian });
    const options = {
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
      repository,
      secrets,
      providerAdapter: adminProviderFixture(async () => ({ status: 'healthy' as const, checkedAt: 1, models: [] })),
      now: () => 1,
      createId: sequenceIds('restart-operation'),
    };
    const first = new AdminDomainService(options);
    const command = {
      commandId: 'restart-provider', expectedRevision: 1,
      action: 'provider.configure' as const,
      input: {
        id: 'openai-primary', use: '@synax-ai/provider-openai-responses/openai-responses',
        baseURL: 'https://api.openai.com/v1', credential: 'restart-private-secret',
      },
    };
    const completed = await first.execute(command, human());
    const second = new AdminDomainService(options);
    const replayed = await second.execute(command, human());
    expect(replayed).toEqual(completed);
    expect((await second.inventory({ scope: { type: 'global' } }, human())).revision).toBe(3);

    const backup = allFiles(root).map((path) => readFileSync(path, 'utf8')).join('\n');
    expect(backup).not.toContain('restart-private-secret');
    expect(backup).not.toContain('"credential"');
    expect(backup).not.toContain('"apiKey"');
  });

  test('projects actor-aware authoritative catalogs into effective scoped inventory and command results', async () => {
    const observed: Array<{ scope: PortableAdminScope; principalId: string }> = [];
    const service = new AdminDomainService({
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
      repository: new MemoryAdminRepository(),
      secrets: new EncryptedSecretStore({ root: temporaryRoot(), namespace: 'profile-1', custodian: new EphemeralKeyCustodian() }),
      catalogProjection: {
        async list(scope, actor) {
          observed.push({ scope: structuredClone(scope), principalId: actor.principalId });
          return [
            catalogItem('model', 'model-a'),
            catalogItem('agent-plugin', 'pack-a'),
            catalogItem('skill', 'skill-a'),
            catalogItem('agent', 'reviewer'),
            catalogItem('agent-preset', 'reviewer/default'),
            catalogItem('permission', 'human-1', { authority: ['workspace.read'] }),
            catalogItem('permission', 'human-1', { scope: { type: 'project', projectId: 'project-1' }, authority: ['workspace.read', 'workspace.write'] }),
            catalogItem('server-profile', 'profile-1'),
          ];
        },
      },
    });

    let inventory = await service.inventory({ scope: { type: 'session', projectId: 'project-1', sessionId: 'session-1' } }, human());
    expect(new Set(inventory.items.map((item) => item.kind))).toEqual(new Set([
      'model', 'agent-plugin', 'skill', 'agent', 'agent-preset', 'permission', 'server-profile',
    ]));
    expect(inventory.items.find((item) => item.kind === 'permission')).toMatchObject({
      scope: { type: 'session', projectId: 'project-1', sessionId: 'session-1' },
      inheritedFrom: { type: 'project', projectId: 'project-1' },
      authority: { effective: ['workspace.read', 'workspace.write'] },
    });
    expect(inventory.items.find((item) => item.kind === 'model')).toMatchObject({
      scope: { type: 'session', projectId: 'project-1', sessionId: 'session-1' },
      inheritedFrom: { type: 'global' },
    });

    const result = await service.execute({
      commandId: 'projected-setting',
      expectedRevision: inventory.revision,
      action: 'setting.set',
      input: { section: 'general', key: 'density', scope: { type: 'global' }, value: 'compact' },
    }, human());
    expect(result.kind).toBe('completed');
    if (result.kind !== 'completed') throw new Error('setting command unexpectedly proposed');
    expect(result.inventory.items.map((item) => item.kind)).toContain('server-profile');
    expect(result.inventory.items.map((item) => item.kind)).toContain('agent');
    expect(observed).toEqual([
      { scope: { type: 'session', projectId: 'project-1', sessionId: 'session-1' }, principalId: 'human-1' },
      { scope: { type: 'global' }, principalId: 'human-1' },
    ]);
  });

  test('fails profile-origin isolation without exposing another profile inventory or secret owner', async () => {
    const root = temporaryRoot();
    const repository = new FileAdminRepository(root, 'profile-1');
    const custodian = new EphemeralKeyCustodian();
    const secrets = new EncryptedSecretStore({ root: join(root, 'secrets'), namespace: 'profile-1', custodian });
    const first = new AdminDomainService({
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://one.example.test' }, repository, secrets,
    });
    await first.execute({
      commandId: 'persist-profile-origin', expectedRevision: 1, action: 'setting.set',
      input: { section: 'general', key: 'density', scope: { type: 'global' }, value: 'compact' },
    }, human());
    const wrongOrigin = new AdminDomainService({
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://two.example.test' }, repository, secrets,
    });
    await expect(wrongOrigin.inventory({ scope: { type: 'global' } }, human())).rejects.toMatchObject({ code: 'profile_mismatch' });
  });
});

function domain(): AdminDomainService {
  const root = temporaryRoot();
  return new AdminDomainService({
    profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
    repository: new MemoryAdminRepository(),
    secrets: new EncryptedSecretStore({ root, namespace: 'profile-1', custodian: new EphemeralKeyCustodian() }),
    providerAdapter: adminProviderFixture(async () => ({ status: 'healthy', checkedAt: 1, models: [] })),
    now: () => 1,
    createId: sequenceIds('id'),
  });
}

async function configureProvider(service: AdminDomainService, commandId: string): Promise<void> {
  await service.execute({
    commandId,
    expectedRevision: 1,
    action: 'provider.configure',
    input: {
      id: 'openai-primary',
      use: '@synax-ai/provider-openai-responses/openai-responses',
      baseURL: 'https://api.openai.com/v1',
      credential: 'initial-private-secret',
    },
  }, human());
}

function human() {
  return createActor({
    actorId: 'human-1', kind: 'human', principalId: 'human-1', authenticated: true,
    capabilities: [
      ACTION_CAPABILITIES.serverAdmin,
      ACTION_CAPABILITIES.secretSubmit,
      ACTION_CAPABILITIES.secretUse,
      ACTION_CAPABILITIES.permissionManage,
      ACTION_CAPABILITIES.pluginManage,
      ACTION_CAPABILITIES.humanApprove,
    ],
  });
}

function agent() {
  return createActor({
    actorId: 'agent-1', kind: 'agent', principalId: 'human-1', authenticated: true,
    capabilities: [],
  });
}

function managingAgent() {
  return createActor({
    actorId: 'agent-manager', kind: 'agent', principalId: 'human-1', authenticated: true,
    capabilities: [ACTION_CAPABILITIES.permissionManage],
  });
}

function owner() {
  return {
    profileId: 'profile-1',
    canonicalOrigin: 'https://cortx.example.test',
    destination: 'https://api.openai.com/v1',
  };
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cortx-u12-admin-'));
  roots.push(root);
  return root;
}

function sequenceIds(prefix: string): () => string {
  let value = 0;
  return () => `${prefix}-${++value}`;
}

function allFiles(root: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) result.push(...allFiles(path));
    else result.push(path);
  }
  return result;
}

function catalogItem(
  kind: PortableAdminCapabilityKind,
  id: string,
  options: { scope?: PortableAdminScope; authority?: string[] } = {},
): PortableAdminInventoryItem {
  return {
    schemaVersion: 1,
    kind,
    id,
    name: id,
    profileId: 'profile-1',
    scope: options.scope ?? { type: 'global' },
    revision: 1,
    source: 'server',
    enabled: true,
    configured: true,
    effectiveConfiguration: { management: 'authoritative-catalog' },
    validation: { status: 'valid', issues: [] },
    health: { status: 'healthy' },
    ...(options.authority ? { authority: { requested: options.authority, effective: options.authority, expansionRequiresApproval: false } } : {}),
  };
}
