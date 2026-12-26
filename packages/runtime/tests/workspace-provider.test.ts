import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  WorkspaceCapabilityProvider,
  WorkspaceProviderAdvertisement,
  WorkspaceProviderBoundary,
} from '@cortx-ai/sdk';
import {
  AGENT_TOOL,
  RUNTIME_TOOL_PROFILE,
  WORKSPACE_BASE_CAPABILITY_IDS,
  WORKSPACE_PROVIDER_CONTRIBUTION,
  WorkspaceCapabilityError,
  defineContributionBinding,
} from '@cortx-ai/sdk';
import {
  MemoryPluginSecretsBackend,
  createMemoryPluginRuntimeDomain,
  definePlugin,
} from '@nerax-ai/plugin';
import type { LanguageClient } from '@synax-ai/core';
import {
  CortxRuntime,
  CortxHostScope,
  ProjectDomain,
  WorkspaceCapabilityRuntime,
  createWorkspaceBoundary,
  inspectProjectWorkspaceProvider,
} from '../src';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('WorkspaceCapabilityRuntime', () => {
  test('browse and read receive the same canonical boundary and reject product storage before dispatch', async () => {
    const root = tempRoot('boundary');
    const outside = tempRoot('outside');
    mkdirSync(join(root, '.cortx'));
    writeFileSync(join(root, 'visible.txt'), 'visible');
    writeFileSync(join(root, '.cortx', 'state.json'), 'secret');
    symlinkSync(outside, join(root, 'escape'));
    const seen: string[] = [];
    const provider = fakeProvider({
      async listDirectory(request) {
        seen.push(request.boundary.realRoot);
        return { entries: [], provenance: untrusted('workspace-file') };
      },
      async readText(request) {
        seen.push(request.boundary.realRoot);
        return { content: 'visible', provenance: untrusted('workspace-file') };
      },
    });
    const runtime = new WorkspaceCapabilityRuntime({ openProvider: async () => provider });
    const scope = new CortxHostScope('workspace:test', 'session');
    const boundary = await createWorkspaceBoundary({ root, deniedPaths: [join(root, '.cortx')] });

    await runtime.open(boundary, scope);
    await runtime.listDirectory({ path: '.' }, commandContext(boundary));
    await runtime.readText({ path: 'visible.txt' }, commandContext(boundary));
    expect(seen).toEqual([boundary.realRoot, boundary.realRoot]);
    await expect(runtime.readText({ path: '.cortx/state.json' }, commandContext(boundary))).rejects.toMatchObject({
      kind: 'permission_denied',
    });
    await expect(runtime.readText({ path: 'escape/secret.txt' }, commandContext(boundary))).rejects.toMatchObject({
      kind: 'invalid_workspace',
    });
    await scope.close();
  });

  test('HostScope close aborts provider work and disposes provider resources once', async () => {
    const root = tempRoot('lifecycle');
    let closeCalls = 0;
    let observedAbort = false;
    const provider = fakeProvider({
      async close() { closeCalls++; },
      async runTerminal(request) {
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) { observedAbort = true; return resolve(); }
          request.signal?.addEventListener('abort', () => { observedAbort = true; resolve(); }, { once: true });
        });
        return { success: false, error: 'aborted', provenance: untrusted('terminal') };
      },
    });
    const runtime = new WorkspaceCapabilityRuntime({ openProvider: async () => provider });
    const scope = new CortxHostScope('workspace:lifecycle', 'session');
    const boundary = await createWorkspaceBoundary({ root });
    await runtime.open(boundary, scope);
    const pending = runtime.runTerminal({ command: 'sleep 30' }, commandContext(boundary));

    await scope.close(new Error('server shutdown'));
    await pending;

    expect(observedAbort).toBe(true);
    expect(closeCalls).toBe(1);
  });

  test('a provider runtime is HostScope-scoped and cannot leak a provider across Sessions', async () => {
    const root = tempRoot('scope-isolation');
    let opens = 0;
    const runtime = new WorkspaceCapabilityRuntime({ openProvider: async () => { opens++; return fakeProvider(); } });
    const boundary = await createWorkspaceBoundary({ root });
    const first = new CortxHostScope('session:first', 'session');
    const second = new CortxHostScope('session:second', 'session');

    await runtime.open(boundary, first);
    await expect(runtime.open(boundary, second)).rejects.toMatchObject({ kind: 'conflict' });
    expect(opens).toBe(1);
    await first.close();
    await runtime.open(boundary, second);
    expect(opens).toBe(2);
    await second.close();
  });

  test('a failed provider open releases ownership so a new Session can repair and retry', async () => {
    const root = tempRoot('failed-open-retry');
    let opens = 0;
    let failedProviderCloseCalls = 0;
    const runtime = new WorkspaceCapabilityRuntime({
      openProvider: async () => {
        opens++;
        if (opens === 1) {
          return fakeProvider({
            async handshake() {
              return {
                ...advertisement(),
                protocolVersion: 99,
              };
            },
            async close() { failedProviderCloseCalls++; },
          });
        }
        return fakeProvider();
      },
    });
    const boundary = await createWorkspaceBoundary({ root });
    const failedScope = new CortxHostScope('session:failed', 'session');
    const repairedScope = new CortxHostScope('session:repaired', 'session');

    await expect(runtime.open(boundary, failedScope)).rejects.toMatchObject({ kind: 'capability_unavailable' });
    expect(failedProviderCloseCalls).toBe(1);
    await runtime.open(boundary, repairedScope);
    expect(opens).toBe(2);

    await failedScope.close();
    await repairedScope.close();
  });

  test('opens base workspace capabilities when restricted Git and terminal isolation is unavailable', async () => {
    const root = tempRoot('partial-platform');
    let requiredCapabilities: string[] | undefined;
    const provider = fakeProvider({
      async handshake(request) {
        requiredCapabilities = request.requiredCapabilities;
        return {
          ...advertisement(),
          capabilities: advertisement().capabilities.map((capability) =>
            capability.id === 'git' || capability.id === 'terminal'
              ? {
                  ...capability,
                  available: false,
                  isolation: 'unavailable' as const,
                  reason: 'Restricted command isolation is unavailable.',
                  repair: 'repair-platform' as const,
                }
              : capability),
          platform: {
            platform: 'linux',
            architecture: 'x64',
            isolation: 'unavailable',
            available: true,
          },
        };
      },
      async gitStatus() {
        throw new WorkspaceCapabilityError('git', 'Restricted command isolation is unavailable.');
      },
    });
    const runtime = new WorkspaceCapabilityRuntime({ openProvider: async () => provider });
    const scope = new CortxHostScope('workspace:partial-platform', 'session');
    const boundary = await createWorkspaceBoundary({ root });

    expect(await runtime.open(boundary, scope)).toMatchObject({
      state: 'healthy',
      ready: true,
      unavailableCapabilities: [],
    });
    expect(requiredCapabilities).toEqual([...WORKSPACE_BASE_CAPABILITY_IDS]);
    await expect(runtime.gitStatus(commandContext(boundary))).rejects.toMatchObject({
      kind: 'capability_unavailable',
      status: 503,
      details: {
        capability: 'git',
        repair: { action: 'repair-platform' },
      },
    });
    await scope.close();
  });

  test('a separately installed SDK preserves typed capability failures but not arbitrary provider errors', async () => {
    const boundary = await createWorkspaceBoundary({ root: tempRoot('separate-sdk') });
    const scope = new CortxHostScope('workspace:separate-sdk', 'session');
    const repair = { action: 'repair-platform', message: 'Isolation unavailable' };
    const foreign = Object.assign(new Error(repair.message), {
      name: 'WorkspaceCapabilityError', code: 'capability_unavailable', capability: 'git', repair,
    });
    const runtime = new WorkspaceCapabilityRuntime({ openProvider: () => fakeProvider({ async gitStatus() { throw foreign; } }) });
    try {
      await runtime.open(boundary, scope);
      await expect(runtime.gitStatus(commandContext(boundary))).rejects.toMatchObject({
        kind: 'capability_unavailable', status: 503, details: { capability: 'git', repair },
      });
      foreign.capability = 'terminal';
      await expect(runtime.gitStatus(commandContext(boundary))).rejects.toBe(foreign);
      foreign.capability = 'git';
      repair.action = 'unknown';
      await expect(runtime.gitStatus(commandContext(boundary))).rejects.toBe(foreign);
    } finally { await scope.close(); }
  });

  test('CortxRuntime opens the real provider contribution at Session startup and shares its boundary with Agent tools', async () => {
    const root = tempRoot('runtime-composition');
    let providerBoundary: WorkspaceProviderBoundary | undefined;
    let toolBoundary: WorkspaceProviderBoundary | undefined;
    let providerCloseCalls = 0;
    let providerReadCalls = 0;
    const projectDomain = new ProjectDomain({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId: `workspace-provider:${crypto.randomUUID()}`,
        root: tempRoot('runtime-domain'),
        secretsBackend: new MemoryPluginSecretsBackend('workspace-provider-test'),
      }),
    });
    await projectDomain.register(definePlugin({
      manifest: {
        manifestVersion: 1,
        id: '@cortx-ai/workspace-tools',
        name: 'Workspace provider composition fixture',
        version: '0.2.0',
        runtime: { main: 'inline' },
        contributes: {
          [WORKSPACE_PROVIDER_CONTRIBUTION]: [
            ({ id: 'provider', executable: true }),
          ],
          [AGENT_TOOL]: [({ id: 'read', executable: true })],
          [RUNTIME_TOOL_PROFILE]: [
            ({
              id: 'none',
              executable: false,
              defaultOptions: { tools: [] },
            }),
          ],
        },
      },
      setup(ctx) {
        ctx.bind(defineContributionBinding(WORKSPACE_PROVIDER_CONTRIBUTION, 'provider', (_options, host) => {
          providerBoundary = host.workspace;
          return fakeProvider({
            async readText() {
              providerReadCalls++;
              return { content: 'shared provider read', provenance: untrusted('workspace-file') };
            },
            async close() { providerCloseCalls++; },
          });
        }));
        ctx.bind(defineContributionBinding(AGENT_TOOL, 'read', (_options, host) => {
          toolBoundary = host.workspace;
          return {
            name: 'read',
            description: 'composition fixture',
            inputSchema: { type: 'object' },
            sideEffects: 'read' as const,
            async execute() { return { success: true, output: 'ok' }; },
          };
        }));
      },
    }));
    const runtime = new CortxRuntime({
      language: stoppingLanguage(),
      model: 'test',
      projectDomain,
      defaultWorkingDirectory: root,
      allowedWorkspaceRoots: [root],
    });

    try {
      const session = await runtime.createSession({
        workingDirectory: root,
        contributions: [{ use: '@cortx-ai/workspace-tools/read' }],
      });
      expect(providerBoundary?.realRoot).toBe(realpathSync(root));
      const workspace = runtime.getSessionWorkspaceCapabilities(session.id);
      expect(workspace.boundary).toBe(providerBoundary);
      expect((await workspace.capabilities.readText(
        { path: 'visible.txt' },
        commandContext(workspace.boundary),
      )).content).toBe('shared provider read');
      expect(providerReadCalls).toBe(1);
      await runtime.prompt(session.id, 'mount project tools');
      expect(toolBoundary).toBe(workspace.boundary);
    } finally {
      await runtime.close();
      await projectDomain.close();
    }
    expect(providerCloseCalls).toBe(1);
  });

  test('ProjectDomain mixed-version rollout reports legacy repair and resolves the new executable provider', async () => {
    const root = tempRoot('mixed-version');
    const boundary = await createWorkspaceBoundary({ root });
    const legacy = projectDomainFixture('legacy');
    const current = projectDomainFixture('current');
    const legacyScope = new CortxHostScope('session:legacy', 'session');
    const currentScope = new CortxHostScope('session:current', 'session');
    let currentCloseCalls = 0;
    await legacy.register(definePlugin({
      manifest: {
        manifestVersion: 1,
        id: '@cortx-ai/workspace-tools',
        name: 'Legacy workspace tools',
        version: '0.1.0',
        runtime: { main: 'inline' },
        contributes: {
          [AGENT_TOOL]: [({ id: 'read', executable: true })],
        },
      },
      setup(ctx) {
        ctx.bind(defineContributionBinding(AGENT_TOOL, 'read', () => ({
          name: 'read', inputSchema: { type: 'object' }, async execute() { return { success: true, output: '' }; },
        })));
      },
    }));
    await current.register(definePlugin({
      manifest: {
        manifestVersion: 1,
        id: '@cortx-ai/workspace-tools',
        name: 'Current workspace tools',
        version: '0.2.0',
        runtime: { main: 'inline' },
        contributes: {
          [WORKSPACE_PROVIDER_CONTRIBUTION]: [
            ({ id: 'provider', executable: true }),
          ],
        },
      },
      setup(ctx) {
        ctx.bind(defineContributionBinding(WORKSPACE_PROVIDER_CONTRIBUTION, 'provider', () =>
          fakeProvider({ async close() { currentCloseCalls++; } })));
      },
    }));

    try {
      expect(await inspectProjectWorkspaceProvider(legacy, boundary, legacyScope)).toMatchObject({
        state: 'older-compatible',
        ready: false,
        compatible: true,
        repair: { action: 'update-provider' },
      });
      expect(await inspectProjectWorkspaceProvider(current, boundary, currentScope)).toMatchObject({
        state: 'healthy',
        ready: true,
        compatible: true,
      });
      expect(currentCloseCalls).toBe(1);
    } finally {
      await legacyScope.close();
      await currentScope.close();
      await legacy.close();
      await current.close();
    }
  });
});

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `cortx-workspace-provider-${label}-`));
  roots.push(root);
  return root;
}

