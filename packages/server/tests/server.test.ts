import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  MemoryPluginSecretsBackend,
  createMemoryPluginRuntimeDomain,
} from '@nerax-ai/plugin';
import { FileDurableRunStore, ProjectDomain } from '@cortx-ai/runtime';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { createProtocolRequestLimitMiddleware } from '../src/middleware/protocol';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server';
import type { ServerConfig } from '../src/types';

let root: string;
let projectDomain: ProjectDomain;
let handle: ServerRuntimeHandle;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cortx-server-routes-'));
  projectDomain = new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `server-routes:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('server-routes-test'),
    }),
  });
  await projectDomain.start();
  handle = createServerRuntime(config(projectDomain, root));
});

afterEach(async () => {
  await handle.close();
  await projectDomain.close();
  rmSync(root, { recursive: true, force: true });
});

describe('server routes', () => {
  test('negotiates the shared protocol before exposing profile-scoped state', async () => {
    const compatible = await request('/protocol/handshake', {
      headers: {
        ...rootHeaders(),
        'x-cortx-protocol-version': '1',
        'x-cortx-client-version': '0.2.0',
      },
    });
    expect(compatible.status).toBe(200);
    expect(await compatible.json()).toMatchObject({
      schemaVersion: 1,
      protocolVersion: 1,
      compatible: true,
      server: { profileId: `server:${projectDomain.runtimeDomainId}`, version: '0.2.0' },
      runtime: { incarnation: handle.runtime.runtimeIncarnation },
      streams: {
        session: expect.objectContaining({ maxConnectionsGlobal: expect.any(Number) }),
        projection: expect.objectContaining({ maxConnectionsGlobal: expect.any(Number) }),
      },
    });

    const incompatible = await request('/protocol/handshake', {
      headers: {
        ...rootHeaders(),
        'x-cortx-protocol-version': '99',
        'x-cortx-client-version': '9.0.0',
      },
    });
    expect(incompatible.status).toBe(426);
    expect(await incompatible.json()).toMatchObject({
      error: {
        kind: 'error',
        protocolVersion: 1,
        code: 'incompatible_protocol',
        retryable: false,
        details: { requestedProtocolVersion: 99, supportedProtocolVersions: [1] },
      },
    });
  });

  test('rejects oversized JSON before a domain route allocates work', async () => {
    const response = await request('/sessions', {
      method: 'POST',
      headers: {
        ...jsonHeaders(),
        'content-length': String(1_048_577),
      },
      body: JSON.stringify({ metadata: { ignored: true } }),
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: {
        kind: 'error',
        protocolVersion: 1,
        code: 'request_too_large',
        retryable: false,
      },
    });
    expect(handle.runtime.listSessions()).toHaveLength(0);
  });

  test('measures actual request bytes when Content-Length understates the body', async () => {
    const app = new Hono();
    let invoked = false;
    app.use('*', createProtocolRequestLimitMiddleware(32));
    app.post('/limited', (c) => {
      invoked = true;
      return c.json({ accepted: true });
    });

    const response = await app.request('/limited', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '2' },
      body: JSON.stringify({ padding: 'x'.repeat(64) }),
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: 'request_too_large', retryable: false } });
    expect(invoked).toBe(false);
  });

  test('serves health locally and requires header authentication elsewhere', async () => {
    const health = await request('/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', sessions: 0, runningSessions: 0 });

    expect((await request('/sessions')).status).toBe(401);
    expect((await request('/sessions?token=root-key', { headers: rootHeaders() })).status).toBe(400);
    expect((await request('/auth/token', { method: 'POST', headers: rootHeaders() })).status).toBe(404);
  });

  test('creates, updates, lists, gets, and deletes a creator-owned session', async () => {
    const created = await request('/sessions', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ metadata: { source: 'route-test' } }),
    });
    expect(created.status).toBe(201);
    const session = (await created.json()) as { sessionId: string; session: { creatorPrincipalId: string } };
    expect(session.session.creatorPrincipalId).toBe('default');

    const updated = await request(`/sessions/${session.sessionId}`, {
      method: 'PATCH',
      headers: jsonHeaders(),
      body: JSON.stringify({ model: 'reasoning-model', reasoningEffort: 'high', approvalMode: 'deny' }),
    });
    expect(await updated.json()).toMatchObject({
      session: { id: session.sessionId, model: 'reasoning-model', reasoningEffort: 'high', approvalMode: 'deny' },
    });

    expect(await (await request('/sessions', { headers: rootHeaders() })).json()).toMatchObject({
      sessions: [expect.objectContaining({ id: session.sessionId })],
    });
    expect((await request(`/sessions/${session.sessionId}`, { headers: rootHeaders() })).status).toBe(200);
    expect((await request(`/sessions/${session.sessionId}`, { method: 'DELETE', headers: rootHeaders() })).status).toBe(200);
    expect((await request(`/sessions/${session.sessionId}`, { headers: rootHeaders() })).status).toBe(404);
  });

  test('returns an actionable 503 when the required first-party workspace provider is missing', async () => {
    await handle.close();
    handle = createServerRuntime({
      ...config(projectDomain, root),
      workspaceProviderRequired: true,
    });

    const response = await request('/sessions', { method: 'POST', headers: rootHeaders() });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'capability_unavailable',
        details: {
          handshake: {
            state: 'missing',
            ready: false,
            repair: { action: 'install-provider' },
          },
        },
      },
    });
  });

  test('runs a prompt and exposes bounded envelope history', async () => {
    const created = await request('/sessions', { method: 'POST', headers: rootHeaders() });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const prompt = await request(`/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ message: 'Hello agent' }),
    });
    expect(prompt.status).toBe(200);
    await waitFor(() => handle.runtime.getEventEnvelopeHistory(sessionId).some((event) => event.event.type === 'done'));

    const history = await request(`/sessions/${sessionId}/events/history?format=envelope&limit=2`, {
      headers: rootHeaders(),
    });
    const body = (await history.json()) as { events: Array<{ sessionId: string }>; page: { lastSequence?: number } };
    expect(body.events.length).toBeLessThanOrEqual(2);
    expect(body.events.at(-1)?.sessionId).toBe(sessionId);
    expect(body.page.lastSequence).toBeNumber();
  });

  test('forwards command identity and Runtime incarnation to the idempotent mutation boundary', async () => {
    const created = await request('/sessions', { method: 'POST', headers: rootHeaders() });
    const { sessionId, session } = (await created.json()) as {
      sessionId: string;
      session: { runtimeIncarnation: string };
    };
    const command = {
      message: 'Exactly once',
      commandId: 'command-once',
      expectedRuntimeIncarnation: session.runtimeIncarnation,
    };

    expect((await request(`/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(command),
    })).status).toBe(200);
    expect((await request(`/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(command),
    })).status).toBe(200);
    expect(handle.runtime.getEventEnvelopeHistory(sessionId).filter((event) => event.event.type === 'user_message')).toHaveLength(1);

    const conflict = await request(`/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ ...command, message: 'Different payload' }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: expect.objectContaining({ code: 'conflict' }) });

    const staleRuntime = await request(`/sessions/${sessionId}/abort`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ commandId: 'stale-abort', expectedRuntimeIncarnation: 'stale-runtime' }),
    });
    expect(staleRuntime.status).toBe(409);
    expect(await staleRuntime.json()).toEqual({ error: expect.objectContaining({ code: 'conflict' }) });
  });

  test('streams session events with header authentication', async () => {
    const created = await request('/sessions', { method: 'POST', headers: rootHeaders() });
    const { sessionId } = (await created.json()) as { sessionId: string };
    await request(`/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ message: 'Stream this' }),
    });
    await waitFor(() => handle.runtime.getEventEnvelopeHistory(sessionId).some((event) => event.event.type === 'done'));

    const controller = new AbortController();
    const response = await request(`/sessions/${sessionId}/events?format=envelope`, {
      headers: rootHeaders(),
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const first = await reader.read();
    controller.abort();
    await reader.cancel().catch(() => undefined);
    expect(new TextDecoder().decode(first.value)).toContain('data:');
  });

  test('limits concurrent event streams per session and releases capacity after disconnect', async () => {
    await handle.close();
    handle = createServerRuntime({
      ...config(projectDomain, root),
      sessionFeeds: {
        maxConnectionsGlobal: 4,
        maxConnectionsPerPrincipal: 4,
        maxConnectionsPerSession: 1,
      },
    });
    const created = await request('/sessions', { method: 'POST', headers: rootHeaders() });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const firstController = new AbortController();
    const first = await request(`/sessions/${sessionId}/events?format=envelope&protocol=frames&replay=false`, {
      headers: rootHeaders(),
      signal: firstController.signal,
    });
    expect(first.status).toBe(200);

    const rejected = await request(`/sessions/${sessionId}/events?format=envelope&protocol=frames&replay=false`, {
      headers: rootHeaders(),
    });
    expect(rejected.status).toBe(429);
    expect(await rejected.json()).toEqual({ error: expect.objectContaining({ code: 'capacity_exceeded' }) });

    firstController.abort();
    await first.body?.cancel().catch(() => undefined);
    await Bun.sleep(0);

    const replacementController = new AbortController();
    const replacement = await request(`/sessions/${sessionId}/events?format=envelope&protocol=frames&replay=false`, {
      headers: rootHeaders(),
      signal: replacementController.signal,
    });
    expect(replacement.status).toBe(200);
    replacementController.abort();
    await replacement.body?.cancel().catch(() => undefined);
  });

  test('offers explicit framed replay completion for gap-aware clients', async () => {
    const created = await request('/sessions', { method: 'POST', headers: rootHeaders() });
    const { sessionId } = (await created.json()) as { sessionId: string };
    await request(`/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ message: 'Frame this', commandId: 'framed-prompt' }),
    });
    await waitFor(() => handle.runtime.getEventEnvelopeHistory(sessionId).some((event) => event.event.type === 'done'));

    const controller = new AbortController();
    const response = await request(`/sessions/${sessionId}/events?format=envelope&protocol=frames`, {
      headers: rootHeaders(),
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    let text = '';
    while (!text.includes('replay-complete')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);
    expect(text).toContain('"type":"durable-event"');
    expect(text).toContain('"type":"replay-complete"');
  });

  test('model catalog preserves source precedence, normalization and reasoning defaults', async () => {
    await handle.close();
    handle = createServerRuntime({ ...config(projectDomain, root), model: 'fallback', contextWindowTokens: 4096,
      modelCatalog: [
        { id: ' first ', name: ' Catalog ', metadata: { limits: { context: 1234.9 }, reasoning: { levels: ['low', { id: 'high', title: 'Careful' }, 'low', null] } } },
        { id: 'second', model: { limits: { context: 2345 }, capabilities: { reasoning: true } } },
        { id: 'plain', limits: { context: -1 } }, null, { id: '' },
      ],
      models: [{ id: 'first', name: 'Ignored duplicate', limits: { context: 9999 } }, { id: 'third', reasoningEfforts: ['custom'] }],
    });
    expect(await (await request('/models', { headers: rootHeaders() })).json()).toEqual({ models: [
      { id: 'first', name: 'Catalog', contextWindowTokens: 1234, reasoningEfforts: [{ value: 'low', label: 'Light' }, { value: 'high', label: 'Careful' }] },
      { id: 'second', name: 'second', contextWindowTokens: 2345, reasoningEfforts: [
        { value: 'low', label: 'Light' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'xhigh', label: 'Extra High' },
      ] },
      { id: 'plain', name: 'plain' },
      { id: 'third', name: 'third', reasoningEfforts: [{ value: 'custom', label: 'custom' }] },
      { id: 'fallback', name: 'fallback', contextWindowTokens: 4096 },
    ] });
  });

  test('validates JSON, models, workspaces, and profile aliases', async () => {
    expect((await request('/sessions', { method: 'POST', headers: jsonHeaders(), body: '{' })).status).toBe(400);
    const models = await request('/models', { headers: rootHeaders() });
    expect(await models.json()).toMatchObject({
      models: [
        expect.objectContaining({ id: 'test-model', contextWindowTokens: 1000 }),
        expect.objectContaining({ id: 'reasoning-model' }),
      ],
    });
    const directory = await request(`/workspaces/directories?path=${encodeURIComponent(root)}`, { headers: rootHeaders() });
    expect(await directory.json()).toMatchObject({ current: root });

    const created = await request('/sessions', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ toolMode: 'none', workingDirectory: root }),
    });
    expect(await created.json()).toMatchObject({
      session: { toolMode: '@cortx-ai/workspace-tools/none', workingDirectory: root },
    });
  });

  test('serves the real authoritative model, asset, preset, permission, and profile catalogs through admin inventory', async () => {
    const pack = join(root, 'review-pack');
    const agentDir = join(pack, 'agents');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(pack, 'skills', 'review'), { recursive: true });
    writeFileSync(join(agentDir, 'reviewer.md'), '---\nname: reviewer\n---\nReview the current change.', 'utf8');
    writeFileSync(join(pack, 'plugin.json'), JSON.stringify({
      name: 'review-pack',
      version: '1.0.0',
    }), 'utf8');
    writeFileSync(join(pack, 'skills', 'review', 'SKILL.md'), [
      '---',
      'name: review',
      'description: Review code safely',
      '---',
      'Inspect the requested files.',
    ].join('\n'), 'utf8');

    const installed = await request('/agent-plugins/install', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ id: 'review-pack', path: pack }),
    });
    expect(installed.status).toBe(201);
    const template = await request('/templates', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        commandId: 'admin-preset-template',
        scope: { kind: 'global' },
        kind: 'agent-preset-reference',
        name: 'Reviewer default',
        body: {
          agentPreset: {
            presetId: 'default',
            agent: { plugin: 'review-pack', id: 'review-pack:agent:reviewer' },
            overrides: { model: 'test-model' },
          },
        },
      }),
    });
    expect(template.status).toBe(201);

    const initialAdmin = await request('/admin/inventory?scope=global', { headers: rootHeaders() });
    const initialRevision = ((await initialAdmin.json()) as { inventory: { revision: number } }).inventory.revision;
    const mcp = await request('/admin/commands', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        commandId: 'admin-mcp-create',
        expectedRevision: initialRevision,
        action: 'capability.upsert',
        input: {
          kind: 'mcp', id: 'workspace-mcp', name: 'Workspace MCP', source: 'user', enabled: true,
          configuration: {
            destination: 'https://mcp.example.test/v1', projectScopes: [], dataClasses: ['workspace.metadata'],
            redaction: ['credential'], retention: 'none', unattendedEligible: false,
          },
        },
      }),
    });
    expect(mcp.status).toBe(200);
    const mcpRevision = ((await mcp.json()) as { result: { inventory: { revision: number } } }).result.inventory.revision;
    const connectorResponse = await request('/admin/commands', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        commandId: 'admin-connector-create',
        expectedRevision: mcpRevision,
        action: 'capability.upsert',
        input: {
          kind: 'connector', id: 'issues', name: 'Issues', source: 'user', enabled: true,
          configuration: {
            destination: 'https://issues.example.test/api', projectScopes: [], dataClasses: ['issue.title'],
            redaction: ['credential'], retention: 'none', unattendedEligible: false,
          },
        },
      }),
    });
    expect(connectorResponse.status).toBe(200);

    const response = await request('/admin/inventory?scope=global', { headers: rootHeaders() });
    expect(response.status).toBe(200);
    const body = await response.json() as { inventory: { items: Array<{ kind: string; id: string; effectiveConfiguration: Record<string, unknown> }> } };
    const inventoryKinds = body.inventory.items.map((item) => item.kind);
    for (const kind of ['model', 'agent-plugin', 'skill', 'agent', 'agent-preset', 'permission', 'mcp', 'connector', 'server-profile']) {
      expect(inventoryKinds).toContain(kind);
    }
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'model', id: 'test-model' }));
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'agent-plugin', id: 'review-pack' }));
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'skill', id: 'review-pack/review-pack:skill:review' }));
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'agent', id: 'review-pack/review-pack:agent:reviewer' }));
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'agent-preset', effectiveConfiguration: expect.objectContaining({ agent: { plugin: 'review-pack', id: 'review-pack:agent:reviewer' } }) }));
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'permission', id: 'default' }));
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'mcp', id: 'workspace-mcp' }));
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'connector', id: 'issues' }));
    expect(body.inventory.items).toContainEqual(expect.objectContaining({ kind: 'server-profile' }));
    expect(JSON.stringify(body)).not.toContain('Inspect the requested files.');
  });

  test('opens the workspace browser at the configured project instead of scanning a broader root', async () => {
    await handle.close();
    handle = createServerRuntime({
      ...config(projectDomain, root),
      allowedWorkspaceRoots: [tmpdir(), root],
    });

    const directory = await request('/workspaces/directories', { headers: rootHeaders() });
    expect(await directory.json()).toMatchObject({ current: root });
  });

  test('stores the aggregate commit log beside an explicitly configured durable Runtime root', async () => {
    await handle.close();
    const durableRoot = join(root, 'runtime-data');
    handle = createServerRuntime({
      ...config(projectDomain, root),
      durableStore: new FileDurableRunStore(durableRoot),
    });

    const created = await request('/sessions', { method: 'POST', headers: rootHeaders() });
    expect(created.status).toBe(201);
    expect(existsSync(join(durableRoot, 'commit-log', 'state.json'))).toBe(true);
    expect(existsSync(join(root, '.cortx', 'commit-log', 'state.json'))).toBe(false);
  });

  test('rejects direct and registry Skill paths outside the principal ownership boundary', async () => {
    const allowed = join(root, 'allowed');
    const outside = join(root, 'outside');
    const pack = join(allowed, 'admin-pack');
    mkdirSync(join(allowed, 'skills'), { recursive: true });
    mkdirSync(join(outside, 'skills'), { recursive: true });
    mkdirSync(join(pack, 'skills'), { recursive: true });
    writeFileSync(join(pack, 'plugin.json'), JSON.stringify({ name: 'admin-pack' }), 'utf8');

    await handle.close();
    handle = createServerRuntime({
      ...config(projectDomain, root),
      apiKeys: [{ id: 'scoped-user', key: 'scoped-key', allowedWorkspaceRoots: [allowed] }],
    });

    const direct = await request('/sessions', {
      method: 'POST',
      headers: userJsonHeaders(),
      body: JSON.stringify({ workingDirectory: allowed, skillPaths: [join(outside, 'skills')] }),
    });
    expect(direct.status).toBe(403);
    expect(await direct.json()).toEqual({ error: expect.objectContaining({ code: 'permission_denied' }) });

    const installed = await request('/agent-plugins/install', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ id: 'shared-pack', path: pack }),
    });
    expect(installed.status).toBe(201);
    expect(await installed.json()).toMatchObject({ plugin: { creatorPrincipalId: 'default' } });

    const visible = await request('/agent-plugins', { headers: userHeaders() });
    expect(await visible.json()).toEqual({ plugins: [] });

    const registryReference = await request('/sessions', {
      method: 'POST',
      headers: userJsonHeaders(),
      body: JSON.stringify({ workingDirectory: allowed, plugins: ['shared-pack'] }),
    });
    expect(registryReference.status).toBe(403);

    const overwrite = await request('/agent-plugins/install', {
      method: 'POST',
      headers: userJsonHeaders(),
      body: JSON.stringify({ id: 'shared-pack', path: pack }),
    });
    expect(overwrite.status).toBe(403);
  });

  test('rejects local plugin sources outside the authenticated principal workspace roots before inspection or install', async () => {
    const allowed = join(root, 'plugin-allowed');
    const outside = join(root, 'plugin-outside');
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });

    await handle.close();
    handle = createServerRuntime({
      ...config(projectDomain, root),
      apiKeys: [{
        id: 'plugin-user',
        key: 'plugin-key',
        allowedWorkspaceRoots: [allowed],
        pluginGrants: ['plugins.inspect', 'plugins.manage'],
      }],
    });

    for (const action of [
      { type: 'source.inspect', source: pathToFileURL(outside).href },
      { type: 'plugin.install', source: pathToFileURL(outside).href },
    ]) {
      const response = await request('/api/plugins/actions', {
        method: 'POST',
        headers: { Authorization: 'Bearer plugin-key', 'content-type': 'application/json' },
        body: JSON.stringify(action),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
  });
});

function config(project: ProjectDomain, workingDirectory: string): ServerConfig {
  return {
    apiKey: 'root-key',
    projectDomain: project,
    language: mockLanguage(),
    model: 'test-model',
    models: [
      { id: 'test-model', name: 'Test Model', limits: { context: 1000 } },
      { id: 'reasoning-model', name: 'Reasoning Model', limits: { context: 2000 }, capabilities: { reasoning: true } },
    ],
    defaultWorkingDirectory: workingDirectory,
    allowedWorkspaceRoots: [workingDirectory],
    toolMode: 'none',
    workspaceProviderRequired: false,
    approvalMode: 'interactive',
    maxSessions: 10,
  };
}

function mockLanguage() {
  return {
    async *stream() {
      yield { type: 'text-delta', delta: 'Hello!' };
      yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } } };
    },
  } as ServerConfig['language'];
}

function request(path: string, init: RequestInit = {}): Promise<Response> {
  return handle.app.request(path, init, { remoteAddress: '127.0.0.1' });
}

function rootHeaders(): Record<string, string> {
  return { Authorization: 'Bearer root-key' };
}

function jsonHeaders(): Record<string, string> {
  return { ...rootHeaders(), 'content-type': 'application/json' };
}

function userHeaders(): Record<string, string> {
  return { Authorization: 'Bearer scoped-key' };
}

function userJsonHeaders(): Record<string, string> {
  return { ...userHeaders(), 'content-type': 'application/json' };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error('Timed out waiting for runtime event');
}
