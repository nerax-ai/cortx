import { beforeAll, expect, test } from 'bun:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import {
  ACTION_CAPABILITIES, ChangesDomainService, CortxRuntime, createActor, createWorkspaceBoundary,
  MemoryActionProposalRepository, MemoryArtifactRepository, MemoryProductDomainRepository,
  ProductDomainService, ProjectDomain,
} from '@cortx-ai/runtime';
import type { WorkspaceCapabilityRuntime } from '@cortx-ai/runtime';
import type { PortableActionExecutionReceipt, PortableActionProposal, PortableCommandEnvelope, PortableProject } from '@cortx-ai/sdk';
import type { LanguageClient } from '@synax-ai/core';
import { generateResourceOpenApi, MANAGEMENT_HTTP_OPERATIONS, RESOURCE_HTTP_OPERATIONS, WORKSPACE_HTTP_OPERATIONS, PROCESS_HTTP_OPERATIONS, BROWSER_HTTP_OPERATIONS, WEB_HTTP_OPERATIONS } from '../../../scripts/generate-resource-openapi.js';
import { createServerRuntime } from '../src/server.js';
import { HttpProductTransport } from '../../client/src/http/product-http-transport.js';
import { CortxApiClient } from '../../client/src/session/api-client.js';
import { PLUGIN_ADMIN_ENDPOINT_POLICIES } from '../src/plugin-admin-http.js';
import { PRODUCT_ENDPOINT_POLICIES } from '../src/routes/product-routes.js';
import { CHANGES_ENDPOINT_POLICIES } from '../src/routes/changes-routes.js';
import { ADMIN_ENDPOINT_POLICIES } from '../src/routes/admin-routes.js';
import { CHILD_AGENT_ENDPOINT_POLICIES } from '../src/routes/child-agent-routes.js';

const expectedOperations = [
  'POST /api/plugins/actions', 'GET /api/plugins/snapshot', 'GET /api/plugins/catalog',
  'GET /api/plugins/descriptors', 'GET /api/plugins/lock', 'GET /api/plugins/events',
  'POST /action-proposals/{id}/approve', 'GET /sessions/{id}/review', 'GET /product/projection', 'GET /product/feed',
  'GET /product/sessions/{id}/projection', 'GET /product/sessions/{id}/feed',
  'GET /admin/inventory', 'POST /admin/commands', 'GET /sessions/{id}/agent-context',
] as const;
let api: ReturnType<typeof generateResourceOpenApi>;
let schemas: Ajv2020;
beforeAll(() => {
  api = generateResourceOpenApi();
  schemas = new Ajv2020({ strict: false, allErrors: true });
  schemas.addSchema({ $id: 'https://cortx.test/management', components: api.components });
}, 30_000);

test('the existing resource contract covers all fourteen delivered management and projection operations', () => {
  const key = (operation: { method: string; path: string }) => `${operation.method} ${operation.path.replace(/:(\w+)/g, '{$1}')}`;
  expect(MANAGEMENT_HTTP_OPERATIONS.map(key).sort()).toEqual([...expectedOperations].sort());
  const policies = [...PLUGIN_ADMIN_ENDPOINT_POLICIES, ...PRODUCT_ENDPOINT_POLICIES, ...CHANGES_ENDPOINT_POLICIES, ...ADMIN_ENDPOINT_POLICIES, ...CHILD_AGENT_ENDPOINT_POLICIES];
  for (const operation of MANAGEMENT_HTTP_OPERATIONS) {
    expect(policies.find(policy => policy.method === operation.method && policy.path === operation.path)).toBeDefined();
    expect(api.paths[operation.path.replace(/:(\w+)/g, '{$1}')][operation.method.toLowerCase()].operationId).toBe(operation.operationId);
  }
  const actual = Object.entries(api.paths).flatMap(([path, methods]) => Object.keys(methods).map(method => `${method.toUpperCase()} ${path}`));
  const original = [...RESOURCE_HTTP_OPERATIONS, ...MANAGEMENT_HTTP_OPERATIONS, ...WORKSPACE_HTTP_OPERATIONS, ...PROCESS_HTTP_OPERATIONS, ...BROWSER_HTTP_OPERATIONS];
  expect(original).toHaveLength(55);
  expect(actual.sort()).toEqual([...original, ...WEB_HTTP_OPERATIONS].map(key).sort());
  expect(api.paths['/action-proposals/{id}/approve'].post.parameters.map(parameter => parameter.name)).toEqual(['id']);
  expect(api.paths['/sessions/{id}/review'].get.parameters.map(parameter => parameter.name).sort()).toEqual(
    ['id', 'scope', 'turnId', 'sessionId', 'path', 'base', 'staged', 'contextLines', 'limit'].sort(),
  );
});

