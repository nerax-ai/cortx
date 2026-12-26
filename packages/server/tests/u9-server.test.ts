import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import {
  MemoryProductDomainRepository,
  ProductDomainService,
  ProjectDomain,
  createActor,
  type BrowserPreviewDomainService,
  type ChangesDomainService,
  type ProcessDomainService,
  type WorkbenchDomainService,
} from '@cortx-ai/runtime';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server';
import type { ServerConfig } from '../src/types';

describe('U9 process and browser Server routes', () => {
  let root: string;
  let workspace: string;
  let projectDomain: ProjectDomain;
  let products: ProductDomainService;
  let processService: RecordingProcessService;
  let browserService: RecordingBrowserService;
  let handle: ServerRuntimeHandle;
  let websocketTargets: string[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cortx-u9-server-'));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    projectDomain = new ProjectDomain({
      domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: `u9-server:${crypto.randomUUID()}`, root, secretsBackend: new MemoryPluginSecretsBackend('u9-server') }),
    });
    await projectDomain.start();
    products = new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root], createId: () => 'project-1' });
    const owner = createActor({ actorId: 'owner', principalId: 'principal-a', kind: 'human', authenticated: true, capabilities: [] });
    const project = await products.createProject({ actor: owner, commandId: 'seed-p', profileId: 'profile-1', runtimeDomainId: projectDomain.runtimeDomainId, workspacePath: workspace, title: 'Cortx' });
    await products.registerSession({
      actor: owner,
      commandId: 'seed-session',
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: { sessionId: 'session-1', ownerPrincipalId: owner.principalId, profileId: project.profileId, workingDirectory: workspace },
      title: 'U9',
    });
    processService = new RecordingProcessService();
    browserService = new RecordingBrowserService();
    websocketTargets = [];
    handle = createServerRuntime(config());
  });

  afterEach(async () => {
    await handle.close();
    await projectDomain.close();
    await rm(root, { recursive: true, force: true });
  });

  test('rejects invalid dedicated preview origins before composing the Server', async () => {
    for (const browserPreviewOrigin of [
      'ftp://preview.localhost', 'ws://preview.localhost',
      'http://preview.localhost.evil.test', 'http://sub.preview.localhost',
      'http://example.test', 'http://localhost', 'http://127.0.0.1',
      'https://user:secret@preview.example.test', 'https://preview.example.test/app',
    ]) {
      let unexpected: ServerRuntimeHandle | undefined;
      let readRuntime = false;
      try {
        expect(() => { unexpected = createServerRuntime({ ...config(), browserPreviewOrigin, get runtime() { readRuntime = true; return undefined; } }); }).toThrow(/browserPreviewOrigin/);
        expect(readRuntime).toBe(false);
      } finally { await unexpected?.close(); }
    }
  });

  test('maps terminal/jobs lifecycle routes onto canonical typed Process use cases', async () => {
    const calls: Array<[string, string, unknown?]> = [
      ['POST', '/sessions/session-1/processes', { commandId: 'start-1', command: 'bun run dev', mode: 'foreground' }],
      ['GET', '/sessions/session-1/operations?cursor=0&limit=25'],
      ['GET', '/sessions/session-1/operations/operation-1?after=7&generation=2&limit=50'],
      ['POST', '/sessions/session-1/operations/operation-1/background', { commandId: 'bg-1', expectedRevision: 2 }],
      ['POST', '/sessions/session-1/operations/operation-1/input', { commandId: 'input-1', expectedRevision: 3, input: 'q' }],
      ['POST', '/sessions/session-1/operations/operation-1/cancel', { commandId: 'cancel-1', expectedRevision: 4 }],
      ['POST', '/sessions/session-1/operations/operation-1/retry', { commandId: 'retry-1', expectedRevision: 5 }],
    ];
    for (const [method, path, body] of calls) {
      const response = await request(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
      expect(response.status).toBe(200);
    }
    expect(processService.calls.map((call) => call.useCaseId)).toEqual([
      'uc.process.start', 'uc.process.list', 'uc.process.read', 'uc.process.background', 'uc.process.input', 'uc.process.cancel', 'uc.process.retry',
    ]);
    expect(processService.calls[0]).toMatchObject({
      commandId: 'start-1',
      actor: { principalId: 'principal-a', capabilities: expect.arrayContaining(['workspace.read', 'process.spawn', 'process.signal', 'network.read']) },
      scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1' }],
      input: { command: 'bun run dev', mode: 'foreground' },
    });
    expect(processService.calls[2]).toMatchObject({ input: { after: 7, generation: 2, limit: 50 } });
    expect(processService.calls[5]).toMatchObject({ expected: { kind: 'runtime-incarnation', value: 'process-domain' }, input: { expectedRevision: 4 } });
  });

  test('uses an exact token-scoped sandbox subdomain for arbitrary HTTP and HEAD paths without ambient auth', async () => {
    const created = await request('/sessions/session-1/browser-previews', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'browser-1', operationId: 'operation-1', url: 'http://localhost:4173/' }),
    });
    expect(created.status).toBe(200);
    expect(browserService.creates[0]).toMatchObject({ sessionId: 'session-1', operationId: 'operation-1', profileId: 'profile-1', proxyBaseUrl: 'https://preview.cortx.test' });

    const proxied = await anonymousRequest('https://token-1.preview.cortx.test/assets/app.js?v=7');
    expect(proxied.status).toBe(200);
    expect(await proxied.text()).toBe('<h1>safe</h1>');
    expect(proxied.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(proxied.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(proxied.headers.get('x-cortx-content-trust')).toBe('untrusted');
    expect(proxied.headers.get('cache-control')).toBe('private, no-store');

    const headed = await anonymousRequest('https://token-1.preview.cortx.test/health?ready=1', { method: 'HEAD' });
    expect(headed.status).toBe(200);
    const apiShapedAsset = await anonymousRequest('https://token-1.preview.cortx.test/api/plugins/catalog?asset=1');
    expect(apiShapedAsset.status).toBe(200);
    expect(browserService.fetches).toEqual([
      { previewId: 'token-1', path: '/assets/app.js?v=7', method: 'GET', headers: expect.any(Object) },
      { previewId: 'token-1', path: '/health?ready=1', method: 'HEAD', headers: expect.any(Object) },
      { previewId: 'token-1', path: '/api/plugins/catalog?asset=1', method: 'GET', headers: expect.any(Object) },
    ]);

    const wrongOrigin = await anonymousRequest('https://preview.cortx.test/assets/app.js?v=7');
    expect(wrongOrigin.status).toBe(401);
    const suffixAttack = await anonymousRequest('https://token-1.preview.cortx.test.evil.test/assets/app.js?v=7');
    expect(suffixAttack.status).toBe(401);
    const scopedPost = await anonymousRequest('https://token-1.preview.cortx.test/sessions/session-1/trash', { method: 'POST' });
    expect(scopedPost.status).toBe(401);
    expect(browserService.fetches).toHaveLength(3);
  });

  test('upgrades live-reload WebSockets through the scoped fixed-endpoint bridge', async () => {
    let upgradedData: unknown;
    const upgraded = await handle.handleWebSocketUpgrade(new Request(
      'https://token-1.preview.cortx.test/hmr?transport=websocket',
      { headers: { Upgrade: 'websocket' } },
    ), {
      upgrade(_request, options) { upgradedData = options.data; return true; },
    });
    expect(upgraded).toBe(true);
    expect(browserService.websockets).toEqual([{ previewId: 'token-1', path: '/hmr?transport=websocket' }]);
    expect(websocketTargets).toEqual(['ws://127.0.0.1:4173/hmr']);
    expect(upgradedData).toBeDefined();
    expect(await handle.handleWebSocketUpgrade(new Request(
      'https://token-1.preview.cortx.test.evil.test/hmr?transport=websocket',
      { headers: { Upgrade: 'websocket' } },
    ), { upgrade() { return true; } })).toBe(false);
  });

  test('applies Session process lifecycle policy before trashing and closes both preview socket directions', async () => {
    const trashed = await request('/product/sessions/session-1/trash', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'trash-1', expectedRevision: 1, processPolicy: 'detach' }),
    });
    expect(trashed.status).toBe(200);
    expect(processService.policyCalls).toEqual([{
      sessionId: 'session-1', commandId: 'trash-1:process-policy', source: 'http', policy: 'detach',
      actor: expect.objectContaining({ principalId: 'principal-a' }),
    }]);

    let upgradedData: any;
    expect(await handle.handleWebSocketUpgrade(new Request(
      'https://token-1.preview.cortx.test/hmr',
      { headers: { Upgrade: 'websocket' } },
    ), { upgrade(_request, options) { upgradedData = options.data; return true; } })).toBe(true);
    const downstream = { send() {}, closeCalls: 0, close() { this.closeCalls += 1; } };
    handle.websocket.open({ data: upgradedData, send() {}, close() {} });
    upgradedData.downstream = downstream;
    const upstream = browserService.upstreams[0]!;
    await handle.close();
    expect(upstream.closeCalls).toBe(1);
    expect(downstream.closeCalls).toBe(1);
    expect(processService.closed).toBe(true);
  });

  test('rejects a stale Session trash revision before applying its process lifecycle effect', async () => {
    const response = await request('/product/sessions/session-1/trash', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'trash-stale', expectedRevision: 999, processPolicy: 'cancel' }),
    });
    expect(response.status).toBe(409);
    expect(processService.policyCalls).toEqual([]);
  });

  function config(): ServerConfig {
    return {
      apiKey: 'root-key',
      apiKeys: [{ id: 'principal-a', key: 'key-a', allowedWorkspaceRoots: [root], actionCapabilities: ['workspace.read', 'process.spawn', 'process.signal', 'network.read'] }],
      serverProfileId: 'profile-1', projectDomain, productDomainService: products,
      workbenchDomainService: noopService() as WorkbenchDomainService,
      changesDomainService: noopService() as ChangesDomainService,
      processDomainService: processService as unknown as ProcessDomainService,
      browserPreviewDomainService: browserService as unknown as BrowserPreviewDomainService,
      browserPreviewOrigin: 'https://preview.cortx.test',
      browserPreviewWebSocketFactory: (url) => {
        websocketTargets.push(url);
        const socket = new FakeWebSocket();
        browserService.upstreams.push(socket);
        return socket as unknown as WebSocket;
      },
      language: { stream: async function* () {} } as never, model: 'test', defaultWorkingDirectory: root,
      allowedWorkspaceRoots: [root], toolMode: 'none', workspaceProviderRequired: false,
    };
  }

  function request(path: string, init: RequestInit = {}) {
    return handle.app.request(path, { ...init, headers: { Authorization: 'Bearer key-a', ...Object.fromEntries(new Headers(init.headers)) } }, { remoteAddress: '127.0.0.1' });
  }
  function anonymousRequest(path: string, init: RequestInit = {}) {
    return handle.app.request(path, init, { remoteAddress: '127.0.0.1' });
  }
});

