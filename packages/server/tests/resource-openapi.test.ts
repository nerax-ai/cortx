import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { CortxRuntime, FileDurableRunStore, ProjectDomain } from '@cortx-ai/runtime';
import type { LanguageClient } from '@synax-ai/core';
import type { AgentPluginInstallRequest, AgentPluginUpdateRequest } from '@cortx-ai/sdk';
import { generateResourceOpenApi, RESOURCE_HTTP_OPERATIONS } from '../../../scripts/generate-resource-openapi.js';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server.js';
import { CortxApiClient } from '../../client/src/session/api-client.js';
import { RemoteRuntimeClient } from '../../client/src/session/remote-runtime-client.js';

// Compiled by typecheck:api-contract; never invoke invalid network requests.
function assertPluginSourceTypes() {
  const local: AgentPluginInstallRequest = { path: '/source' };
  const git: AgentPluginInstallRequest = { git: { url: 'https://example.test/plugin.git' } };
  const refresh: AgentPluginUpdateRequest = {};
  // @ts-expect-error Installation requires exactly one source.
  const missing: AgentPluginInstallRequest = {};
  // @ts-expect-error Two sources are ambiguous.
  const both: AgentPluginInstallRequest = { path: '/source', git: { url: 'https://example.test/plugin.git' } };
  // @ts-expect-error Updates may omit a source, but cannot provide both.
  const bothUpdate: AgentPluginUpdateRequest = { path: '/source', git: { url: 'https://example.test/plugin.git' } };
  return [local, git, refresh, missing, both, bothUpdate];
}
void assertPluginSourceTypes;

let api: ReturnType<typeof generateResourceOpenApi>;
let validator: Ajv2020;
const schemaId = 'https://cortx.test/resource-http';
beforeAll(() => {
  api = generateResourceOpenApi();
  validator = new Ajv2020({ strict: false, allErrors: true });
  validator.addSchema({ $id: schemaId, components: api.components });
}, 30_000);

