import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { ProjectDomain, EncryptedSecretStore, EphemeralKeyCustodian } from '@cortx-ai/runtime';
import {
  Server,
  WebStandardStreamableHTTPServerTransport,
  ListToolsRequestSchema,
} from '../../runtime/tests/helpers/mcp-server.js';
import type { LanguageClient } from '@synax-ai/core';
import type {
  PortableChildSessionCreationResult,
  PortableProject,
  PortableProjectSession,
  PortableSessionContextSnapshot,
} from '@cortx-ai/sdk';
import { createServerRuntime } from '../src/server.js';
import { CortxApiClient } from '../../client/src/session/api-client.js';
import { createLocalRuntimeSession } from '../../tui/src/runtime-session.js';

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error('Fixture did not settle');
}
test('real HTTP and local TUI management revoke active Plugin commands from the shared inventory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-plugin-product-http-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(
    join(source, 'plugin.json'),
    JSON.stringify({
      name: 'active',
      hooks: {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: process.execPath, args: ['${PLUGIN_ROOT}/hook.cjs'] }] },
          ],
        },
      },
    }),
  );
  await writeFile(
    join(source, 'hook.cjs'),
    `require('node:fs').writeFileSync('active-pid',String(process.pid));setInterval(()=>{},1000);`,
  );
  const project = new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: crypto.randomUUID(),
      root: join(root, 'extensions'),
      secretsBackend: new MemoryPluginSecretsBackend('activation-test'),
    }),
  });
  await project.start();
  cleanups.push(() => project.close());
  const handle = createServerRuntime({
    apiKey: 'admin-fixture',
    apiKeys: [{ id: 'owner', key: 'owner-fixture', allowedWorkspaceRoots: [root] }],
    language: {
      async *stream() {
        yield { type: 'finish', finishReason: 'stop' };
      },
    } as unknown as LanguageClient,
    model: 'mock',
    projectDomain: project,
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    toolMode: 'none',
    workspaceProviderRequired: false,
    capabilities: { skills: false, subAgents: false, approval: false },
    automationSchedulerIntervalMs: false,
  });
  cleanups.push(() => handle.close());
  const socket = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }),
  });
  cleanups.push(() => socket.stop(true));
  const client = new CortxApiClient('owner-fixture', `http://127.0.0.1:${socket.port}`);
  const installed = await client.installAgentPlugin({ path: source, id: 'remote' });
  await client.manageAgentPlugin(installed.id, { trust: { granted: true, fingerprint: installed.fingerprint! } });
  const remote = await client.createSession({ plugins: [installed.id], workingDirectory: root });
  await client.prompt(remote.id, 'wait for revocation', {
    commandId: crypto.randomUUID(),
    expectedRuntimeIncarnation: remote.runtimeIncarnation,
  });
  await until(async () => (await readFile(join(root, 'active-pid')).catch(() => null)) !== null);
  const remotePid = Number(await readFile(join(root, 'active-pid'), 'utf8'));
  expect(gone(remotePid)).toBe(false);
  await client.manageAgentPlugin(installed.id, { enabled: false });
  await until(() => gone(remotePid));
  await rm(join(root, 'active-pid'));
  const local = await createLocalRuntimeSession({ runtime: handle.runtime, create: { workingDirectory: root } });
  const localPlugin = await local.installAgentPlugin(source, 'local');
  await local.manageAgentPlugin(localPlugin.id, { trust: { granted: true, fingerprint: localPlugin.fingerprint! } });
  const localSession = await local.createSession({ plugins: [localPlugin.id] });
  await localSession.prompt('wait for local revoke');
  await until(async () => (await readFile(join(root, 'active-pid')).catch(() => null)) !== null);
  const localPid = Number(await readFile(join(root, 'active-pid'), 'utf8'));
  expect(gone(localPid)).toBe(false);
  await local.uninstallAgentPlugin(localPlugin.id);
  await until(() => gone(localPid));
});