function validateRef(ref: string, value: unknown): boolean {
  const validate = schemas.getSchema(ref.replace('#/', 'https://cortx.test/management#/'))!;
  expect(validate, ref).toBeDefined();
  return validate(value) as boolean;
}
function assertRef(ref: string, value: unknown) {
  expect(validateRef(ref, value), JSON.stringify({ ref, value })).toBe(true);
}
function contract(operationId: string) {
  const operation = MANAGEMENT_HTTP_OPERATIONS.find(operation => operation.operationId === operationId)!;
  expect(operation, operationId).toBeDefined();
  return api.paths[operation.path.replace(/:(\w+)/g, '{$1}')][operation.method.toLowerCase()];
}
function assertResponse(operationId: string, status: number, value: unknown) {
  const content = contract(operationId).responses[status]?.content as { 'application/json': { schema: { $ref: string } } };
  expect(content?.['application/json'], `${operationId} ${status}`).toBeDefined();
  assertRef(content['application/json'].schema.$ref, value);
}
async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error('Socket fixture did not settle');
}
function packets(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  return {
    async next(): Promise<{ data: any; id?: string }> {
      for (;;) {
        const boundary = pending.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
          const lines = frame.split('\n');
          const data = lines.find(line => line.startsWith('data:'));
          if (data) return { data: JSON.parse(data.slice(5)), id: lines.find(line => line.startsWith('id:'))?.slice(3).trim() };
        } else {
          const chunk = await reader.read();
          if (chunk.done) throw new Error('Feed ended before a packet');
          pending += decoder.decode(chunk.value, { stream: true }).replaceAll('\r\n', '\n');
        }
      }
    },
    close: () => reader.cancel(),
  };
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-management-contract-')));
  const extension = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'management-contract', root: join(root, 'extensions'), secretsBackend: new MemoryPluginSecretsBackend('contract') }) });
  await extension.start();
  const registerExtension = () => extension.register({ manifest: { manifestVersion: 1, id: 'contract', name: 'Contract', version: '1', runtime: { main: 'inline' }, config: { fields: [{ name: 'enabled', type: 'boolean', default: false }] } }, setup() {} });
  const products = new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] });
  const proposals = new MemoryActionProposalRepository();
  const boundary = await createWorkspaceBoundary({ root });
  const control = { now: 1000, revision: 'revision-1', effects: 0, approvalRequests: 0, ask: false, holdEffect: undefined as (() => Promise<void>) | undefined };
  const mutations: unknown[] = [];
  // Only the workspace capability is controlled: admission, Proposal hashing,
  // repository CAS, approval, execution and receipt replay are production code.
  const capabilities = {
    async gitStatus() { return { revision: control.revision, branch: { head: 'main', oid: 'abc', detached: false, ahead: 0, behind: 0 }, entries: [], provenance: { source: 'git', trust: 'untrusted' } }; },
    async gitBranches() { return { branches: [] }; },
    async gitLog() { return { commits: [] }; },
    async gitDiff() { return { revision: control.revision, files: [] }; },
    async gitMutate(input: { expectedRevision: string; action: string; message?: string }) {
      if (input.expectedRevision !== control.revision) throw Object.assign(new Error('Workspace revision changed'), { code: 'revision_conflict' });
      control.effects++; mutations.push(structuredClone(input));
      await control.holdEffect?.();
      await writeFile(join(root, 'applied-action.json'), JSON.stringify(input));
      control.revision = `revision-${control.effects + 1}`;
      return { action: input.action, revision: control.revision, head: 'def', provenance: { source: 'git', trust: 'untrusted' } };
    },
  };
  const changes = new ChangesDomainService({ products, proposals, artifacts: new MemoryArtifactRepository(), profileId: 'contract-profile', now: () => control.now,
    resolveWorkspace: async ({ actor, commandId, source }) => ({ capabilities: capabilities as unknown as WorkspaceCapabilityRuntime, context: { actor, commandId, boundary, provenance: { source, trust: 'untrusted' } } }),
  });
  const language = { async *stream() {
    if (control.ask) {
      control.ask = false;
      yield { type: 'tool-input-start', id: 'question', toolName: 'question' };
      yield { type: 'tool-input-delta', id: 'question', delta: '{}' };
      yield { type: 'tool-input-end', id: 'question' };
      yield { type: 'finish', finishReason: 'tool-calls' };
    } else yield { type: 'finish', finishReason: 'stop' };
  } } as unknown as LanguageClient;
  const runtime = new CortxRuntime({ projectDomain: extension, commitLog: products.commitLog,
    language, model: 'controlled', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none',
    tools: [{ name: 'question', inputSchema: { type: 'object', properties: {} }, execute: async (_input, context) => ({ success: true, output: await context.askUser!('Confirm ordinary question?') }) }],
    capabilities: { approval: false, subAgents: false, skills: false },
  });
  const actionCapabilities = [ACTION_CAPABILITIES.workspaceRead, ACTION_CAPABILITIES.workspaceWrite, ACTION_CAPABILITIES.childDelegate];
  const handle = createServerRuntime({ apiKey: 'admin-key', apiKeys: [
    { id: 'owner', actorId: 'client-one', key: 'owner-one', allowedWorkspaceRoots: [root], actionCapabilities, pluginGrants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'] },
    { id: 'owner', actorId: 'client-two', key: 'owner-two', allowedWorkspaceRoots: [root], actionCapabilities },
    { id: 'other', key: 'other-key', allowedWorkspaceRoots: [root], actionCapabilities },
  ], projectDomain: extension, runtime: { value: runtime, ownership: 'owned' }, productDomainService: products, changesDomainService: changes, serverProfileId: 'contract-profile',
  language, model: 'controlled', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none', workspaceProviderRequired: false, automationSchedulerIntervalMs: false,
  capabilities: { approval: false, subAgents: false, skills: false }, protocol: { maxRequestBodyBytes: 4096 } });
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 255, fetch: request => {
    if (new URL(request.url).pathname.startsWith('/action-proposals/')) control.approvalRequests++;
    return handle.app.fetch(request, { remoteAddress: '127.0.0.1' });
  } });
  const baseUrl = `http://127.0.0.1:${socket.port}`;
  const successful = new Set<string>();
  const raw = (path: string, body?: unknown, key = 'owner-one', signal?: AbortSignal) => fetch(`${baseUrl}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal });
  const request = async (operationId: string, options: { id?: string; query?: string; body?: unknown; key?: string; status?: number } = {}) => {
    const operation = MANAGEMENT_HTTP_OPERATIONS.find(item => item.operationId === operationId)!;
    const status = options.status ?? 200;
    const body = options.body ?? (operation.method === 'POST' ? {} : undefined);
    if (status < 400 && operation.request) assertRef(contract(operationId).requestBody!.content['application/json'].schema.$ref, body);
    const response = await raw(operation.path.replace(':id', encodeURIComponent(options.id ?? 'missing')) + (options.query ?? ''), body, options.key);
    const value = await response.json();
    expect(response.status, JSON.stringify(value)).toBe(status);
    assertResponse(operationId, status, value);
    if (response.ok) successful.add(operationId);
    return value as any;
  };
  const created = await (await raw('/projects', { commandId: 'create', title: 'Contract project', workspacePath: root })).json() as { project: PortableProject };
  const session = await (await raw('/sessions', {})).json() as { sessionId: string };
  const registration = await raw(`/projects/${created.project.projectId}/sessions`, { commandId: 'register', sessionId: session.sessionId, title: 'Contract session', expectedProjectRevision: created.project.revision, overrides: { allowedModels: ['controlled'], tools: [], skills: [] } });
  expect(registration.status).toBe(201);
  const parent = await registration.json() as { session: { revision: number } };
  const createChild = async () => {
    const response = await raw(`/sessions/${session.sessionId}/children`, { commandId: 'child', expectedRevision: parent.session.revision, title: 'Child', prompt: 'Inspect contract state', delegation: { capabilities: [], models: ['controlled'], tools: [], skills: [], egressDestinations: [], permissionProfile: 'standard' } });
    const value = await response.json() as { result: { runtimeSession: { id: string } } };
    expect(response.status, JSON.stringify(value)).toBe(201);
    return value.result.runtimeSession.id;
  };
  const agent = createActor({ actorId: 'agent', kind: 'agent', principalId: 'owner', authenticated: true, capabilities: actionCapabilities });
  const command = (useCaseId: string, input: PortableCommandEnvelope['input']): PortableCommandEnvelope => ({ kind: 'command', protocolVersion: 1, commandId: crypto.randomUUID(), useCaseId, actor: { principalId: 'owner', delegationChain: [] }, scopes: [{ type: 'project', id: created.project.projectId }, { type: 'session', id: session.sessionId }], expected: { kind: 'runtime-incarnation', value: handle.runtime.runtimeIncarnation }, input });
  const propose = async (message = 'Commit controlled change'): Promise<PortableActionProposal> => {
    try { await changes.executeCommand(command('uc.git.commit', { expectedRevision: control.revision, message }), agent, 'agent-tool'); }
    catch (error) {
      expect(error).toMatchObject({ code: 'action_proposal_required' });
      return (error as { details: { proposal: PortableActionProposal } }).details.proposal;
    }
    throw new Error('Agent commit must require a Proposal');
  };
  const streams: Array<ReturnType<typeof packets>> = [];
  const feed = async (operationId: string, path: string) => {
    const response = await raw(path, undefined, 'owner-one', AbortSignal.timeout(10_000));
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toContain('text/event-stream');
    const stream = packets(response); streams.push(stream);
    const ref = (contract(operationId).responses[200].content as { 'text/event-stream': { 'x-sse-json-packet': { $ref: string } } })['text/event-stream']['x-sse-json-packet'].$ref;
    return { async next() { const packet = await stream.next(); assertRef(ref, packet.data); successful.add(operationId); return packet; }, close: stream.close };
  };
  const clients: HttpProductTransport[] = [];
  const client = (key: string, loseResponse = false) => {
    let remainingLoss = loseResponse;
    const transport = new HttpProductTransport({ baseUrl, apiKey: key, fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (String(input).includes('/action-proposals/')) {
        const body = await response.clone().json(); assertResponse('approveActionProposal', response.status, body);
        if (response.ok) successful.add('approveActionProposal');
        if (remainingLoss && response.ok) { remainingLoss = false; await response.body?.cancel(); throw new TypeError('Controlled connection loss after committed response'); }
      }
      return response;
    }, { preconnect: fetch.preconnect }) });
    clients.push(transport); return transport;
  };
  return { root, handle, baseUrl, raw, request, successful, control, proposals, propose, command, feed, client, mutations, registerExtension, createChild, sessionId: session.sessionId, projectId: created.project.projectId,
    async close() { for (const client of clients) client.close(); await Promise.all(streams.map(stream => stream.close().catch(() => undefined))); await socket.stop(true); await handle.close(); await extension.close(); await rm(root, { recursive: true, force: true }); },
  };
}

test('all fourteen management operations conform over a real socket, including permissions, error families and SSE packets', async () => {
  const f = await fixture();
  try {
    for (const operation of MANAGEMENT_HTTP_OPERATIONS) {
      await f.request(operation.operationId, { key: 'invalid-key', status: operation.path.startsWith('/api/plugins') ? 403 : 401 });
      if (operation.path.startsWith('/api/plugins')) await f.request(operation.operationId, { key: 'other-key', status: 403, body: operation.request ? { type: 'snapshot.get' } : undefined });
    }
    await f.request('getExtensionLock');
    await f.registerExtension();
    // Inline code cannot be exported as a portable installation lock.
    await f.request('getExtensionLock', { status: 500 });
    const snapshot = await f.request('getExtensionSnapshot');
    expect(snapshot).toMatchObject({ ok: true, action: 'snapshot.get' });
    const snapshotContent = contract('getExtensionSnapshot').responses[200].content as { 'application/json': { schema: { $ref: string } } };
    expect(validateRef(snapshotContent['application/json'].schema.$ref, { ...snapshot, data: [] })).toBe(false);
    for (const operationId of ['getExtensionCatalog', 'getExtensionDescriptors']) await f.request(operationId);
    const eventsPromise = f.feed('observeExtensions', `/api/plugins/events?afterCursor=${snapshot.data.watermark}`);
    const mutation = await f.request('manageExtension', { body: { type: 'plugin.configure', pluginId: 'contract', configuration: { enabled: true }, expectedRevision: snapshot.data.desiredRevision } });
    expect(mutation).toMatchObject({ ok: true, action: 'plugin.configure', data: { accepted: true } });
    const events = await eventsPromise;
    expect((await events.next()).data.type).toBe('event'); await events.close();
    const conflict = await f.request('manageExtension', { body: { type: 'plugin.configure', pluginId: 'contract', configuration: { enabled: false }, expectedRevision: snapshot.data.desiredRevision } });
    expect(conflict).toMatchObject({ ok: true, data: { accepted: false } });
    expect(conflict.data.currentRevision).toBeGreaterThan(snapshot.data.desiredRevision);
    expect(validateRef(contract('manageExtension').requestBody!.content['application/json'].schema.$ref, { type: 'plugin.configure', pluginId: 'contract' })).toBe(false);
    await f.request('manageExtension', { body: { type: 'plugin.configure', pluginId: 'contract' }, status: 400 });
    await f.request('manageExtension', { body: { type: 'operation.query', operationId: 'missing' }, status: 404 });
    await f.request('manageExtension', { body: { type: 'plugin.configure', pluginId: 'contract', configuration: { oversized: 'x'.repeat(5000) } }, status: 413 });
    await f.request('observeExtensions', { query: '?afterCursor=-1', status: 400 });
    const baseline = await f.request('getProductProjection');
    expect(baseline.projection.projects).toHaveLength(1);
    expect((await f.request('getProductProjection', { key: 'other-key' })).projection.projects).toEqual([]);
    const session = await f.request('getSessionProjection', { id: f.sessionId });
    expect(session.projection.runtimeSession).not.toHaveProperty('creatorPrincipalId');
    expect(session.projection.runtimeSession).not.toHaveProperty('workingDirectory');
    const childId = await f.createChild();
    const childContext = await f.request('getSessionAgentContext', { id: childId });
    const contextContent = contract('getSessionAgentContext').responses[200].content as { 'application/json': { schema: { $ref: string } } };
    const { policy: _policy, ...withoutPolicy } = childContext.context;
    expect(validateRef(contextContent['application/json'].schema.$ref, { context: withoutPolicy })).toBe(false);
    await f.request('getSessionAgentContext', { id: f.sessionId, status: 400 });
    await f.request('getAdminInventory');
    const admin = await f.request('getAdminInventory', { key: 'admin-key' });
    const adminCommand = { commandId: crypto.randomUUID(), expectedRevision: admin.inventory.revision, action: 'plugin.lifecycle', input: { pluginAction: { type: 'plugin.configure', pluginId: 'contract', configuration: { enabled: false } } } };
    const completed = await f.request('executeAdminCommand', { key: 'admin-key', body: adminCommand });
    expect(completed.result).toMatchObject({ kind: 'completed', operation: { state: 'succeeded' } });
    await f.request('executeAdminCommand', { key: 'other-key', body: { ...adminCommand, commandId: crypto.randomUUID(), expectedRevision: completed.result.inventory.revision }, status: 403 });
    await f.request('executeAdminCommand', { key: 'admin-key', body: { ...adminCommand, commandId: crypto.randomUUID() }, status: 409 });
    await f.request('executeAdminCommand', { key: 'admin-key', body: { ...adminCommand, expectedRevision: 0 }, status: 400 });
    const adminRequestRef = contract('executeAdminCommand').requestBody!.content['application/json'].schema.$ref;
    expect(validateRef(adminRequestRef, { ...adminCommand, expectedRevision: 0 })).toBe(false);
    expect(validateRef(adminRequestRef, { ...adminCommand, action: 'invented.action' })).toBe(false);
    await f.request('getAdminInventory', { query: '?scope=unknown', status: 400 });
    for (const operationId of ['getSessionProjection', 'observeSessionProjection', 'getSessionAgentContext']) {
      await f.request(operationId, { id: f.sessionId, key: 'other-key', status: 403 });
      await f.request(operationId, { id: 'missing', status: 404 });
    }
    // Replay actual commits, not hand-authored frames. SSE id and cursor must agree.
    let validProjectPacket: any;
    for (const [operationId, path] of [['observeProductProjection', '/product/feed'], ['observeSessionProjection', `/product/sessions/${f.sessionId}/feed`]]) {
      const stream = await f.feed(operationId, `${path}?after=${encodeURIComponent(f.handle.runtime.commitLog.initialCursor())}`);
      let commits = 0;
      for (;;) {
        const packet = await stream.next();
        if (packet.data.type === 'replay-complete') break;
        expect(packet.data.type).toBe('projection-commit');
        expect(packet.id).toBe(packet.data.cursor); expect(packet.data.commit).not.toHaveProperty('principalId'); commits++;
        if (packet.data.commit.aggregateType === 'project') validProjectPacket = packet.data;
      }
      expect(commits).toBeGreaterThan(0); await stream.close();
      const reset = await f.feed(operationId, `${path}?after=invalid-cursor`);
      expect((await reset.next()).data).toMatchObject({ type: 'reset-required', reason: 'cursor-expired' }); await reset.close();
    }
    const proposal = await f.propose();
    const review = await f.request('getSessionReview', { id: f.sessionId, query: '?scope=session' });
    expect(review.approvals[0]).toMatchObject({ proposalId: proposal.proposalId, actionHash: proposal.actionHash, parameters: proposal.parameters, proposedBy: proposal.proposedBy, expiresAt: proposal.expiresAt });
    const reviewRef = (contract('getSessionReview').responses[200].content as { 'application/json': { schema: { $ref: string } } })['application/json'].schema.$ref;
    const { parameters: _parameters, ...incomplete } = review.approvals[0];
    expect(validateRef(reviewRef, { ...review, approvals: [incomplete] })).toBe(false);
    await f.request('getSessionReview', { id: f.sessionId, key: 'other-key', status: 403 });
    const receipt = await f.request('approveActionProposal', { id: proposal.proposalId, body: { expectedActionHash: proposal.actionHash } });
    expect(receipt.actionHash).toBe(proposal.actionHash); expect(f.control.effects).toBe(1);
    await f.request('approveActionProposal', { id: proposal.proposalId, body: {}, status: 400 });
    expect(validateRef(contract('approveActionProposal').requestBody!.content['application/json'].schema.$ref, { expectedActionHash: ' ' })).toBe(false);
    expect([...f.successful].sort()).toEqual(MANAGEMENT_HTTP_OPERATIONS.map(operation => operation.operationId).sort());
    const receiptRef = (contract('approveActionProposal').responses[200].content as { 'application/json': { schema: { $ref: string } } })['application/json'].schema.$ref;
    const { actionHash: _hash, ...invalidReceipt } = receipt;
    expect(validateRef(receiptRef, invalidReceipt)).toBe(false);
    const packetRef = (contract('observeProductProjection').responses[200].content as { 'text/event-stream': { 'x-sse-json-packet': { $ref: string } } })['text/event-stream']['x-sse-json-packet'].$ref;
    expect(validProjectPacket).toBeDefined();
    expect(validateRef(packetRef, { ...validProjectPacket, commit: { ...validProjectPacket.commit, payload: {} } })).toBe(false);
  } finally { await f.close(); }
}, 20_000);

test('Admin commands reject malformed input as typed 400 and accept header-only command identity', async () => {
  const f = await fixture();
  try {
    const current = await f.request('getAdminInventory', { key: 'admin-key' });
    const command = { expectedRevision: current.inventory.revision, action: 'setting.set', input: { section: 'language', key: 'locale', scope: { type: 'global' }, value: 'en-US' } };
    const requestRef = contract('executeAdminCommand').requestBody!.content['application/json'].schema.$ref;
    for (const commandId of ['bad id', '../bad', ' ']) {
      expect(validateRef(requestRef, { ...command, commandId })).toBe(false);
      await f.request('executeAdminCommand', { key: 'admin-key', body: { ...command, commandId }, status: 400 });
    }
    for (const body of ['{invalid json', JSON.stringify(command), JSON.stringify({ ...command, commandId: ' ' }), JSON.stringify({ ...command, commandId: 23 })]) {
      const response = await fetch(`${f.baseUrl}/admin/commands`, { method: 'POST', headers: { Authorization: 'Bearer admin-key', 'Content-Type': 'application/json' }, body });
      const value = await response.json();
      expect(response.status).toBe(400);
      assertResponse('executeAdminCommand', response.status, value);
      expect(value).toMatchObject({ error: { code: 'invalid_request' } });
    }
    assertRef(requestRef, command);
    assertRef(requestRef, { ...command, commandId: ' padded-id ' });
    const response = await fetch(`${f.baseUrl}/admin/commands`, { method: 'POST', headers: { Authorization: 'Bearer admin-key', 'Content-Type': 'application/json', 'Idempotency-Key': 'header-only-admin-command' }, body: JSON.stringify(command) });
    const value = await response.json();
    expect(response.status).toBe(200);
    assertResponse('executeAdminCommand', response.status, value);
    expect(value).toMatchObject({ result: { kind: 'completed' } });
  } finally { await f.close(); }
});

test('two real HttpProductTransport clients cannot replay or launder Proposal authority, including a lost response and cancelled ordinary question', async () => {
  const f = await fixture();
  try {
    const first = f.client('owner-one', true), second = f.client('owner-two'), other = f.client('other-key');
    const approve = (proposal: PortableActionProposal, hash = proposal.actionHash) => f.command('uc.git.proposal.approve', { proposalId: proposal.proposalId, expectedActionHash: hash });
    const proposal = await f.propose('One physical effect');
    // Hold only the physical effect so the second client really overlaps execution.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.control.holdEffect = () => held;
    const one = first.command<PortableActionExecutionReceipt>(approve(proposal));
    await until(() => f.control.effects === 1);
    const two = second.command<PortableActionExecutionReceipt>(approve(proposal));
    await until(() => f.control.approvalRequests === 2);
    release(); f.control.holdEffect = undefined;
    const [lost, overlapping] = await Promise.all([one, two]);
    expect(lost).toMatchObject({ ok: false, error: { code: 'client_transport_error' } });
    // A competing request may observe executing and be rejected; retry must use
    // the exact original Proposal, never turn an uncertain response into a new effect.
    if (!overlapping.ok) expect(overlapping.error.code).toBe('invalid_request');
    const replay = await second.command<PortableActionExecutionReceipt>(approve(proposal));
    const retry = await first.command<PortableActionExecutionReceipt>(approve(proposal));
    expect(replay.ok).toBe(true); expect(retry).toEqual(replay); expect(f.control.effects).toBe(1);
    if (overlapping.ok && replay.ok) expect(overlapping.value).toEqual(replay.value);
    expect(JSON.parse(await readFile(join(f.root, 'applied-action.json'), 'utf8'))).toMatchObject({ message: 'One physical effect' });
    expect(await other.command(approve(proposal))).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await second.command(approve(proposal, 'wrong-hash'))).toMatchObject({ ok: false, error: { code: 'revision_conflict' } });
    const changed = await f.propose('Bound parameters');
    const tampered = structuredClone(changed);
    (tampered.parameters as unknown as PortableCommandEnvelope).input = { expectedRevision: f.control.revision, message: 'Unapproved parameters' };
    const stored = await f.proposals.compareAndSwap(changed.proposalId, { revision: changed.revision, state: changed.state }, { ...tampered, revision: changed.revision + 1 });
    expect(stored.applied).toBe(true);
    expect(await second.command(approve(changed))).toMatchObject({ ok: false, error: { code: 'revision_conflict' } });
    const stale = await f.propose('Changed workspace'); f.control.revision = 'changed-outside';
    expect(await second.command(approve(stale))).toMatchObject({ ok: false, error: { code: 'revision_conflict' } });
    const expired = await f.propose('Expired'); f.control.now = expired.expiresAt + 1;
    expect(await second.command(approve(expired))).toMatchObject({ ok: false, error: { details: { proposalCode: 'proposal_expired' } } });
    const unanswered = await f.propose('Not authorized by ordinary answer');
    const sessionClient = new CortxApiClient('owner-one', f.baseUrl);
    const commandOptions = () => ({ commandId: crypto.randomUUID(), expectedRuntimeIncarnation: f.handle.runtime.runtimeIncarnation });
    const detach = f.handle.runtime.attachInteractionHost(f.sessionId);
    try {
      f.control.ask = true;
      await sessionClient.prompt(f.sessionId, 'Ask a question', commandOptions());
      await until(() => Boolean(f.handle.runtime.getSession(f.sessionId).pendingInteraction));
      const question = f.handle.runtime.getSession(f.sessionId).pendingInteraction!;
      await sessionClient.answer(f.sessionId, question.requestId, 'yes', commandOptions(), question);
      await until(() => !f.handle.runtime.getSession(f.sessionId).isRunning);
      expect((await f.proposals.get(unanswered.proposalId))?.state).toBe('proposed');
      await expect(sessionClient.answer(f.sessionId, unanswered.proposalId, 'yes', commandOptions(), question)).rejects.toMatchObject({ status: 409 });
      f.control.ask = true;
      await sessionClient.prompt(f.sessionId, 'Cancel this question', commandOptions());
      await until(() => Boolean(f.handle.runtime.getSession(f.sessionId).pendingInteraction));
      const late = f.handle.runtime.getSession(f.sessionId).pendingInteraction!;
      await sessionClient.abort(f.sessionId, commandOptions());
      await expect(sessionClient.answer(f.sessionId, late.requestId, 'yes', commandOptions(), late)).rejects.toMatchObject({ status: 409 });
      expect((await f.proposals.get(unanswered.proposalId))?.state).toBe('proposed');
      expect(f.control.effects).toBe(1);
    } finally { detach(); }
  } finally { await f.close(); }
}, 20_000);
