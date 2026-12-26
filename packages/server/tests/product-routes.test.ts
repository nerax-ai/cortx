import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { MemoryProductDomainRepository, ProductDomainService, ProjectDomain } from '@cortx-ai/runtime';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server';
import { Synax } from '@synax-ai/core';
import type { ServerConfig } from '../src/types';

describe('Project and Session routes', () => {
  let root: string;
  let workspace: string;
  let otherWorkspace: string;
  let projectDomain: ProjectDomain;
  let productDomainService: ProductDomainService;
  let handle: ServerRuntimeHandle;
  let synax: Synax;

  beforeEach(async () => {
    synax = new Synax({ providers: [], groups: [] });
    synax.language.stream = async function* () {
      yield { type: 'text-start', id: 'test-text' };
      yield { type: 'text-delta', id: 'test-text', delta: 'ok' };
      yield { type: 'text-end', id: 'test-text' };
      yield { type: 'finish', finishReason: 'stop', usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      } };
    };
    root = await mkdtemp(join(tmpdir(), 'cortx-product-routes-'));
    workspace = join(root, 'workspace');
    otherWorkspace = join(root, 'other-workspace');
    await Promise.all([mkdir(workspace), mkdir(otherWorkspace)]);
    projectDomain = new ProjectDomain({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId: `product-routes:${crypto.randomUUID()}`,
        root,
        secretsBackend: new MemoryPluginSecretsBackend('product-routes-test'),
      }),
    });
    await projectDomain.start();
    productDomainService = new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] });
    handle = createServerRuntime(config());
  });

  afterEach(async () => {
    await handle.close();
    await synax.close();
    await projectDomain.close();
    await rm(root, { recursive: true, force: true });
  });

  test('creates an authenticated Project and registers a Runtime Session without a Task API', async () => {
    const createBody = {
      commandId: 'project-create',
      title: 'Cortx',
      workspacePath: workspace,
      profileId: 'forged-profile',
      runtimeDomainId: 'forged-runtime',
    };
    const createdResponse = await request('/projects', {
      method: 'POST', headers: jsonHeaders('key-a'), body: JSON.stringify(createBody),
    });
    expect(createdResponse.status).toBe(201);
    const { project } = (await createdResponse.json()) as { project: { projectId: string; revision: number } };
    expect(project).toMatchObject({
      ownerPrincipalId: 'principal-a',
      profileId: 'server-profile-real',
      runtimeDomainId: projectDomain.runtimeDomainId,
      workspace: { canonicalPath: await realpath(workspace), trusted: true },
      revision: 1,
    });

    const replay = await request('/projects', {
      method: 'POST', headers: jsonHeaders('key-a'), body: JSON.stringify(createBody),
    });
    expect(await replay.json()).toEqual({ project });

    const runtimeSessionId = await createRuntimeSession('key-a', workspace);
    const registeredResponse = await registerSession(project.projectId, runtimeSessionId, 'session-register');
    expect(registeredResponse.status).toBe(201);
    const { session } = (await registeredResponse.json()) as { session: { sessionId: string; revision: number } };
    expect(session).toMatchObject({ sessionId: runtimeSessionId, projectId: project.projectId, revision: 1 });
    expect(session).not.toHaveProperty('taskId');

    const renamed = await request(`/product/sessions/${session.sessionId}/rename`, {
      method: 'POST',
      headers: jsonHeaders('key-a'),
      body: JSON.stringify({ commandId: 'session-rename', expectedRevision: session.revision, title: 'Renamed Session' }),
    });
    expect(await renamed.json()).toMatchObject({ session: { sessionId: runtimeSessionId, title: 'Renamed Session', revision: 2 } });

    const legacyRoute = await request(`/projects/${project.projectId}/tasks`, { headers: jsonHeaders('key-a') });
    expect(legacyRoute.status).toBe(404);
  });

  test('registers resource presets while rejecting old, mixed, diagnostic and wrong-type writes with 400', async () => {
    const project = await createProject('preset-project', workspace);
    const sessionId = await createRuntimeSession('key-a', workspace);
    const agentPreset = { presetId: 'review', agent: { plugin: 'review-tools', id: 'review-tools:agent:reviewer' }, overrides: {} };
    const invalid = [
      { agentPreset: { presetId: 'review', agentSpecId: 'old', agentSpecRevision: 1, overrides: {} } },
      { agentPreset: { ...agentPreset, agentSpecRevision: 1 } },
      { agentPreset: { ...agentPreset, agent: { plugin: 123, id: 'reviewer' } } },
      { agentPreset: null },
      { unavailableAgentPreset: { reason: 'legacy-agent-spec', original: {} } },
    ];
    for (const [index, input] of invalid.entries()) {
      const response = await registerSession(project.projectId, sessionId, `invalid-preset-${index}`, input);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }
    const response = await registerSession(project.projectId, sessionId, 'valid-preset', { agentPreset });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ session: { effectiveConfiguration: { agentPreset } } });
  });

  test('derives registration ownership, profile and workspace from the Runtime Session', async () => {
    const project = await createProject('project-a', workspace);
    const sameOwner = await createRuntimeSession('key-a', workspace, { serverProfileId: 'forged-profile' });
    expect(handle.runtime.getSession(sameOwner).metadata).toMatchObject({ serverProfileId: 'server-profile-real' });

    const registered = await registerSession(project.projectId, sameOwner, 'register-a', {
      ownerPrincipalId: 'forged-owner', profileId: 'forged-profile', workingDirectory: otherWorkspace,
    });
    expect(registered.status).toBe(201);
    expect(await registered.json()).toMatchObject({ session: { sessionId: sameOwner, ownerPrincipalId: 'principal-a', profileId: 'server-profile-real' } });

    const otherPrincipal = await createRuntimeSession('key-b', workspace);
    await expectRegistrationError(project.projectId, otherPrincipal, 'register-other-principal', 403, 'forbidden');

    const outsideWorkspace = await createRuntimeSession('key-a', otherWorkspace);
    await expectRegistrationError(project.projectId, outsideWorkspace, 'register-outside-workspace', 400, 'invalid_workspace');
    await expectRegistrationError(project.projectId, 'missing-session', 'register-missing', 404, 'session_not_found');

    const forbidden = await request(`/product/sessions/${sameOwner}`, { headers: jsonHeaders('key-b') });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ error: { code: 'forbidden' } });
  });

  test('positional product fork verifies creator, command identity and complete history', async () => {
    const project = await createProject('point-project', workspace);
    const id = await createRuntimeSession('key-a', workspace);
    expect((await registerSession(project.projectId, id, 'point-source')).status).toBe(201);
    await handle.runtime.prompt(id, 'first');
    await waitFor(() => !handle.runtime.getSession(id).isRunning);
    const first = handle.runtime.getSession(id).projectionAsOfSequence;
    await handle.runtime.prompt(id, 'later');
    await waitFor(() => !handle.runtime.getSession(id).isRunning);
    const expectedSequence = handle.runtime.getSession(id).projectionAsOfSequence;
    const fork = (throughSequence: number, key = 'key-a') => request('/product/sessions/' + id + '/fork', {
      method: 'POST', headers: jsonHeaders(key),
      body: JSON.stringify({ commandId: 'bounded-fork', expectedRevision: 1, title: 'Branch',
        point: { throughSequence, expectedSequence, expectedRuntimeIncarnation: handle.runtime.runtimeIncarnation } }),
    });
    expect((await fork(first, 'key-b')).ok).toBe(false);
    const response = await fork(first);
    const data = await response.json() as { session: { sessionId: string } };
    expect(response.status, JSON.stringify(data)).toBe(201);
    expect(handle.runtime.getSession(data.session.sessionId).promptHistory).toEqual(['first']);
    expect(await (await fork(first)).json()).toEqual(data);
    expect((await fork(expectedSequence)).status).toBe(409);
  });

  test('duplicates configuration and forks completed history into direct Product Sessions idempotently', async () => {
    const project = await createProject('copy-project', workspace);
    const sourceSessionId = await createRuntimeSession('key-a', workspace);
    const registered = await registerSession(project.projectId, sourceSessionId, 'copy-source');
    expect(registered.status).toBe(201);
    await handle.runtime.prompt(sourceSessionId, 'remember this');
    await waitFor(() => handle.runtime.getSession(sourceSessionId).runPhase === 'idle');

    const forkRequest = {
      method: 'POST',
      headers: jsonHeaders('key-a'),
      body: JSON.stringify({ commandId: 'fork-command', expectedRevision: 1, title: 'Forked Session' }),
    } satisfies RequestInit;
    const forkResponse = await request(`/product/sessions/${sourceSessionId}/fork`, forkRequest);
    expect(forkResponse.status).toBe(201);
    const forked = (await forkResponse.json()) as { session: { sessionId: string; lineage: Record<string, string> } };
    expect(forked.session).toMatchObject({
      projectId: project.projectId,
      lineage: { forkedFromSessionId: sourceSessionId },
    });
    expect(handle.runtime.getSession(forked.session.sessionId).eventCount).toBeGreaterThan(0);
    expect(handle.runtime.getEventEnvelopeHistory(forked.session.sessionId).map((event) => event.event.type)).toEqual(
      handle.runtime.getEventEnvelopeHistory(sourceSessionId).map((event) => event.event.type),
    );

    const replay = await request(`/product/sessions/${sourceSessionId}/fork`, forkRequest);
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(forked);

    const duplicateResponse = await request(`/product/sessions/${sourceSessionId}/duplicate`, {
      method: 'POST',
      headers: jsonHeaders('key-a'),
      body: JSON.stringify({ commandId: 'duplicate-command', expectedRevision: 1, title: 'Duplicated Session' }),
    });
    expect(duplicateResponse.status).toBe(201);
    const duplicated = (await duplicateResponse.json()) as { session: { sessionId: string; lineage: Record<string, string> } };
    expect(duplicated.session).toMatchObject({
      projectId: project.projectId,
      lineage: { duplicatedFromSessionId: sourceSessionId },
    });
    expect(handle.runtime.getEventHistory(duplicated.session.sessionId)).toEqual([
      { type: 'session_lifecycle', phase: 'created', sessionId: duplicated.session.sessionId },
    ]);
    expect(handle.runtime.listSessions().map((session) => session.id)).toHaveLength(3);
  });

  test('serves atomic Product and Session projections from the shared global commit cursor', async () => {
    const initialResponse = await request('/product/projection', { headers: jsonHeaders('key-a') });
    expect(initialResponse.status).toBe(200);
    const initial = (await initialResponse.json()) as { projection: { cursor: string; projects: unknown[]; sessions: unknown[] } };
    expect(initial.projection).toMatchObject({ projects: [], sessions: [] });
    expect(initial.projection.cursor).toMatch(/^global-commit:/);

    const project = await createProject('projection-project', workspace);
    const runtimeSessionId = await createRuntimeSession('key-a', workspace);
    const registered = await registerSession(project.projectId, runtimeSessionId, 'projection-register');
    expect(registered.status).toBe(201);

    const productProjection = await request('/product/projection', { headers: jsonHeaders('key-a') });
    expect(await productProjection.json()).toMatchObject({
      projection: {
        cursor: expect.stringMatching(/^global-commit:/),
        projects: [{ projectId: project.projectId }],
        sessions: [{ sessionId: runtimeSessionId, projectId: project.projectId }],
      },
    });

    const sessionProjection = await request(`/product/sessions/${runtimeSessionId}/projection`, { headers: jsonHeaders('key-a') });
    expect(await sessionProjection.json()).toMatchObject({
      projection: {
        cursor: expect.stringMatching(/^global-commit:/),
        session: { sessionId: runtimeSessionId },
        runtimeSession: { id: runtimeSessionId, runtimeIncarnation: handle.runtime.runtimeIncarnation },
      },
    });

    const productFacts = handle.runtime.commitLog.changesAfter(initial.projection.cursor)
      .filter((record) => record.aggregateType === 'project' || record.aggregateType === 'project-session');
    expect(productFacts.map((record) => record.aggregateType)).toEqual(['project', 'project-session']);
  });

  test('real Product SSE projects historical presets without rewriting log fingerprints or leaking another owner', async () => {
    const project = await createProject('history-project', workspace);
    const sessionId = await createRuntimeSession('key-a', workspace);
    const registered = await registerSession(project.projectId, sessionId, 'historical-register');
    const { session } = await registered.json() as { session: Record<string, unknown> };
    const log = handle.runtime.commitLog;
    const cursor = log.currentCursor();
    const legacy = { presetId: 'review', agentSpecId: 'old.json', agentSpecRevision: 2, overrides: {} };
    const payload = { ...session, effectiveConfiguration: { agentPreset: legacy, sessionOverrides: { metadata: { agentSpecId: 'opaque-user-data' } } } };
    log.commit({ commitId: 'other-owner-old', aggregateType: 'project-session', aggregateId: 'other-session', aggregateRevision: 2, principalId: 'principal-b', factType: 'uc.session.rename', payload: { ...payload, sessionId: 'other-session', ownerPrincipalId: 'principal-b', title: 'must-not-leak' } });
    const input = { commitId: 'owner-old', aggregateType: 'project-session', aggregateId: sessionId, aggregateRevision: 2, committedAt: 10, principalId: 'principal-a', factType: 'uc.session.rename', payload };
    const committed = log.commit(input);
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
    const abort = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/product/feed?after=${encodeURIComponent(cursor)}`, { headers: jsonHeaders('key-a'), signal: abort.signal });
      expect(response.status).toBe(200);
      reader = response.body!.getReader();
      const frame = await readProjectionFrame(reader);
      expect(frame).toMatchObject({ type: 'projection-commit', commit: { commitId: 'owner-old', payload: { effectiveConfiguration: {
        unavailableAgentPreset: { reason: 'legacy-agent-spec', original: legacy },
        sessionOverrides: { metadata: { agentSpecId: 'opaque-user-data' } },
      } } } });
      expect(frame.commit).not.toHaveProperty('principalId');
      expect(frame.commit.payload.effectiveConfiguration).not.toHaveProperty('agentPreset');
      expect(JSON.stringify(frame)).not.toContain('must-not-leak');
      expect(log.commit(input)).toEqual(committed);
      expect(log.changesAfter(cursor).find(item => item.commitId === 'owner-old')?.payload).toEqual(payload);
    } finally {
      abort.abort();
      await reader?.cancel().catch(() => undefined);
      await server.stop(true);
    }
  });

  test('bounds per-Session projection feeds and releases capacity on abort', async () => {
    await handle.close();
    handle = createServerRuntime(config({
      projectionFeeds: {
        maxConnectionsGlobal: 2,
        maxConnectionsPerPrincipal: 2,
        maxConnectionsPerSession: 1,
        maxBufferedFramesPerConnection: 2,
      },
    }));
    const project = await createProject('limit-project', workspace);
    const runtimeSessionId = await createRuntimeSession('key-a', workspace);
    await registerSession(project.projectId, runtimeSessionId, 'limit-register');
    const cursor = handle.runtime.commitLog.currentCursor();

    const firstController = new AbortController();
    const first = await request(`/product/sessions/${runtimeSessionId}/feed?after=${encodeURIComponent(cursor)}`, {
      headers: jsonHeaders('key-a'), signal: firstController.signal,
    });
    const firstReader = first.body!.getReader();
    expect((await readProjectionFrame(firstReader)).type).toBe('replay-complete');

    const limited = await request(`/product/sessions/${runtimeSessionId}/feed?after=${encodeURIComponent(cursor)}`, {
      headers: jsonHeaders('key-a'),
    });
    expect(limited.status).toBe(429);

    firstController.abort();
    await firstReader.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const afterRelease = await request(`/product/sessions/${runtimeSessionId}/feed?after=${encodeURIComponent(cursor)}`, {
      headers: jsonHeaders('key-a'),
    });
    expect(afterRelease.status).toBe(200);
    await afterRelease.body?.cancel().catch(() => undefined);
  });

  function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
    return {
      apiKey: 'root-key',
      apiKeys: [
        { id: 'principal-a', key: 'key-a', allowedWorkspaceRoots: [root] },
        { id: 'principal-b', key: 'key-b', allowedWorkspaceRoots: [root] },
      ],
      serverProfileId: 'server-profile-real',
      projectDomain,
      productDomainService,
      language: synax.language,
      model: 'test-model',
      defaultWorkingDirectory: root,
      allowedWorkspaceRoots: [root],
      toolMode: 'none',
      workspaceProviderRequired: false,
      ...overrides,
    };
  }

  async function createProject(commandId: string, path: string) {
    const response = await request('/projects', {
      method: 'POST', headers: jsonHeaders('key-a'), body: JSON.stringify({ commandId, title: commandId, workspacePath: path }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { project: { projectId: string; revision: number } }).project;
  }

  async function createRuntimeSession(key: string, workingDirectory: string, metadata?: Record<string, unknown>): Promise<string> {
    const response = await request('/sessions', {
      method: 'POST', headers: jsonHeaders(key), body: JSON.stringify({ workingDirectory, metadata }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { sessionId: string }).sessionId;
  }

  function registerSession(projectId: string, sessionId: string, commandId: string, forged: Record<string, unknown> = {}) {
    return request(`/projects/${projectId}/sessions`, {
      method: 'POST',
      headers: jsonHeaders('key-a'),
      body: JSON.stringify({ commandId, expectedProjectRevision: 1, sessionId, title: commandId, ...forged }),
    });
  }

  async function expectRegistrationError(projectId: string, sessionId: string, commandId: string, status: number, code: string) {
    const response = await registerSession(projectId, sessionId, commandId);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { kind: 'error', protocolVersion: 1, code } });
  }

  async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
    const started = Date.now();
    while (!check()) {
      if (Date.now() - started >= timeoutMs) throw new Error('Timed out waiting for condition');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async function readProjectionFrame(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Record<string, any>> {
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Projection feed ended before the next frame');
      buffer += decoder.decode(chunk.value, { stream: true });
      const boundary = buffer.indexOf('\n\n');
      if (boundary < 0) continue;
      const data = buffer.slice(0, boundary).split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) return JSON.parse(data) as Record<string, any>;
      buffer = buffer.slice(boundary + 2);
    }
  }

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    return handle.app.request(path, init, { remoteAddress: '127.0.0.1' });
  }
});

function jsonHeaders(key: string): Record<string, string> {
  return { Authorization: `Bearer ${key}`, 'content-type': 'application/json' };
}