function assertSchema(name: string, value: unknown) {
  const validate = validator.getSchema(`${schemaId}#/components/schemas/${name}`)!;
  expect(validate, `No compiled schema for ${name}`).toBeDefined();
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error('Local conformance fixture did not settle');
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-openapi-')));
  const source = join(root, 'ops');
  await mkdir(join(source, 'agents'), { recursive: true });
  await mkdir(join(source, 'commands'));
  await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'ops', mcpServers: { private: { command: 'DO_NOT_RUN', env: { SECRET: 'DO_NOT_EXPOSE' } } } }));
  await writeFile(join(source, 'agents', 'inspect.md'), '---\ntools: []\n---\nReview the incident.');
  await writeFile(join(source, 'commands', 'review.md'), 'Review $ARGUMENTS.');
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: crypto.randomUUID(), root: join(root, 'extensions'), secretsBackend: new MemoryPluginSecretsBackend('openapi-test'),
  }) });
  await project.start();
  const control = { mode: 'finish' as 'finish' | 'wait' | 'ask', waiting: false, remoteAddress: '127.0.0.1' };
  const finish = { type: 'finish' as const, finishReason: 'stop' as const, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
  const language = { async *stream(request: { abortSignal?: AbortSignal }) {
    if (control.mode === 'ask') {
      control.mode = 'finish';
      yield { type: 'tool-input-start', id: 'question-call', toolName: 'question' };
      yield { type: 'tool-input-delta', id: 'question-call', delta: '{}' };
      yield { type: 'tool-input-end', id: 'question-call' };
      yield { ...finish, finishReason: 'tool-calls' };
      return;
    }
    if (control.mode === 'wait') {
      control.waiting = true;
      try {
        await new Promise<void>((resolve) => {
          if (request.abortSignal?.aborted) resolve();
          else request.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
      } finally { control.waiting = false; }
    }
    yield { type: 'text-start', id: 'fixture' };
    yield { type: 'text-delta', id: 'fixture', delta: 'Completed' };
    yield { type: 'text-end', id: 'fixture' };
    yield finish;
  } } as LanguageClient;
  let handle: ServerRuntimeHandle;
  let socket: ReturnType<typeof Bun.serve>;
  const start = (store: FileDurableRunStore) => {
    const runtime = new CortxRuntime({
      language, model: 'mock', projectDomain: project, defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
      toolMode: 'none', capabilities: { skills: true, subAgents: false, approval: false }, durableStore: store,
      tools: [{ name: 'question', inputSchema: { type: 'object', properties: {} }, execute: async (_input, ctx) => ({ success: true, output: await ctx.askUser!('Continue?') }) }],
    });
    handle = createServerRuntime({
      apiKey: 'admin-key', apiKeys: [{ id: 'user', key: 'user-key', allowedWorkspaceRoots: [root] }, { id: 'other', key: 'other-key', allowedWorkspaceRoots: [root] }],
      projectDomain: project, language, model: 'mock', runtime: { value: runtime, ownership: 'owned' },
      defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none',
      capabilities: { skills: true, subAgents: false, approval: false }, workspaceProviderRequired: false,
      automationSchedulerIntervalMs: false,
      protocol: { maxRequestBodyBytes: 4096 },
    });
    socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => handle.app.fetch(request, { remoteAddress: control.remoteAddress }) });
  };
  let store = new FileDurableRunStore(join(root, 'runs'));
  start(store);
  const successful = new Set<string>();
  const request = async (operationId: string, options: { params?: Record<string, string>; body?: unknown; status?: number; key?: string; headers?: Record<string, string>; query?: string } = {}) => {
    const operation = RESOURCE_HTTP_OPERATIONS.find((item) => item.operationId === operationId)!;
    const path = operation.path.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(options.params?.[name] ?? 'missing'));
    const expected = options.status ?? operation.status ?? 200;
    if (expected < 400 && options.body !== undefined && operation.request) assertSchema(operation.request, options.body);
    const response = await fetch(`http://127.0.0.1:${socket.port}${path}${options.query ?? ''}`, {
      method: operation.method,
      headers: { Authorization: `Bearer ${options.key ?? 'user-key'}`, 'content-type': 'application/json', ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const value = await response.json();
    expect(response.status, `${operationId}: ${JSON.stringify(value)}`).toBe(expected);
    expect(response.headers.get('content-type')).toContain('application/json');
    assertSchema(response.status >= 400 ? 'Error' : operation.response, value);
    if (response.ok) successful.add(operationId);
    return value;
  };
  return {
    root, source, control, successful, request,
    get handle() { return handle; }, get store() { return store; }, get url() { return `http://127.0.0.1:${socket.port}`; },
    async restart(restoredStore: FileDurableRunStore) {
      await socket.stop(true);
      await handle.close();
      store = restoredStore;
      store.releaseOwnership();
      start(store);
      await handle.runtime.restoreDurableSessions();
    },
    async close() {
      await socket.stop(true);
      await handle.close();
      await project.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe('generated resource HTTP contract', () => {
  test('covers the actual Product and Template Preset operations and rejects legacy nested write shapes', () => {
    for (const [path, method] of [['/projects', 'post'], ['/projects/{id}/sessions', 'post'], ['/product/sessions/{id}', 'get'], ['/templates', 'post'], ['/templates', 'get'], ['/templates/{templateId}/update', 'post'], ['/templates/{templateId}/apply', 'post']]) {
      expect(api.paths[path]?.[method], `${method} ${path}`).toBeDefined();
    }
    const input = validator.getSchema(`${schemaId}#/components/schemas/ProductSessionRegisterInput`)!;
    expect(input).toBeDefined();
    const base = { commandId: 'register', expectedProjectRevision: 1, sessionId: 's', title: 'Review' };
    const preset = { presetId: 'review', agent: { plugin: 'installed', id: 'ops:agent:inspect' }, overrides: { metadata: { agentSpecId: 'opaque', custom: ['keep'] } } };
    expect(input({ ...base, agentPreset: preset })).toBe(true);
    for (const agentPreset of [{ ...preset, agentSpecId: 'old' }, { ...preset, agent: { ...preset.agent, trust: true } }, { ...preset, agent: { plugin: false, id: 'a' } }]) expect(input({ ...base, agentPreset })).toBe(false);
    expect(input({ ...base, unavailableAgentPreset: { reason: 'legacy-agent-spec', original: {} } })).toBe(false);
    for (const name of ['TemplateCreateInput', 'TemplateUpdateInput']) {
      const template = validator.getSchema(`${schemaId}#/components/schemas/${name}`)!;
      const fields = { commandId: 'template', scope: { kind: 'global' }, kind: 'agent-preset-reference', name: 'Review', expectedRevision: 1 };
      expect(template({ ...fields, body: { agentPreset: preset } })).toBe(true);
      expect(template({ ...fields, body: { agentPreset: { ...preset, agentSpecId: 'old' } } })).toBe(false);
      expect(template({ ...fields, body: { agentPreset: preset, unavailableAgentPreset: { reason: 'legacy-agent-spec', original: {} } } })).toBe(false);
    }
  });

  test('describes current resource and affected Session operations from source types', () => {
    expect(api.openapi).toBe('3.1.0');
    expect(Object.keys(api.paths)).toContain('/agents/launch');
    expect(api.paths['/agents/launch'].post.operationId).toBe('launchAgent');
    expect(api.paths['/sessions/{id}'].patch.operationId).toBe('updateSession');
    expect(api.paths['/sessions/{id}/prompt'].post.parameters.map(({ name }) => name)).toEqual(['id', 'Idempotency-Key', 'If-Runtime-Incarnation']);
    expect(api.paths['/sessions'].post.parameters).toEqual([]);
    for (const name of Object.keys(api.components.schemas)) {
      expect(name).toMatch(/^[a-zA-Z0-9._-]+$/);
      expect(() => validator.getSchema(`${schemaId}#/components/schemas/${name}`), name).not.toThrow();
    }
    expect(api.paths).not.toHaveProperty('/agent-specs');
    expect(api.paths).not.toHaveProperty('/skill-packs');
    const schemas = JSON.stringify(api.components.schemas);
    expect(schemas).toContain('AgentPluginCatalogEntry');
    expect(schemas).toContain('RuntimeSessionInfo');
    expect(schemas).toContain('plugins');
    expect(api.components.schemas.RuntimeSessionInfo.properties).not.toHaveProperty('skillPacks');
    expect(schemas).not.toContain('legacySkillPackReferences');
  });

  test('every declared resource operation has a real HTTP success response conforming to its generated source DTO', async () => {
    const f = await fixture();
    let answerHost: RemoteRuntimeClient | undefined;
    try {
      const mounted = new Set(f.handle.app.routes.map(({ method, path }) => `${method} ${path}`));
      for (const op of RESOURCE_HTTP_OPERATIONS) expect(mounted.has(`${op.method} ${op.path}`)).toBe(true);
      await f.request('installAgentPlugin', { body: { path: f.source, id: 'ops-installed' } });
      const catalog = await f.request('listAgentPlugins');
      expect(JSON.stringify(catalog)).not.toMatch(/DO_NOT_RUN|DO_NOT_EXPOSE|Review the incident/);
      const agents = await f.request('listAgents');
      const created = await f.request('createSession', { body: { workingDirectory: f.root, plugins: ['ops-installed'] } });
      const id = created.sessionId;
      const params = { id };
      expect(created.session.plugins).toEqual(['ops-installed']);
      const { project: product } = await f.request('createProject', { body: { commandId: 'project', title: 'Operations', workspacePath: f.root } });
      const agentPreset = { presetId: 'inspect', agent: { plugin: 'ops-installed', id: agents.agents[0].id }, overrides: { custom: { agentSpecId: 'opaque-user-data' } } };
      await f.request('registerProductSession', { params: { id: product.projectId }, body: { commandId: 'product-register', sessionId: id, title: 'Inspection', expectedProjectRevision: product.revision, agentPreset } });
      await f.request('listProductSessions', { params: { id: product.projectId } });
      expect((await f.request('getProductSession', { params })).session.effectiveConfiguration.agentPreset).toEqual(agentPreset);
      const { template } = await f.request('createTemplate', { body: { commandId: 'template-create', scope: { kind: 'project', projectId: product.projectId }, kind: 'agent-preset-reference', name: 'Inspect', body: { agentPreset } } });
      expect((await f.request('listTemplates', { query: `?projectId=${product.projectId}` })).templates[0].body.agentPreset).toEqual(agentPreset);
      const updatedTemplate = await f.request('updateTemplate', { params: { templateId: template.templateId }, body: { commandId: 'template-update', expectedRevision: template.revision, body: { agentPreset, prompt: 'Inspect safely' } } });
      const application = await f.request('applyTemplate', { params: { templateId: template.templateId }, body: { commandId: 'template-apply', projectId: product.projectId, expectedRevision: updatedTemplate.template.revision } });
      expect(application.application.session.effectiveConfiguration.agentPreset).toEqual(agentPreset);
      await f.request('listSessions');
      await f.request('getSession', { params });
      const skills = await f.request('listSessionSkills', { params });
      expect(skills.skills.map((skill: { name: string }) => skill.name)).toContain('ops:command:review');
      await f.request('updateSession', { params, body: { plugins: [], model: 'another' } });
      const launched = await f.request('launchAgent', { body: { plugin: 'ops-installed', agent: agents.agents[0].id, prompt: 'Inspect now', session: { workingDirectory: f.root } } });
      expect(launched.session.agent).toBe('ops:agent:inspect');
      await until(() => !f.handle.runtime.getSession(launched.sessionId).isRunning);
      const origin = f.handle.runtime.getSession(launched.sessionId);
      const point = { throughSequence: origin.projectionAsOfSequence, expectedSequence: origin.projectionAsOfSequence,
        expectedRuntimeIncarnation: origin.runtimeIncarnation };
      await f.request('forkRuntimeAt', { params: { id: origin.id }, body: { commandId: 'fork-runtime', point } });

      f.control.mode = 'wait';
      await f.request('promptSession', { params, body: { message: 'Work and wait' } });
      await until(() => f.control.waiting);
      await f.request('steerSession', { params, body: { message: 'Stay read-only' } });
      await f.request('followUpSession', { params, body: { message: 'Then summarize', inputId: 'queued' } });
      await f.request('promoteFollowUp', { params: { ...params, inputId: 'queued' }, body: {} });
      await f.request('cancelFollowUp', { params: { ...params, inputId: 'queued' }, body: {} });

      // Capture an actual in-flight checkpoint in another isolated store, as after a crash.
      const snapshot = await f.store.loadRuntimeSession(id);
      const checkpoint = await f.store.loadCheckpoint(id);
      expect(checkpoint?.state.terminal).toBe(false);
      const restoredStore = new FileDurableRunStore(join(f.root, 'crash-copy'));
      await restoredStore.saveRuntimeSession(snapshot!);
      await restoredStore.saveCheckpoint(checkpoint!);
      for (const envelope of await f.store.listEventEnvelopes(id)) await restoredStore.saveEventEnvelope(envelope);
      f.control.mode = 'finish';
      await f.request('abortSession', { params, body: {} });
      await f.restart(restoredStore);
      expect(f.handle.runtime.getSession(id).resumable).toBe(true);
      await f.request('resumeSession', { params, body: {} });
      await until(() => !f.handle.runtime.getSession(id).isRunning);

      // The HTTP answer consumer must first attach an actual interaction host.
      answerHost = new RemoteRuntimeClient({ baseUrl: f.url, apiKey: 'user-key' });
      await answerHost.connectEvents(id, () => {}, { interaction: 'finite-v1' });
      f.control.mode = 'ask';
      await f.request('promptSession', { params, body: { message: 'Ask a question' } });
      await until(() => Boolean(f.handle.runtime.getSession(id).pendingInteraction));
      const toolCallId = f.handle.runtime.getSession(id).pendingInteraction!.requestId;
      const expectedRequest = f.handle.runtime.getSession(id).pendingInteraction!;
      await f.request('answerSession', { params, body: { toolCallId, response: 'yes' }, status: 400 });
      expect(f.handle.runtime.getSession(id).pendingInteraction).toEqual(expectedRequest);
      await f.request('answerSession', { params, body: { toolCallId, response: 'yes', expectedRequest: { ...expectedRequest, runId: expectedRequest.runId - 1 } }, status: 409 });
      expect(f.handle.runtime.getSession(id).pendingInteraction).toEqual(expectedRequest);
      await f.request('answerSession', { params, body: { toolCallId, response: 'yes', expectedRequest: null }, status: 400 });
      await f.request('answerSession', { params, body: { toolCallId, response: 'yes', expectedRequest } });
      await until(() => !f.handle.runtime.getSession(id).isRunning);
      await f.request('manageAgentPlugin', { params: { id: 'ops-installed' }, body: { enabled: false } });
      await f.request('createSession', { body: { workingDirectory: f.root, plugins: ['ops-installed'] }, status: 400 });
      await f.request('manageAgentPlugin', { params: { id: 'ops-installed' }, body: { enabled: true } });
      await f.request('updateAgentPlugin', { params: { id: 'ops-installed' }, body: {} });
      await f.request('uninstallAgentPlugin', { params: { id: 'ops-installed' } });
      expect([...f.successful].sort()).toEqual(RESOURCE_HTTP_OPERATIONS.map(({ operationId }) => operationId).sort());
    } finally { await answerHost?.close(); await f.close(); }
  }, 20_000);

  test('Product and Template socket contracts reject old writes, protect ownership and preserve metadata', async () => {
    const f = await fixture();
    try {
      const { project } = await f.request('createProject', { body: { commandId: 'project', title: 'Presets', workspacePath: f.root } });
      const runtime = await f.request('createSession', { body: { workingDirectory: f.root } });
      const agentPreset = { presetId: 'inspect', agent: { plugin: 'ops', id: 'ops:agent:inspect' }, overrides: { custom: { agentSpecId: 'opaque' } } };
      const base = { commandId: 'register', sessionId: runtime.sessionId, title: 'Metadata', expectedProjectRevision: project.revision };
      const templateBase = { commandId: 'template', scope: { kind: 'project', projectId: project.projectId }, kind: 'agent-preset-reference', name: 'Inspect' };
      for (const [index, invalid] of [
        { presetId: 'old', agentSpecId: 'old.json', agentSpecRevision: 1, overrides: {} },
        { ...agentPreset, agentSpecId: 'mixed' },
        { ...agentPreset, agent: { plugin: 13, id: 'a' } },
        { ...agentPreset, agent: { ...agentPreset.agent, trust: true } },
      ].entries()) {
        expect((await f.request('registerProductSession', { params: { id: project.projectId }, body: { ...base, commandId: `bad-product-${index}`, agentPreset: invalid }, status: 400 })).error.code).toBe('invalid_request');
        expect((await f.request('createTemplate', { body: { ...templateBase, commandId: `bad-template-${index}`, body: { agentPreset: invalid } }, status: 400 })).error.code).toBe('invalid_request');
      }
      await f.request('registerProductSession', { params: { id: project.projectId }, body: { ...base, unavailableAgentPreset: { reason: 'legacy-agent-spec', original: {} } }, status: 400 });
      await f.request('createTemplate', { body: { ...templateBase, body: { unavailableAgentPreset: { reason: 'legacy-agent-spec', original: {} } } }, status: 400 });
      await f.request('registerProductSession', { params: { id: project.projectId }, body: { ...base, agentPreset, expectedProjectRevision: 99 }, status: 409 });
      const { session } = await f.request('registerProductSession', { params: { id: project.projectId }, body: { ...base, agentPreset } });
      expect(session.effectiveConfiguration.agentPreset).toEqual(agentPreset);
      await f.request('getProductSession', { params: { id: runtime.sessionId }, key: 'other-key', status: 403 });
      await f.request('listProductSessions', { params: { id: project.projectId }, key: 'other-key', status: 403 });
      const { template } = await f.request('createTemplate', { body: { ...templateBase, body: { agentPreset } } });
      const apply = { commandId: 'apply', projectId: project.projectId, expectedRevision: template.revision };
      await f.request('updateTemplate', { params: { templateId: template.templateId }, body: { commandId: 'update', expectedRevision: 999, name: 'Wrong revision' }, status: 409 });
      await f.request('applyTemplate', { params: { templateId: template.templateId }, body: apply, key: 'other-key', status: 403 });
      const first = await f.request('applyTemplate', { params: { templateId: template.templateId }, body: apply });
      const replay = await f.request('applyTemplate', { params: { templateId: template.templateId }, body: apply });
      expect(replay).toEqual(first);
      const { commandId: _id, ...headerIdentity } = templateBase;
      await f.request('createTemplate', { headers: { 'Idempotency-Key': 'header-template' }, body: { ...headerIdentity, body: { agentPreset } } });
      expect(await f.request('createTemplate', { body: { ...headerIdentity, body: { agentPreset } }, status: 400 })).toEqual({ error: {
        kind: 'error', protocolVersion: 1, code: 'invalid_request', message: 'commandId must be a non-empty string', retryable: false,
      } });
      for (const body of ['{', '[]']) {
        const response = await fetch(`${f.url}/templates`, { method: 'POST', headers: { Authorization: 'Bearer user-key', 'Content-Type': 'application/json' }, body });
        expect(response.status).toBe(400);
        const invalid = await response.json();
        assertSchema('Error', invalid);
        expect(invalid.error).toMatchObject({ code: 'invalid_request', retryable: false });
        expect(invalid.error).not.toHaveProperty('stack');
      }
    } finally { await f.close(); }
  }, 20_000);

  test('request schemas reject missing input and explicitly forbidden resource fields', () => {
    const install = validator.getSchema(`${schemaId}#/components/schemas/PluginInstallInput`)!;
    const update = validator.getSchema(`${schemaId}#/components/schemas/PluginUpdateInput`)!;
    const local = { path: '/source' };
    const git = { git: { url: 'https://example.test/plugin.git' } };
    for (const body of [local, git]) { expect(install(body)).toBe(true); expect(update(body)).toBe(true); }
    expect(install({})).toBe(false);
    expect(update({})).toBe(true);
    expect(install({ ...local, ...git })).toBe(false);
    expect(update({ ...local, ...git })).toBe(false);
    for (const body of [{ path: 123 }, { path: null }, { git: {} }, { git: null }, { git: { url: 123 } }]) {
      expect(install(body), JSON.stringify(body)).toBe(false);
      expect(update(body), JSON.stringify(body)).toBe(false);
    }
    for (const name of ['MessageInput', 'FollowUpInput']) {
      const validate = validator.getSchema(`${schemaId}#/components/schemas/${name}`)!;
      for (const body of [{}, { message: '' }, { message: '  ' }]) expect(validate(body), `${name}: ${JSON.stringify(body)}`).toBe(false);
    }
    for (const name of ['SessionCreateInput', 'SessionUpdateInput']) {
      const validate = validator.getSchema(`${schemaId}#/components/schemas/${name}`)!;
      for (const body of [{ tools: [] }, { skillPacks: [] }]) expect(validate(body), name).toBe(false);
    }
    const launch = validator.getSchema(`${schemaId}#/components/schemas/AgentLaunchInput`)!;
    expect(launch({ plugin: 'ops', agent: 'inspect', prompt: 'Read', session: { tools: [] } })).toBe(false);
    const agent = { plugin: 'ops', id: 'inspect' };
    expect(launch({ plugin: 'ops', agent: 'inspect', prompt: 'Read', session: { agent } })).toBe(false);
    const create = validator.getSchema(`${schemaId}#/components/schemas/SessionCreateInput`)!;
    const updateSession = validator.getSchema(`${schemaId}#/components/schemas/SessionUpdateInput`)!;
    expect(create({ agent })).toBe(true);
    expect(updateSession({ agent })).toBe(false);
    for (const value of [null, {}, { ...agent, trusted: true }, { ...agent, plugin: ' ' }, { ...agent, id: '' }]) expect(create({ agent: value })).toBe(false);
    for (const path of ['prompt', 'steer', 'follow-up']) expect(api.paths[`/sessions/{id}/${path}`].post.requestBody?.required).toBe(true);
  });

  test('Web and remote TUI share input receipts and fork independently with enforced Product revision', async () => {
    const f = await fixture();
    const web = new CortxApiClient('user-key', f.url);
    const remote = new RemoteRuntimeClient({ baseUrl: f.url, apiKey: 'user-key' });
    try {
      const { sessionId: id } = await f.request('createSession', { body: { workingDirectory: f.root } });
      const expectedRuntimeIncarnation = (await web.getSession(id)).runtimeIncarnation;
      f.control.mode = 'wait';
      const { runId } = await web.prompt(id, 'Wait for review', { commandId: 'web-start', expectedRuntimeIncarnation });
      await until(() => f.control.waiting);
      await web.followUp(id, 'Skip config', 'skip', { commandId: 'web-input', expectedRuntimeIncarnation, expectedRunId: runId });
      await remote.changeInput(id, 'skip', 'steer', runId);
      expect((await web.getSession(id)).inputReceipts?.find(item => item.inputId === 'skip')?.mode).toBe('steer');
      await remote.changeInput(id, 'skip', 'cancel', runId);
      expect((await web.getSession(id)).inputReceipts?.find(item => item.inputId === 'skip')?.delivery).toBe('cancelled');
      await remote.abort(id);
      await until(() => !f.handle.runtime.getSession(id).isRunning);
      f.control.mode = 'finish';
      await web.prompt(id, 'Approved scope', { commandId: 'web-done', expectedRuntimeIncarnation });
      await until(() => !f.handle.runtime.getSession(id).isRunning);
      const [plain] = await remote.forkPreviews(id);
      expect(plain.prompt).toBe('Approved scope');
      expect(plain.productRevision).toBeUndefined();
      const child = await remote.forkAt(id, plain);
      expect(await remote.forkAt(id, plain)).toBe(child);
      expect((await web.getSession(child)).usage).toBeUndefined();
      const { project } = await f.request('createProject', { body: { commandId: 'cross', title: 'Cross', workspacePath: f.root } });
      await f.request('registerProductSession', { params: { id: project.projectId }, body: {
        commandId: 'register', sessionId: id, title: 'Cross', expectedProjectRevision: project.revision,
      } });
      const [preview] = await remote.forkPreviews(id);
      expect(preview.productRevision).toBeDefined();
      await f.request('forkRuntimeAt', { params: { id }, body: { commandId: 'other', point: preview.point }, key: 'other-key', status: 403 });
      await f.request('forkRuntimeAt', { params: { id }, body: { commandId: 'bypass', point: preview.point }, status: 409 });
      await expect(remote.forkAt(id, { ...preview, productRevision: preview.productRevision! + 1 })).rejects.toMatchObject({ status: 409 });
      const fork = await remote.forkAt(id, preview);
      expect(await remote.forkAt(id, preview)).toBe(fork);
      expect((await web.getSession(fork)).projectionAsOfSequence).toBe(preview.point.throughSequence);
      expect((await web.getSession(fork)).pendingRequests).toEqual([]);
      expect((await f.request('getProductSession', { params: { id: fork } })).session.projectId).toBe(project.projectId);
    } finally { await remote.close(); await f.close(); }
  }, 20_000);

  test('both clients perform the management lifecycle over real sockets with owner ACL and exact-content trust', async () => {
    const f = await fixture();
    const web = new CortxApiClient('user-key', f.url);
    const remote = new RemoteRuntimeClient({ baseUrl: f.url, apiKey: 'user-key' });
    const admin = new CortxApiClient('admin-key', f.url);
    try {
      await admin.installAgentPlugin({ path: f.source, id: 'admin-owned' });
      for (const [index, client] of [web, remote].entries()) {
        const id = `lifecycle-${index}`;
        const installed = await client.installAgentPlugin({ path: f.source, id });
        assertSchema('PluginInstalled', { plugin: installed });
        expect(JSON.stringify(installed)).not.toContain(f.root);
        expect(installed.trusted).toBe(false);
        await expect(client.manageAgentPlugin('admin-owned', { enabled: false })).rejects.toMatchObject({ status: 403 });
        await expect(client.updateAgentPlugin('admin-owned')).rejects.toMatchObject({ status: 403 });
        await expect(client.uninstallAgentPlugin('admin-owned')).rejects.toMatchObject({ status: 403 });
        const changed = await client.manageAgentPlugin(id, { selection: ['ops:agent:inspect'], enabled: false });
        assertSchema('PluginInstalled', { plugin: changed });
        await expect(client.launchAgent({ plugin: id, agent: 'inspect', prompt: 'read' })).rejects.toMatchObject({ status: 400 });
        await client.manageAgentPlugin(id, { enabled: true, trust: { fingerprint: installed.fingerprint!, granted: true } });
        expect((await client.listAgentPlugins()).find((entry) => entry.id === id)?.trusted).toBe(true);
        await writeFile(join(f.source, 'commands/review.md'), `Updated ${index}`);
        const updated = await client.updateAgentPlugin(id);
        assertSchema('PluginInstalled', { plugin: updated });
        expect(updated.creatorPrincipalId).toBe('user');
        expect(updated.fingerprint).not.toBe(installed.fingerprint);
        expect(updated.trusted).toBe(false);
        await expect(client.manageAgentPlugin(id, { trust: { fingerprint: installed.fingerprint!, granted: true } })).rejects.toMatchObject({ status: 409 });
        assertSchema('PluginUninstalled', await client.uninstallAgentPlugin(id));
        expect((await client.listAgentPlugins()).some((entry) => entry.id === id)).toBe(false);
      }
      await f.request('installAgentPlugin', { body: { git: { url: 'https://example.invalid/plugin' } }, status: 403 });
      await f.request('installAgentPlugin', { body: { git: { url: 'https://user:DO_NOT_EXPOSE@example.invalid/plugin' } }, key: 'admin-key', status: 400 });
      await f.request('createSession', { body: { workingDirectory: f.root, plugins: [f.source] }, status: 400 });
    } finally { await remote.close(); await f.close(); }
  }, 20_000);

  test('Hook format semantics and unsupported diagnostics survive real HTTP and both clients without executing commands', async () => {
    for (const format of ['codex', 'claude'] as const) {
      const f = await fixture();
      const web = new CortxApiClient('user-key', f.url);
      const remote = new RemoteRuntimeClient({ baseUrl: f.url, apiKey: 'user-key' });
      try {
        await rm(join(f.source, 'plugin.json'));
        await mkdir(join(f.source, `.${format}-plugin`));
        await mkdir(join(f.source, 'hooks'));
        const marker = join(f.root, 'MUST_NOT_EXIST');
        const defaults = {
          Stop: [{ hooks: [{ type: 'command', command: `touch '${marker}' # private-command-default` }] }],
        };
        const explicit = {
          PreToolUse: [
            { hooks: [{ type: 'command', command: `touch '${marker}' # private-command-explicit`, once: true }] },
          ],
        };
        const manifest = join(f.source, `.${format}-plugin/plugin.json`);
        await writeFile(
          manifest,
          JSON.stringify({ name: 'ops', hooks: format === 'codex' ? { hooks: explicit } : explicit }),
        );
        await writeFile(join(f.source, 'hooks/hooks.json'), JSON.stringify({ hooks: defaults }));
        for (const [index, client] of [web, remote].entries()) {
          const id = `hooks-${format}-${index}`;
          const installed = await client.installAgentPlugin({ path: f.source, id });
          assertSchema('PluginInstalled', { plugin: installed });
          const hooks = installed.resources.filter((resource) => resource.kind === 'hook');
          expect(hooks).toHaveLength(format === 'codex' ? 1 : 2);
          expect(installed.diagnostics.some((diagnostic) => diagnostic.code === 'unsupported_hook_control')).toBe(true);
          expect(JSON.stringify(installed)).not.toContain('private-command');
          expect(JSON.stringify(installed)).not.toContain(f.root);
          expect(installed.trusted).toBe(false);
          const selected = await client.manageAgentPlugin(id, {
            selection: [hooks[0]!.id],
            trust: { fingerprint: installed.fingerprint!, granted: true },
          });
          assertSchema('PluginInstalled', { plugin: selected });
          expect(selected.trusted).toBe(true);
          expect(selected.selection).toEqual([hooks[0]!.id]);
          const catalog = await client.listAgentPlugins();
          assertSchema('PluginCatalog', { plugins: catalog });
          expect(catalog.find((entry) => entry.id === id)?.diagnostics).toEqual(installed.diagnostics);
          expect(await readFile(marker).catch(() => null)).toBeNull();
          await writeFile(manifest, JSON.stringify({ name: 'ops', hooks: [] }));
          // Remove defaults too, so either format loses the selected resource.
          await writeFile(join(f.source, 'hooks/hooks.json'), JSON.stringify({ hooks: {} }));
          await f.request('updateAgentPlugin', { params: { id }, body: {}, status: 409 });
          await client.manageAgentPlugin(id, { selection: [] });
          const updated = await client.updateAgentPlugin(id);
          assertSchema('PluginInstalled', { plugin: updated });
          expect(updated.trusted).toBe(false);
          expect(updated.resources.filter((resource) => resource.kind === 'hook')).toHaveLength(0);
          await client.uninstallAgentPlugin(id);
          await writeFile(
            manifest,
            JSON.stringify({ name: 'ops', hooks: format === 'codex' ? { hooks: explicit } : explicit }),
          );
          await writeFile(join(f.source, 'hooks/hooks.json'), JSON.stringify({ hooks: defaults }));
        }
        await writeFile(
          manifest,
          JSON.stringify({
            name: 'ops',
            hooks:
              format === 'codex'
                ? { hooks: { Stop: [{ hooks: [{ type: 'command' }] }] } }
                : { Stop: [{ hooks: [{ type: 'command' }] }] },
          }),
        );
        const error = await f.request('installAgentPlugin', { body: { path: f.source }, status: 400 });
        expect(JSON.stringify(error)).not.toContain('private-command');
        expect(await readFile(marker).catch(() => null)).toBeNull();
      } finally {
        await remote.close();
        await f.close();
      }
    }
  }, 20_000);

  test('real error envelopes and both network clients conform without legacy endpoints or resource leakage', async () => {
    const f = await fixture();
    const remote = new RemoteRuntimeClient({ baseUrl: f.url, apiKey: 'user-key' });
    try {
      for (const operation of RESOURCE_HTTP_OPERATIONS) await f.request(operation.operationId, { key: 'invalid-key', status: 401 });
      await f.request('listAgents', { query: '?token=forbidden', status: 400 });
      // Exercise the trusted transport boundary without treating a client header as an address.
      f.control.remoteAddress = '203.0.113.4';
      await f.request('listAgents', { status: 403 });
      f.control.remoteAddress = '127.0.0.1';
      await f.request('createSession', { body: { system: 'x'.repeat(5000) }, status: 413 });
      await f.request('installAgentPlugin', { body: {}, status: 400 });
      await f.request('installAgentPlugin', { body: { path: f.source, id: 'malformed-update' }, key: 'admin-key' });
      for (const body of [{ path: 123 }, { path: null }, { git: {} }, { git: null }, { git: { url: 123 } }]) {
        await f.request('updateAgentPlugin', { params: { id: 'malformed-update' }, body, key: 'admin-key', status: 400 });
      }
      await f.request('createSession', { body: { workingDirectory: f.root, tools: [] }, status: 400 });
      await f.request('createSession', { body: { workingDirectory: f.root, skillPacks: [] }, status: 400 });
      await f.request('createSession', { body: { workingDirectory: f.root, capabilities: { subAgents: true } }, status: 403 });
      await f.request('getSession', { params: { id: 'absent' }, status: 404 });
      const { sessionId } = await f.request('createSession', { body: { workingDirectory: f.root } });
      const params = { id: sessionId };
      const headers = { 'Idempotency-Key': 'header-command', 'If-Runtime-Incarnation': f.handle.runtime.runtimeIncarnation };
      await f.request('promptSession', { params, body: { message: 'Exactly once' }, headers });
      await until(() => !f.handle.runtime.getSession(sessionId).isRunning);
      const events = await f.store.listEventEnvelopes(sessionId);
      await f.request('promptSession', { params, body: { message: 'Exactly once' }, headers });
      expect(await f.store.listEventEnvelopes(sessionId)).toEqual(events);
      await f.request('promptSession', { params, body: { message: 'Different payload' }, headers, status: 409 });
      await f.request('promptSession', { params, body: { message: 'Wrong incarnation' }, headers: { 'If-Runtime-Incarnation': 'stale' }, status: 409 });
      await f.request('resumeSession', { params: { id: sessionId }, body: {}, status: 409 });
      await f.request('answerSession', { params: { id: sessionId }, body: { toolCallId: 'absent', response: 'yes' }, status: 400 });
      const web = new CortxApiClient('user-key', f.url);
      for (const client of [web, remote]) {
        assertSchema('PluginInstalled', { plugin: await client.installAgentPlugin({ path: f.source, id: 'client-install' }) });
        assertSchema('PluginCatalog', { plugins: await client.listAgentPlugins() });
        const agents = await client.listAgents();
        assertSchema('AgentCatalog', { agents });
        const session = await client.launchAgent({ plugin: 'client-install', agent: agents[0].id, prompt: 'Read the incident', session: { workingDirectory: f.root } });
        assertSchema('SessionCreated', { sessionId: session.id, session });
        expect(session.agent).toBe('ops:agent:inspect');
      }
      await rm(join(f.source, 'plugin.json'));
      const unavailable = await f.request('listAgentPlugins');
      expect(unavailable.plugins[0].status).toBe('available'); // Sources no longer control installed snapshots.
      await f.request('launchAgent', { body: { plugin: 'client-install', agent: 'inspect', prompt: 'Read', session: { workingDirectory: f.root } } });
      for (const path of ['/agent-specs', '/skill-packs']) {
        expect((await fetch(`${f.url}${path}`, { headers: { Authorization: 'Bearer user-key' } })).status).toBe(404);
      }
      const validate = validator.getSchema(`${schemaId}#/components/schemas/SessionCreated`)!;
      expect(validate({ sessionId: 123, session: {} })).toBe(false);
    } finally { await remote.close(); await f.close(); }
  }, 20_000);
});
