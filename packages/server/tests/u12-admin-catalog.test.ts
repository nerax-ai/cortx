import { describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesiredPluginState } from '@nerax-ai/plugin';
import {
  AdminDomainService,
  EncryptedSecretStore,
  EphemeralKeyCustodian,
  MemoryAdminRepository,
  createActor,
} from '@cortx-ai/runtime';
import type { PluginAdminService, ProviderConfig } from '@synax-ai/sdk';
import { CanonicalPluginAdminAdapter } from '../src/admin-composition';
import { createServerAdminCatalogProjection } from '../src/admin-catalog-projection';
import { bootstrapAdminProviders } from '../src/provider-admin-bootstrap';
import { resolveTrustedProjectModule, reviewedRestrictedPluginGrants } from '../src/restricted-plugin-runtime';

describe('U12 Server admin catalog projection', () => {
  test('projects every authoritative Server catalog without leaking skill content or unrelated principals', async () => {
    const actor = createActor({
      actorId: 'auth:principal-a',
      kind: 'human',
      principalId: 'principal-a',
      authenticated: true,
      capabilities: ['workspace.read', 'permission.manage'],
    });
    const projection = createServerAdminCatalogProjection({
      profileId: 'profile-1',
      canonicalOrigin: 'https://cortx.example.test',
      listModels: () => [{ id: 'model-a', name: 'Model A', contextWindowTokens: 128_000, reasoningEfforts: [{ value: 'high', label: 'High' }] }],
      listAgentPlugins: async (received) => {
        expect(received).toEqual(actor);
        return [{
          id: 'review-pack', name: 'review-pack', version: '1.2.3', description: 'Review skills',
          sourcePath: '/workspace/review-pack', installedAt: 12, creatorPrincipalId: 'principal-a',
          status: 'available',
          plugin: {
            name: 'review-pack', path: '/workspace/review-pack', manifestPath: '/workspace/review-pack/plugin.json',
            format: 'portable', diagnostics: [], resources: [
              { id: 'review-pack:skill:review', kind: 'skill', name: 'review', description: 'Review code', path: '/workspace/review-pack/skills/review/SKILL.md', body: 'private prompt content', modelInvocable: true, userInvocable: true },
              { id: 'review-pack:agent:reviewer', kind: 'agent', name: 'reviewer', path: '/workspace/review-pack/agents/reviewer.md', systemPrompt: 'private agent content' },
              { id: 'review-pack:command:check', kind: 'command', name: 'check', path: '/workspace/review-pack/commands/check.md', body: 'private command content', modelInvocable: true, userInvocable: true },
              { id: 'review-pack:hook:Stop/0', kind: 'hook', name: 'Stop/0', path: '/workspace/review-pack/hooks/hooks.json', event: 'Stop', order: 0, executable: true, declaration: { type: 'command', command: 'private hook command' } },
              { id: 'review-pack:mcp:tools', kind: 'mcp', name: 'tools', path: '/workspace/review-pack/.mcp.json', declaration: { command: 'private mcp command', env: { TOKEN: 'private mcp token' } } },
            ],
          },
        }];
      },
      listAgentPresets: async (scope, received) => {
        expect(scope).toEqual({ type: 'project', projectId: 'project-1' });
        expect(received).toEqual(actor);
        return [{
          templateId: 'template-reviewer', name: 'Reviewer default', description: 'Default reviewer', revision: 3,
          scope: { kind: 'project', projectId: 'project-1' },
          agentPreset: {
            presetId: 'default', agent: { plugin: 'review-pack', id: 'review-pack:agent:reviewer' },
            overrides: { model: 'model-a', tokenBudget: 4_000, clientSecret: 'private-client-secret', accessToken: 'private-access-token' },
          },
        }];
      },
      permissionFor: (received) => ({
        principalId: received.principalId,
        actorKind: received.kind,
        executionProfile: received.executionProfile,
        capabilities: received.capabilities,
        allowedWorkspaceRoots: ['/workspace'],
        allowedContributions: ['@cortx-ai/workspace-tools/read'],
        allowedToolProfiles: ['@cortx-ai/workspace-tools/read-only'],
        pluginGrants: ['plugins.inspect'],
        approvalMode: 'deny',
      }),
    });

    const items = await projection.list({ type: 'project', projectId: 'project-1' }, actor);
    expect(new Set(items.map((item) => item.kind))).toEqual(new Set([
      'model', 'agent-plugin', 'skill', 'command', 'agent', 'hook', 'mcp', 'agent-preset', 'permission', 'server-profile',
    ]));
    expect(items.find((item) => item.kind === 'model')).toMatchObject({
      id: 'model-a', source: 'server', effectiveConfiguration: { contextWindowTokens: 128_000 },
    });
    expect(items.find((item) => item.kind === 'agent-preset')).toMatchObject({
      id: 'template-reviewer', scope: { type: 'project', projectId: 'project-1' }, revision: 3,
      effectiveConfiguration: { overrides: { model: 'model-a', tokenBudget: 4_000 } },
    });
    const presetOverrides = items.find((item) => item.kind === 'agent-preset')?.effectiveConfiguration.overrides;
    expect(presetOverrides).not.toHaveProperty('clientSecret');
    expect(presetOverrides).not.toHaveProperty('accessToken');
    expect(items.find((item) => item.kind === 'permission')).toMatchObject({
      id: 'principal-a', authority: { effective: ['permission.manage', 'workspace.read'] },
    });
    expect(items.find((item) => item.kind === 'server-profile')).toMatchObject({
      id: 'profile-1', effectiveConfiguration: { canonicalOrigin: 'https://cortx.example.test', diagnosticsEndpoint: '/admin/diagnostics' },
    });
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain('private prompt content');
    for (const value of ['private agent content', 'private command content', 'private hook command', 'private mcp command', 'private mcp token']) expect(serialized).not.toContain(value);
    expect(serialized).not.toContain('private-client-secret');
    expect(serialized).not.toContain('private-access-token');
  });

  test('historical presets stay visible but disabled and never expose secrets', async () => {
    const actor = createActor({ actorId: 'human', principalId: 'owner', kind: 'human', authenticated: true, capabilities: [] });
    const projection = createServerAdminCatalogProjection({
      profileId: 'profile', canonicalOrigin: 'https://example.test', listModels: () => [], listAgentPlugins: async () => [],
      listAgentPresets: async () => [{ templateId: 'historical', name: 'Old reviewer', description: '', revision: 1, scope: { kind: 'global' },
        unavailableAgentPreset: { reason: 'legacy-agent-spec', original: { presetId: 'old', agentSpecId: 'old.json', agentSpecRevision: 1, overrides: { accessToken: 'private-old-secret' } } },
      }],
      permissionFor: () => ({ principalId: 'owner', actorKind: 'human', executionProfile: actor.executionProfile, capabilities: [] }),
    });
    const items = await projection.list({ type: 'global' }, actor);
    expect(items.find(item => item.kind === 'agent-preset')).toMatchObject({ id: 'historical', enabled: false, health: { status: 'unhealthy' }, validation: { status: 'invalid', issues: [{ code: 'legacy-agent-spec' }] } });
    expect(JSON.stringify(items)).not.toContain('private-old-secret');
  });

  test('projects canonical catalog integrity without requiring portable lock export', async () => {
    const auditedDigest = `sha256:${'a'.repeat(64)}`;
    const thirdPartyDigest = `sha256:${'b'.repeat(64)}`;
    const actions: string[] = [];
    const service = {
      async execute(action: { type: string }) {
        actions.push(action.type);
        if (action.type === 'snapshot.get') return { ok: true, action: action.type, data: {
          managerEpoch: 'epoch-1', desiredRevision: 4, watermark: 4,
          plugins: {
            'builtin.example': { id: 'builtin.example', state: 'active', version: '1.0.0', desiredRevision: 4, generation: 1 },
            'third-party.example': { id: 'third-party.example', state: 'active', version: '2.0.0', desiredRevision: 4, generation: 1 },
          },
        } };
        if (action.type === 'catalog.list') return { ok: true, action: action.type, data: [
          {
            id: 'builtin.example', name: 'Built in', version: '1.0.0', state: 'active', enabled: true,
            candidateFingerprint: 'builtin-fingerprint', integrity: auditedDigest, portable: false,
          },
          {
            id: 'third-party.example', name: 'Third party', version: '2.0.0', state: 'active', enabled: true,
            candidateFingerprint: 'third-party-fingerprint', integrity: thirdPartyDigest, portable: true,
          },
        ] };
        throw new Error(`Unexpected plugin administration action: ${action.type}`);
      },
    } as unknown as PluginAdminService;
    const adapter = new CanonicalPluginAdminAdapter(service, 'profile-1', {
      'builtin.example': [auditedDigest],
      'third-party.example': [auditedDigest],
    });

    expect(await adapter.list()).toEqual([
      expect.objectContaining({
        id: 'builtin.example',
        integrity: { digest: auditedDigest, pinned: true, auditedBuiltIn: true, execution: 'in-process' },
      }),
      expect.objectContaining({
        id: 'third-party.example',
        integrity: { digest: thirdPartyDigest, pinned: true, auditedBuiltIn: false, execution: 'restricted-worker' },
      }),
    ]);
    expect(actions).toEqual(['snapshot.get', 'catalog.list']);
  });

  test('keeps worker modules project-local and never expands an empty reviewed capability set', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cortx-u12-worker-project-'));
    const outsideRoot = mkdtempSync(join(tmpdir(), 'cortx-u12-worker-outside-'));
    try {
      const localModule = join(projectRoot, 'worker.mjs');
      const outsideModule = join(outsideRoot, 'worker.mjs');
      writeFileSync(localModule, 'export default {};\n');
      writeFileSync(outsideModule, 'export default {};\n');
      expect(await resolveTrustedProjectModule('worker.mjs', projectRoot)).toBe(realpathSync.native(localModule));
      const linkedDirectory = join(projectRoot, 'linked-worker');
      symlinkSync(outsideRoot, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(resolveTrustedProjectModule('linked-worker/worker.mjs', projectRoot)).rejects.toThrow('trusted project root');

      const digest = `sha256:${'c'.repeat(64)}`;
      const desired = createDesiredPluginState({
        packageName: 'reviewed.example',
        manifest: {
          manifestVersion: 1,
          id: 'reviewed.example',
          name: 'Reviewed example',
          version: '1.0.0',
          runtime: { main: 'index.js' },
          permissions: ['workspace.read'],
        },
        artifactKey: '/plugins/reviewed.example',
        artifactIdentity: digest,
        integrity: digest,
        enabled: true,
      });
      expect(reviewedRestrictedPluginGrants({
        'reviewed.example': { digests: [digest], capabilities: [], workspaceRoots: [], networkDestinations: [] },
      }, desired, digest)).toEqual({ capabilities: [], workspaceRoots: [], networkDestinations: [] });
      expect(reviewedRestrictedPluginGrants({
        'reviewed.example': { digests: [digest], capabilities: ['network.fetch'], workspaceRoots: [], networkDestinations: [] },
      }, desired, digest)).toBeUndefined();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  test('migrates plaintext legacy Provider credentials and restores only from the encrypted owner-bound store', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cortx-u12-provider-bootstrap-'));
    const repository = new MemoryAdminRepository();
    const secrets = new EncryptedSecretStore({ root, namespace: 'profile-1', custodian: new EphemeralKeyCustodian() });
    const validated: unknown[] = [];
    const service = new AdminDomainService({
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
      repository,
      secrets,
      providerAdapter: adminProviderFixture(async (provider) => {
        validated.push(structuredClone(provider));
        return { status: 'healthy', checkedAt: 1, models: [{ id: 'legacy-model' }] };
      }),
      now: () => 1,
      createId: () => 'provider-bootstrap-operation',
    });
    let persisted: ProviderConfig[] | undefined;
    try {
      const first = await bootstrapAdminProviders({
        service,
        legacyProviders: [{
          id: 'legacy-provider',
          name: 'Legacy Provider',
          use: '@synax-ai/provider-openai-responses/openai-responses',
          options: { apiKey: 'legacy-private-key', baseURL: 'https://api.example.test/v1', streaming: false },
        }],
        async activateProvider() {},
        async persistSanitizedProviders(providers) { persisted = structuredClone(providers); },
      });
      expect(first).toMatchObject({ migratedProviderIds: ['legacy-provider'], restoredProviderIds: [] });
      expect(JSON.stringify(persisted)).not.toContain('legacy-private-key');
      expect(validated).toEqual([expect.objectContaining({
        id: 'legacy-provider', options: { apiKey: 'legacy-private-key', baseURL: 'https://api.example.test/v1', streaming: false },
      })]);

      const restored: unknown[] = [];
      const restarted = new AdminDomainService({
        profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
        repository,
        secrets,
      });
      const second = await bootstrapAdminProviders({
        service: restarted,
        legacyProviders: persisted!,
        async activateProvider(provider) { restored.push(structuredClone(provider)); },
      });
      expect(second).toMatchObject({ migratedProviderIds: [], restoredProviderIds: ['legacy-provider'] });
      expect(restored).toEqual([expect.objectContaining({
        id: 'legacy-provider', options: { apiKey: 'legacy-private-key', baseURL: 'https://api.example.test/v1', streaming: false },
      })]);
      expect(JSON.stringify(await restarted.inventory({ scope: { type: 'global' } }, createActor({
        actorId: 'reader', kind: 'human', principalId: 'reader', authenticated: true, capabilities: [],
      })))).not.toContain('legacy-private-key');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('migrates environment-backed Provider SecretRefs before restart restoration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cortx-u12-provider-secret-ref-'));
    const environmentName = 'CORTX_U12_PROVIDER_SECRET_REF';
    const previous = process.env[environmentName];
    process.env[environmentName] = 'environment-private-key';
    const repository = new MemoryAdminRepository();
    const secrets = new EncryptedSecretStore({ root, namespace: 'profile-1', custodian: new EphemeralKeyCustodian() });
    const validated: unknown[] = [];
    const service = new AdminDomainService({
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
      repository,
      secrets,
      providerAdapter: adminProviderFixture(async (provider) => {
        validated.push(structuredClone(provider));
        return { status: 'healthy', checkedAt: 1, models: [{ id: 'secret-ref-model' }] };
      }),
      now: () => 1,
      createId: () => 'provider-secret-ref-operation',
    });
    let persisted: ProviderConfig[] | undefined;
    try {
      const first = await bootstrapAdminProviders({
        service,
        legacyProviders: [{
          id: 'secret-ref-provider',
          name: 'SecretRef Provider',
          use: '@synax-ai/provider-anthropic/anthropic',
          options: {
            apiKey: { backend: 'env', name: environmentName, revision: 'v1' },
            baseURL: 'https://api.example.test/v1',
          },
        }],
        async activateProvider() {},
        async persistSanitizedProviders(providers) { persisted = structuredClone(providers); },
      });

      expect(first).toMatchObject({ migratedProviderIds: ['secret-ref-provider'], restoredProviderIds: [] });
      expect(validated).toEqual([expect.objectContaining({
        id: 'secret-ref-provider',
        options: { apiKey: 'environment-private-key', baseURL: 'https://api.example.test/v1' },
      })]);
      expect(JSON.stringify(persisted)).not.toContain('environment-private-key');
      expect(JSON.stringify(persisted)).not.toContain(environmentName);

      const restored: unknown[] = [];
      const restarted = new AdminDomainService({
        profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
        repository,
        secrets,
      });
      const second = await bootstrapAdminProviders({
        service: restarted,
        legacyProviders: persisted!,
        async activateProvider(provider) { restored.push(structuredClone(provider)); },
      });

      expect(second).toMatchObject({ migratedProviderIds: [], restoredProviderIds: ['secret-ref-provider'] });
      expect(restored).toEqual([expect.objectContaining({
        id: 'secret-ref-provider',
        options: { apiKey: 'environment-private-key', baseURL: 'https://api.example.test/v1' },
      })]);
    } finally {
      if (previous === undefined) delete process.env[environmentName];
      else process.env[environmentName] = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects unavailable or unsupported Provider SecretRefs with actionable typed errors', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cortx-u12-provider-secret-ref-errors-'));
    const environmentName = 'CORTX_U12_PROVIDER_SECRET_REF_MISSING';
    const previous = process.env[environmentName];
    delete process.env[environmentName];
    const service = new AdminDomainService({
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.example.test' },
      repository: new MemoryAdminRepository(),
      secrets: new EncryptedSecretStore({ root, namespace: 'profile-1', custodian: new EphemeralKeyCustodian() }),
    });
    const provider = (backend: string, name: string): ProviderConfig => ({
      id: 'secret-ref-provider',
      name: 'SecretRef Provider',
      use: '@synax-ai/provider-anthropic/anthropic',
      options: {
        apiKey: { backend, name, revision: 'v1' },
        baseURL: 'https://api.example.test/v1',
      },
    });

    try {
      await expect(bootstrapAdminProviders({
        service,
        legacyProviders: [provider('env', environmentName)],
        async activateProvider() {},
        async persistSanitizedProviders() {},
      })).rejects.toMatchObject({
        code: 'validation_failed',
        message: 'Legacy Provider secret-ref-provider environment credential is unavailable',
      });

      await expect(bootstrapAdminProviders({
        service,
        legacyProviders: [provider('keychain', 'provider-key')],
        async activateProvider() {},
        async persistSanitizedProviders() {},
      })).rejects.toMatchObject({
        code: 'validation_failed',
        message: expect.stringContaining('unsupported SecretRef backend'),
      });
    } finally {
      if (previous === undefined) delete process.env[environmentName];
      else process.env[environmentName] = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
import { adminProviderFixture } from '../../../tests/fixtures/admin-provider';