for (const mode of ['ok', 'profile', 'origin', 'destination', 'redirect'] as const)
  test(`MCP credential ${mode}: real Server health and owner-only agent context follow actual connections`, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-mcp-credential-')));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const mcp = new Server({ name: 'credential-fixture', version: '1' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
    await mcp.connect(transport);
    const received: { path: string; credential: string | null }[] = [];
    const endpoint = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        received.push({ path: new URL(request.url).pathname, credential: request.headers.get('Authorization') });
        return mode === 'redirect'
          ? new Response(null, { status: 302, headers: { location: new URL('/escape', request.url).href } })
          : transport.handleRequest(request);
      },
    });
    cleanups.push(async () => {
      await mcp.close();
      await endpoint.stop(true);
    });
    const destination = `http://127.0.0.1:${endpoint.port}/mcp`;
    const profileId = 'fixture-profile',
      canonicalOrigin = 'http://127.0.0.1:40001';
    const store = new EncryptedSecretStore({
      root: join(root, 'secrets'),
      namespace: mode === 'profile' ? 'another-profile' : profileId,
      custodian: new EphemeralKeyCustodian(),
    });
    await store.put({
      secretId: 'mcp',
      capabilityKind: 'mcp',
      capabilityId: 'fixture',
      plaintext: 'PRIVATE_MCP_CREDENTIAL',
      owner: {
        profileId: mode === 'profile' ? 'another-profile' : profileId,
        canonicalOrigin: mode === 'origin' ? 'http://127.0.0.1:40002' : canonicalOrigin,
        destination: mode === 'destination' ? destination + '/other' : destination,
      },
    });
    const source = join(root, 'source');
    await mkdir(source);
    await writeFile(
      join(source, 'plugin.json'),
      JSON.stringify({ name: 'credential', mcpServers: { fixture: { type: 'http', url: destination } } }),
    );
    const project = new ProjectDomain({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId: crypto.randomUUID(),
        root: join(root, 'extensions'),
        secretsBackend: new MemoryPluginSecretsBackend('credential'),
      }),
    });
    await project.start();
    cleanups.push(() => project.close());
    const diagnostics: unknown[] = [];
    const handle = createServerRuntime({
      apiKey: 'fixture',
      apiKeys: [{ id: 'other-owner', key: 'other-owner-key', allowedWorkspaceRoots: [root] }],
      language: {
        async *stream() {
          yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'mock',
      projectDomain: project,
      defaultWorkingDirectory: root,
      allowedWorkspaceRoots: [root],
      productStorageRoot: join(root, 'products'),
      toolMode: 'none',
      workspaceProviderRequired: false,
      capabilities: { skills: false, subAgents: false, approval: false },
      automationSchedulerIntervalMs: false,
      serverProfileId: profileId,
      serverCanonicalOrigin: canonicalOrigin,
      adminSecrets: { store },
      pluginHost: {
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
        mcp: { destination: ({ url }) => url.href === destination },
      },
      pluginMcpCredential: () => ({ secretId: 'mcp', header: 'Authorization', prefix: 'Bearer ' }),
    });
    cleanups.push(() => handle.close());
    const socket = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }),
    });
    cleanups.push(() => socket.stop(true));
    const base = `http://127.0.0.1:${socket.port}`;
    const client = new CortxApiClient('fixture', base);
    const installed = await client.installAgentPlugin({ path: source });
    const post = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: crypto.randomUUID(), ...body }),
      });
      const text = await response.text();
      expect(text).not.toContain('PRIVATE_MCP_CREDENTIAL');
      expect({ status: response.status, body: JSON.parse(text) }).toMatchObject({ status: 201 });
      return JSON.parse(text) as T;
    };
    const context = async (id: string): Promise<PortableSessionContextSnapshot> => {
      const response = await fetch(`${base}/sessions/${id}/agent-context`, {
        headers: { authorization: 'Bearer fixture' },
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain('PRIVATE_MCP_CREDENTIAL');
      return (JSON.parse(text) as { context: PortableSessionContextSnapshot }).context;
    };
    // Use the real product/child HTTP path, not a mocked context loader or a
    // plain Runtime Session (which does not itself have Child Agent context).
    const { project: product } = await post<{ project: PortableProject }>('/projects', {
      title: 'MCP directory fixture',
      workspacePath: root,
    });
    const parent = await client.createSession({ plugins: [installed.id] });
    const { session: productParent } = await post<{ session: PortableProjectSession }>(
      `/projects/${product.projectId}/sessions`,
      {
        sessionId: parent.id,
        expectedProjectRevision: product.revision,
        title: 'Parent',
        overrides: { allowedModels: ['mock'], tools: [], skills: [] },
      },
    );
    const child = () =>
      post<{ result: PortableChildSessionCreationResult }>(`/sessions/${parent.id}/children`, {
        expectedRevision: productParent.revision,
        title: 'Child',
        prompt: 'Inspect only fixture state',
        delegation: {
          capabilities: [],
          models: ['mock'],
          tools: [],
          skills: [],
          egressDestinations: [],
          permissionProfile: 'standard',
        },
      });
    const untrusted = (await child()).result.runtimeSession;
    expect((await context(untrusted.id)).mcp).toEqual([]);
    expect(received).toEqual([]);
    const inventory = async () => {
      const response = await fetch(base + '/admin/inventory?scope=global', {
        headers: { authorization: 'Bearer fixture' },
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain('PRIVATE_MCP_CREDENTIAL');
      return JSON.parse(text).inventory.items as { kind: string; health: { status: string } }[];
    };
    expect((await inventory()).find((item) => item.kind === 'mcp')?.health.status).toBe('unknown');
    await client.manageAgentPlugin(installed.id, { trust: { granted: true, fingerprint: installed.fingerprint! } });
    const session = (await child()).result.runtimeSession;
    expect((await handle.runtime.getPluginConnections(session.id))[0].status).toBe(mode === 'ok' ? 'ready' : 'failed');
    expect((await inventory()).find((item) => item.kind === 'mcp')?.health.status).toBe(
      mode === 'ok' ? 'healthy' : 'unhealthy',
    );
    if (mode === 'ok') expect(received.some((item) => item.credential === 'Bearer PRIVATE_MCP_CREDENTIAL')).toBe(true);
    else if (mode !== 'redirect') expect(received).toEqual([]);
    expect(received.every((item) => item.path === '/mcp')).toBe(true);
    expect(JSON.stringify(await client.listAgentPlugins())).not.toContain('PRIVATE_MCP_CREDENTIAL');
    expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE_MCP_CREDENTIAL');
    expect((await context(session.id)).mcp).toEqual(
      mode === 'ok'
        ? [
            {
              id: `${installed.id}/credential:mcp:fixture`,
              reference: 'credential:mcp:fixture',
              source: 'mcp',
              trust: 'trusted',
            },
          ]
        : [],
    );
    // The same real session ID cannot be used to enumerate another owner's
    // connection inventory, even when that principal can access the workspace.
    const denied = await fetch(`${base}/sessions/${session.id}/agent-context`, {
      headers: { authorization: 'Bearer other-owner-key' },
    });
    expect(denied.status).toBe(403);
    const deniedText = await denied.text();
    expect(deniedText).not.toContain('PRIVATE_MCP_CREDENTIAL');
    expect(JSON.parse(deniedText)).not.toHaveProperty('context');
    await client.manageAgentPlugin(installed.id, { trust: { granted: false, fingerprint: installed.fingerprint! } });
    await until(async () =>
      (await handle.runtime.getPluginConnections(session.id)).every((item) => item.status !== 'ready'),
    );
    expect((await context(session.id)).mcp).toEqual([]);
    expect((await context(untrusted.id)).mcp).toEqual([]);
  });