function commandContext(boundary: WorkspaceProviderBoundary) {
  return {
    commandId: crypto.randomUUID(),
    actor: {
      schemaVersion: 1 as const,
      actorId: 'agent:test',
      principalId: 'principal:test',
      kind: 'agent' as const,
      authenticated: false,
      capabilities: ['workspace.read', 'process.spawn'],
      delegationChain: [],
      executionProfile: 'standard' as const,
    },
    boundary,
    provenance: { source: 'agent-tool' as const, trust: 'untrusted' as const },
  };
}

function untrusted(source: 'workspace-file' | 'terminal') {
  return { source, trust: 'untrusted' as const };
}

function fakeProvider(overrides: Partial<WorkspaceCapabilityProvider> = {}): WorkspaceCapabilityProvider {
  const defaultAdvertisement = advertisement();
  return {
    async handshake() { return defaultAdvertisement; },
    async listDirectory() { return { entries: [], provenance: untrusted('workspace-file') }; },
    async readText() { return { content: '', provenance: untrusted('workspace-file') }; },
    async writeText() { return { bytesWritten: 0, provenance: untrusted('workspace-file') }; },
    async replaceText() { return { replacements: 1, provenance: untrusted('workspace-file') }; },
    async search() { return { matches: [], provenance: untrusted('workspace-file') }; },
    async gitStatus() { return { branch: '', entries: [], provenance: { source: 'git', trust: 'untrusted' } }; },
    async runTerminal() { return { success: true, output: '', provenance: untrusted('terminal') }; },
    async describePreview() { return { url: 'http://127.0.0.1', provenance: { source: 'browser', trust: 'untrusted' } }; },
    async readArtifact() { return { content: '', mediaType: 'text/plain', provenance: { source: 'artifact', trust: 'untrusted' } }; },
    ...overrides,
  };
}

function advertisement(): WorkspaceProviderAdvertisement {
  return {
    providerId: '@cortx-ai/workspace-tools', providerVersion: '0.2.0', protocolVersion: 2, compatibleSince: 1,
    capabilities: ['files', 'git', 'terminal', 'browser-preview', 'artifact'].map((id) => ({ id: id as never, version: 1 })),
    platform: { platform: 'darwin', architecture: 'arm64', isolation: 'seatbelt', available: true },
    health: { state: 'healthy' },
  };
}

function stoppingLanguage(): LanguageClient {
  return {
    stream: async function* () {
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      };
    },
  } as unknown as LanguageClient;
}

function projectDomainFixture(label: string): ProjectDomain {
  return new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `workspace-provider-${label}:${crypto.randomUUID()}`,
      root: tempRoot(`domain-${label}`),
      secretsBackend: new MemoryPluginSecretsBackend(`workspace-provider-${label}`),
    }),
  });
}
