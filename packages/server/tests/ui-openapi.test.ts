import { beforeAll, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Ajv2020 from 'ajv/dist/2020.js';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { ProjectDomain, ProductDomainService, MemoryProductDomainRepository } from '@cortx-ai/runtime';
import type { AgentLanguageClient, InteractionInput, InteractionResult, Tool } from '@cortx-ai/sdk';
import { createServerRuntime } from '../src/server.js';
import { authorizeWebExtensionAssets } from '../src/web-extension-host.js';
import { generateUiOpenApi } from '../../../scripts/generate-ui-openapi.js';
import { CortxApiClient } from '../../client/src/session/api-client.js';
import { SessionController } from '../../client/src/session/controller.js';
import { FetchSseTransport } from '../../client/src/session/sse-transport.js';

let api: ReturnType<typeof generateUiOpenApi>;
let schemas: Ajv2020;
beforeAll(() => {
  api = generateUiOpenApi();
  schemas = new Ajv2020({ strict: false, allErrors: true });
  schemas.addSchema({ $id: 'https://fixture.test/ui', components: api.components });
});
function conforms(name: string, value: unknown) {
  const validate = schemas.getSchema(`https://fixture.test/ui#/components/schemas/${name}`)!;
  expect(validate).toBeDefined();
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}
async function conformsResponse(path: string, method: string, response: Response, status: number) {
  expect(response.status).toBe(status);
  const content = api.paths[path][method].responses[status]?.content as { 'application/json': { schema: { $ref: string } } };
  expect(content?.['application/json']).toBeDefined();
  const schema = content['application/json'].schema.$ref.replace('#/', 'https://fixture.test/ui#/');
  const value = await response.json();
  const validate = schemas.getSchema(schema)!;
  expect(validate(value), JSON.stringify({ schema, value, errors: validate.errors })).toBe(true);
  return value;
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

test('generated UI contracts reject mixed legacy/typed answer modes and describe binary assets plus generation headers', () => {
  conforms('AnswerInput', { requestId: 'one', answer: { status: 'answered', value: true }, commandId: 'cmd' });
  conforms('AnswerInput', { toolCallId: 'one', response: 'yes', expectedRequest: { requestId: 'one', kind: 'question', prompt: 'Continue?', runId: 1, runtimeIncarnation: 'runtime', createdAt: 1 } });
  const validate = schemas.getSchema('https://fixture.test/ui#/components/schemas/AnswerInput')!;
  expect(validate({ toolCallId: 'one', response: 'yes' })).toBe(false);
  expect(validate({ requestId: 'one', answer: { status: 'cancelled' }, toolCallId: 'one', response: 'yes' })).toBe(false);
  expect(validate({ requestId: 'one', answer: { status: 'answered', value: {} } })).toBe(false);
  expect(api.paths['/api/plugins/actions'].post.parameters.filter(item => item.in === 'header').map(item => item.name)).toEqual(['X-Cortx-UI-Contribution', 'X-Cortx-UI-Generation']);
  const asset = api.paths['/projects/{id}/ui/assets/{owner}/{contribution}/{generation}/{asset}/{digest}'].get;
  expect(asset.responses[200].content).toHaveProperty('text/javascript');
  expect(asset.responses[410]).toBeDefined();
});

test('source-generated directory schemas distinguish bounded suppressed declarations from visible items', () => {
  const extension = { owner: 'one', contributionId: 'web', generation: 1, entry: 'main', assets: [],
    items: [{ id: 'panel', title: 'Panel', kind: 'panel', scope: 'application' }] };
  const directory = (suppressedItemIds?: unknown) => ({ extensions: [{ ...extension, ...(suppressedItemIds === undefined ? {} : { suppressedItemIds }) }], commands: [], diagnostics: [] });
  conforms('Directory', directory());
  conforms('Directory', directory(['report', 'message']));
  const validate = schemas.getSchema('https://fixture.test/ui#/components/schemas/Directory')!;
  for (const invalid of [null, 'report', [1], ['report', 'report'], Array.from({ length: 101 }, (_, index) => `item${index}`)]) expect(validate(directory(invalid))).toBe(false);
});

test('real socket directory, command, configure, SSE and immediate activate→send finite answers conform to source schemas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-contract-'));
  const assets = join(root, 'assets'); await mkdir(assets);
  await writeFile(join(assets, 'main.js'), 'export function activate() {}');
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ui-contract', root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('ui-contract') }) });
  let calls = 0;
  await project.register({ manifest: { manifestVersion: 1, id: 'contract', name: 'Contract', version: '1', runtime: { main: 'inline' }, config: { fields: [{ name: 'enabled', type: 'boolean', default: false }] }, contributes: { 'web.extension': [{ id: 'web', executable: true }], 'runtime.command': [{ id: 'command', executable: true }] } },
    setup(ctx) {
      ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: [] }) });
      ctx.bind({ type: 'runtime.command', id: 'command', factory: () => ({ name: '/contract', description: 'Contract command', handler() { calls++; } }) });
    },
  });
  const grant = await authorizeWebExtensionAssets(project, 'contract/web', { root: assets, files: [{ id: 'main', file: 'main.js', mediaType: 'text/javascript' }] });
  const language: AgentLanguageClient = { async *stream(request) {
    const done = request.messages.at(-1)?.role === 'tool';
    if (!done) { yield { type: 'tool-input-start', id: 'ask-call', toolName: 'ask' }; yield { type: 'tool-input-delta', id: 'ask-call', delta: '{}' }; yield { type: 'tool-input-end', id: 'ask-call' }; }
    yield { type: 'finish', finishReason: done ? 'stop' : 'tool-calls', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } };
  } };
  const handle = createServerRuntime({ apiKey: 'contract-key', projectDomain: project, language: language as unknown as Parameters<typeof createServerRuntime>[0]['language'], model: 'fixture', toolMode: 'none', workspaceProviderRequired: false, defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], automationSchedulerIntervalMs: false,
    productDomainService: new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] }), webExtensionAssets: [grant] });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 255, fetch: request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
  const baseUrl = `http://127.0.0.1:${socket.port}`;
  const request = (path: string, body?: unknown, headers?: Record<string, string>) => fetch(`${baseUrl}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer contract-key', 'Content-Type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const client = new CortxApiClient('contract-key', baseUrl, Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/answer')) conforms('AnswerInput', JSON.parse(String(init?.body)));
    const response = await fetch(input, init);
    if (String(input).endsWith('/answer') && response.ok) conforms('SessionCommand', await response.clone().json());
    return response;
  }, { preconnect: fetch.preconnect }));
  let eventStreams = 0;
  const controller = new SessionController({ api: client, transport: new FetchSseTransport('contract-key', baseUrl, async (input, init) => {
    if (String(input).includes('/events?')) { eventStreams++; await Bun.sleep(30); }
    return fetch(input, init);
  }), createInitialSession: false });
  try {
    const created = await (await request('/projects', { commandId: 'create-contract', title: 'Contract', workspacePath: root })).json() as { project: { projectId: string } };
    const path = `/projects/${created.project.projectId}/ui`;
    const directory = await (await request(path)).json() as import('@cortx-ai/sdk').UiDirectory; conforms('Directory', directory);
    const binary = await request(directory.extensions[0].assets[0].path); expect(binary.status).toBe(200); expect(await binary.text()).toBe('export function activate() {}');
    const command = { reference: 'contract/command', generation: directory.commands[0].generation, args: '' }; conforms('CommandInput', command);
    conforms('CommandResult', await (await request(`${path}/commands`, command)).json()); expect(calls).toBe(1);
    const stream = await request(`${path}/events`); expect(stream.headers.get('Content-Type')).toBe('text/event-stream');
    const reader = stream.body!.getReader(); await reader.read();
    const configure = { type: 'plugin.configure', pluginId: 'contract', configuration: { enabled: true } }; conforms('ConfigureInput', configure);
    const headers = { 'X-Cortx-UI-Contribution': 'contract/web', 'X-Cortx-UI-Generation': String(directory.extensions[0].generation) };
    const configured = await request('/api/plugins/actions', configure, headers); expect(configured.status).toBe(200); conforms('ConfigureResult', await configured.json());
    const chunk = new TextDecoder().decode((await reader.read()).value); const line = chunk.split('\n').find(line => line.startsWith('data: '));
    expect(line).toBeDefined(); conforms('RegistryChange', JSON.parse(line!.slice(6))); await reader.cancel();
    await conformsResponse('/api/plugins/actions', 'post', await request('/api/plugins/actions', configure, headers), 409);
    await conformsResponse('/projects/{id}/ui/assets/{owner}/{contribution}/{generation}/{asset}/{digest}', 'get', await request(directory.extensions[0].assets[0].path), 410);
    await conformsResponse('/projects/{id}/ui/assets/{owner}/{contribution}/{generation}/{asset}/{digest}', 'get', await request(directory.extensions[0].assets[0].path.replace(/\/[a-f0-9]{64}$/, '/bad-digest')), 404);
    await conformsResponse('/projects/{id}/ui/commands', 'post', await request(`${path}/commands`, { reference: null }), 400);
    await conformsResponse('/projects/{id}/ui/commands', 'post', await fetch(`${baseUrl}${path}/commands`, { method: 'POST', headers: { Authorization: 'Bearer contract-key', 'Content-Type': 'application/json' }, body: '{invalid-json' }), 400);
    const subscribe = project.registry.subscribe.bind(project.registry);
    try {
      project.registry.subscribe = async () => { throw new Error('Controlled private failure must be sanitized'); };
      const failed = await conformsResponse('/projects/{id}/ui/events', 'get', await request(`${path}/events`), 500);
      expect(JSON.stringify(failed)).not.toContain('private failure');
    } finally { project.registry.subscribe = subscribe; }
    for (let iteration = 0; iteration < 6; iteration++) {
      let outcome: InteractionResult | undefined;
      const input: InteractionInput = { kind: 'confirm', prompt: `Immediate prompt ${iteration}` };
      const tool: Tool = { name: 'ask', inputSchema: { type: 'object', properties: {} }, execute: async (_input, ctx) => { outcome = await ctx.ui!.interact(input); return { success: true, output: JSON.stringify(outcome) }; } };
      const session = await handle.runtime.createSession({ tools: [tool], approvalMode: 'interactive', capabilities: { approval: false, skills: false, subAgents: false } });
      await controller.activate(session.id); await controller.send('immediate');
      await until(() => Boolean(controller.getSnapshot().agent.pendingRequests?.length));
      const pending = controller.getSnapshot().agent.pendingRequests![0];
      if (iteration === 0) {
        // Production embedding sets idleTimeout above the 15-second heartbeat.
        // Waiting across that heartbeat must not detach/reconnect the host.
        const opened = eventStreams;
        await Bun.sleep(21_000);
        expect(outcome).toBeUndefined();
        expect(eventStreams).toBe(opened);
        expect(handle.runtime.getSession(session.id).pendingRequests?.[0]?.requestId).toBe(pending.requestId);
      }
      await controller.answerInteraction(pending.requestId, { status: 'answered', value: true });
      await until(() => handle.runtime.getSession(session.id).runPhase === 'idle');
      expect(outcome).toEqual({ status: 'answered', value: true });
      expect(handle.runtime.getSession(session.id).pendingRequests).toEqual([]);
    }
  } finally { controller.close(); socket.stop(true); await handle.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
}, 35_000);