class RecordingProcessService {
  calls: any[] = [];
  policyCalls: any[] = [];
  closed = false;
  async executeQuery(envelope: any, actor: any) { this.calls.push({ ...structuredClone(envelope), actor: structuredClone(actor) }); return envelope.useCaseId === 'uc.process.list' ? { operations: [], generation: 1 } : operation(); }
  async executeCommand(envelope: any, actor: any) { this.calls.push({ ...structuredClone(envelope), actor: structuredClone(actor) }); return operation(); }
  async applySessionTrashPolicy(input: any) { this.policyCalls.push(structuredClone(input)); return []; }
  close() { this.closed = true; return Promise.resolve(); }
}
class RecordingBrowserService {
  creates: any[] = [];
  fetches: any[] = [];
  websockets: any[] = [];
  upstreams: FakeWebSocket[] = [];
  async create(input: any) { this.creates.push(structuredClone(input)); return { previewId: 'token-1', proxyUrl: 'https://token-1.preview.cortx.test/' }; }
  async fetchByToken(previewId: string, input: any) {
    this.fetches.push({ previewId, ...structuredClone(input) });
    return { status: 200, headers: { 'content-type': 'text/html', 'content-security-policy': "sandbox allow-scripts; default-src 'self'", 'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff' }, body: new TextEncoder().encode('<h1>safe</h1>'), frameable: true };
  }
  prepareWebSocketByToken(previewId: string, path: string) { this.websockets.push({ previewId, path }); return { url: 'ws://127.0.0.1:4173/hmr', trust: 'untrusted' }; }
  close() {}
}
class FakeWebSocket extends EventTarget {
  readyState = WebSocket.CONNECTING;
  binaryType: BinaryType = 'blob';
  closeCalls = 0;
  send() {}
  close() { this.closeCalls += 1; }
}
function noopService() { return { executeQuery: async () => ({}), executeCommand: async () => ({}), approveProposal: async () => ({}), close: async () => {} } as any; }
function operation() { return { schemaVersion: 1, operation: { schemaVersion: 1, operationId: 'operation-1', kind: 'process', revision: 1, state: 'running', owner: { type: 'session', id: 'session-1' }, createdAt: 1, updatedAt: 1, resultArtifacts: [] }, projectId: 'project-1', sessionId: 'session-1' }; }
