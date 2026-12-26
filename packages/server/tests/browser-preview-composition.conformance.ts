import { beforeAll, expect, test } from 'bun:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import Ajv2020 from 'ajv/dist/2020.js';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { ProjectDomain } from '@cortx-ai/runtime';
import type { PortableBrowserPreviewBinding, PortableProcessOperation } from '@cortx-ai/sdk';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server';
import { generateResourceOpenApi } from '../../../scripts/generate-resource-openapi';
import { HttpProductTransport } from '../../client/src/http/product-http-transport';
import { OperationsController } from '../../client/src/operations/controller';

let api: ReturnType<typeof generateResourceOpenApi>;
const validator = new Ajv2020({ strict: false, allErrors: true });
const schemaId = 'https://cortx.test/browser-preview-contract';
beforeAll(() => {
  api = generateResourceOpenApi();
  validator.addSchema({ $id: schemaId, components: api.components });
}, 30_000);
function assertSchema(name: string, value: unknown) {
  const validate = validator.getSchema(`${schemaId}#/components/schemas/${name}`);
  expect(validate, `Missing generated ${name}`).toBeDefined();
  expect(validate!(value), JSON.stringify(validate!.errors)).toBe(true);
}

// This is the actual default Browser + Process + Workspace composition, not the
// RecordingBrowserService used by the route-adapter tests. All processes/data
// and listeners belong to this fixture; it never uses a user's Cortx server.
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-preview-composition-')));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'preview-server.cjs'), `
    const http = require('node:http');
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, { location: 'http://169.254.169.254/latest' }); return res.end(); }
      if (req.url === '/download') { res.writeHead(200, { 'content-disposition': 'attachment; filename=test.txt' }); return res.end('download'); }
      res.setHeader('content-type', 'application/json');
      res.setHeader('set-cookie', 'upstream=not-for-the-workbench');
      res.end(JSON.stringify({ url: req.url, authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null }));
    });
    server.listen(0, '127.0.0.1', () => console.log('PREVIEW_PORT=' + server.address().port));
  `);
  const projectDomain = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: crypto.randomUUID(), root: join(root, 'extensions'), secretsBackend: new MemoryPluginSecretsBackend('preview-test'),
  }) });
  let handle: ServerRuntimeHandle | undefined;
  let socket: ReturnType<typeof Bun.serve> | undefined;
  const close = async () => {
    try { await socket?.stop(true); }
    finally { try { await handle?.close(); } finally { try { await projectDomain.close(); } finally { await rm(root, { recursive: true, force: true }); } } }
  };
  try {
    const provider = await import(new URL('../../../../cortx-plugins/workspace-tools/dist/index.js', import.meta.url).href);
    await projectDomain.register(provider.default);
    socket = Bun.serve({ hostname: '127.0.0.1', port: 0,
      fetch: request => handle ? handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) : new Response(null, { status: 503 }),
    });
    handle = createServerRuntime({
      port: socket.port, host: '127.0.0.1', apiKey: 'owned-admin-key',
      apiKeys: ['owner', 'other'].map(id => ({ id, key: `${id}-key`, allowedWorkspaceRoots: [workspace],
        actionCapabilities: ['workspace.read', 'process.spawn', 'process.signal', 'network.read'] })),
      projectDomain, language: { async *stream() {} } as never, model: 'controlled', toolMode: 'none',
      defaultWorkingDirectory: workspace, allowedWorkspaceRoots: [workspace],
      productStorageRoot: join(root, 'product'), pluginRegistryPath: join(root, 'agent-plugins.json'),
      automationSchedulerIntervalMs: false,
      // Deliberately omit browserPreviewOrigin and all injected domain services.
    });
    const baseURL = `http://127.0.0.1:${socket.port}`;
    const request = (path: string, body?: unknown, key = 'owner-key') => fetch(baseURL + path, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = async (path: string, body?: unknown) => {
      const response = await request(path, body); const value = await response.json();
      expect(response.ok, JSON.stringify(value)).toBe(true); return value;
    };
    const { project } = await json('/projects', { commandId: crypto.randomUUID(), title: 'Preview', workspacePath: workspace });
    async function session() {
      const { sessionId } = await json('/sessions', { workingDirectory: workspace });
      const current = await json(`/projects/${project.projectId}`);
      await json(`/projects/${project.projectId}/sessions`, { commandId: crypto.randomUUID(), sessionId, title: 'Preview', expectedProjectRevision: current.project.revision });
      return sessionId as string;
    }
    const sessionId = await session();
    // Use this test runner's real executable, not the user's Node/mise shim.
    const interpreter = (await realpath(process.execPath)).replaceAll("'", "'\\''");
    const startInput = {
      commandId: crypto.randomUUID(), command: `'${interpreter}' preview-server.cjs`, mode: 'background',
    };
    assertSchema('ProcessStartInput', startInput);
    const operation: PortableProcessOperation = await json(`/sessions/${sessionId}/processes`, startInput);
    assertSchema('ProcessOperation', operation);
    const deadline = Date.now() + 10000;
    let port: string | undefined;
    while (!port && Date.now() < deadline) {
      const current: PortableProcessOperation = await json(`/sessions/${sessionId}/operations/${operation.operation.operationId}`);
      port = current.output.chunks.map(chunk => chunk.text).join('').match(/PREVIEW_PORT=(\d+)/)?.[1];
      if (current.operation.state === 'failed') throw Error(`Fixture process failed: ${JSON.stringify(current)}`);
      if (!port) await Bun.sleep(20);
    }
    if (!port) throw Error('Owned preview process did not publish a listening port');
    return { close, request, json, session, sessionId, projectId: project.projectId as string, baseURL, operationId: operation.operation.operationId,
      upstream: `http://127.0.0.1:${port}`, port: socket.port! };
  } catch (error) { await close(); throw error; }
}

// Resolve only this owned socket without depending on OS wildcard-localhost DNS.
// The HTTP Host and actual request URL still identify the dedicated token origin.
function proxyRequest(url: URL, port: number, method = 'GET') {
  expect(url.port).toBe(String(port));
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path: url.pathname + url.search, method,
      headers: { host: url.host, authorization: 'Bearer ambient-secret', cookie: 'ambient=secret' } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    request.setTimeout(8000, () => request.destroy(new Error('Owned proxy request timed out')));
    request.on('error', reject); request.end();
  });
}

test('default Server preview origin works over real HTTP with the Session-owned restricted process', async () => {
  const f = await fixture();
  try {
    const body = { commandId: crypto.randomUUID(), operationId: f.operationId, url: f.upstream + '/headers?fixture=1' };
    assertSchema('BrowserPreviewInput', body);
    const response = await f.request(`/sessions/${f.sessionId}/browser-previews`, body);
    const binding = await response.json() as PortableBrowserPreviewBinding;
    expect(response.status, JSON.stringify(binding)).toBe(200);
    assertSchema('BrowserPreviewBinding', binding);
    expect(binding).toMatchObject({ sessionId: f.sessionId, operationId: f.operationId, status: 'ready', frameable: true,
      sandbox: { credentialless: true, allowSameOrigin: false, allowTopNavigation: false, allowDownloads: false } });
    const proxy = new URL(binding.proxyUrl);
    expect(proxy.hostname).toBe(`${binding.previewId}.preview.localhost`);
    expect(proxy.origin).not.toBe(f.upstream);
    const proxied = await proxyRequest(proxy, f.port);
    expect(proxied.status).toBe(200);
    expect(JSON.parse(proxied.body)).toEqual({ url: '/headers?fixture=1', authorization: null, cookie: null });
    expect(proxied.headers['set-cookie']).toBeUndefined();
    expect(proxied.headers['content-security-policy']).toContain('sandbox allow-scripts');
    expect(proxied.headers['x-cortx-content-trust']).toBe('untrusted');
    expect(proxied.headers['cache-control']).toBe('private, no-store');
    // Consume the explicit generated wildcard extension; standard OpenAPI only
    // describes the root operation, not a slash-containing path parameter.
    const contract = api.paths['/'].get as typeof api.paths[string][string] & {
      'x-cortx-preview-proxy': { pathTemplate: string; urlSource: string; preservesQuery: boolean };
    };
    expect(contract['x-cortx-preview-proxy']).toEqual({ pathTemplate: '{+previewPath}', urlSource: 'binding.proxyUrl', preservesQuery: true });
    for (const previewPath of ['/', '/assets/app.js?v=7']) {
      const target = new URL(previewPath, binding.proxyUrl);
      expect(target.origin).toBe(proxy.origin);
      const actual = await proxyRequest(target, f.port);
      expect(actual.status).toBe(200);
      expect(JSON.parse(actual.body).url).toBe(previewPath);
    }
    expect(await proxyRequest(proxy, f.port, 'HEAD')).toMatchObject({ status: 200, body: '' });
    const unknown = new URL(proxy); unknown.hostname = 'unknown.preview.localhost';
    const rejectedToken = await proxyRequest(unknown, f.port);
    expect(rejectedToken.status).toBe(400);
    assertSchema('Error', JSON.parse(rejectedToken.body));
    expect((await proxyRequest(new URL('/redirect', proxy), f.port)).status).toBe(403);
    expect((await proxyRequest(new URL('/download', proxy), f.port)).status).toBe(403);
    const impostor = new URL(proxy); impostor.hostname += '.evil.test';
    expect((await proxyRequest(impostor, f.port)).status).toBe(401);
    expect((await f.request(`/sessions/${f.sessionId}/browser-previews`, { ...body, commandId: crypto.randomUUID() }, 'other-key')).status).toBe(403);
    const otherSession = await f.session();
    expect((await f.request(`/sessions/${otherSession}/browser-previews`, { ...body, commandId: crypto.randomUUID() })).status).toBe(403);
    const ssrf = await f.request(`/sessions/${f.sessionId}/browser-previews`, { ...body, commandId: crypto.randomUUID(), url: 'http://169.254.169.254/latest' });
    const ssrfError = await ssrf.json();
    expect(ssrf.status, JSON.stringify(ssrfError)).toBe(403);
    assertSchema('Error', ssrfError);
    const headerIdentity = await fetch(`${f.baseURL}/sessions/${f.sessionId}/browser-previews`, {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer owner-key', 'content-type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ operationId: f.operationId, url: f.upstream }),
    });
    expect(headerIdentity.status).toBe(200);
    assertSchema('BrowserPreviewBinding', await headerIdentity.json());
    const missingIdentity = await f.request(`/sessions/${f.sessionId}/browser-previews`, { operationId: f.operationId, url: f.upstream });
    expect(missingIdentity.status).toBe(400);
    assertSchema('Error', await missingIdentity.json());

    // A second real consumer: the same Client controller/transport used by Web.
    const transport = new HttpProductTransport({ baseUrl: f.baseURL, apiKey: 'owner-key' });
    const controller = new OperationsController({ transport, actor: { principalId: 'owner', delegationChain: [] }, runtimeIncarnation: 'process-domain' });
    try {
      const second = await controller.createBrowserPreview({ projectId: f.projectId, sessionId: f.sessionId, operationId: f.operationId, url: f.upstream + '/client' });
      assertSchema('BrowserPreviewBinding', second);
      expect(controller.getSnapshot().browserPreview).toEqual(second);
      expect((await proxyRequest(new URL(second.proxyUrl), f.port)).status).toBe(200);
      await expect(controller.createBrowserPreview({ projectId: f.projectId, sessionId: f.sessionId, operationId: f.operationId, url: 'ftp://127.0.0.1' })).rejects.toThrow(/HTTP/);
      expect(controller.getSnapshot().error?.code).toBe('invalid_url');
      const scope = { projectId: f.projectId, sessionId: f.sessionId, operationId: f.operationId };
      const listed = await f.json(`/sessions/${f.sessionId}/operations`);
      assertSchema('ProcessList', listed);
      expect(listed.operations[0].output.chunks.map((chunk: { text: string }) => chunk.text).join('')).toContain('PREVIEW_PORT=');
      const page = await controller.listOperations(scope);
      assertSchema('ProcessList', page);
      const cursor = page.operations[0]!.output.nextSequence - 1;
      const emptyPage = await controller.readOperation({ ...scope, after: cursor, limit: 200 });
      assertSchema('ProcessOperation', emptyPage);
      expect(emptyPage.output.chunks).toEqual([]);
      expect(controller.getSnapshot().operations[0]!.output.chunks.map(chunk => chunk.text).join('')).toContain('PREVIEW_PORT=');
      const beforeCancel = await f.json(`/sessions/${f.sessionId}/operations/${f.operationId}`);
      const cancelInput = { commandId: crypto.randomUUID(), expectedRevision: beforeCancel.operation.revision };
      assertSchema('ProcessCancelInput', cancelInput);
      const cancelled = await f.json(`/sessions/${f.sessionId}/operations/${f.operationId}/cancel`, cancelInput);
      assertSchema('ProcessOperation', cancelled);
      expect(cancelled.operation.state).toBe('cancelled');
      expect(cancelled.output.chunks.map((chunk: { text: string }) => chunk.text).join('')).toContain('PREVIEW_PORT=');
      await controller.listOperations(scope);
      expect(controller.getSnapshot().operations[0]!.output.chunks.map(chunk => chunk.text).join('')).toContain('PREVIEW_PORT=');
      // Fresh consumer, no client cache: the persisted Operation still has output.
      const fresh = new OperationsController({ transport, actor: { principalId: 'owner', delegationChain: [] }, runtimeIncarnation: 'process-domain' });
      try {
        await fresh.listOperations(scope);
        expect(fresh.getSnapshot().operations[0]!.output.chunks.map(chunk => chunk.text).join('')).toContain('PREVIEW_PORT=');
      } finally { fresh.close(); }
      const own = await controller.startProcess({ projectId: f.projectId, sessionId: f.sessionId, command: "printf 'SECOND_PROCESS_OUTPUT\\n'; sleep 60", mode: 'background' });
      assertSchema('ProcessOperation', own);
      const ownScope = { ...scope, operationId: own.operation.operationId };
      let read = own;
      const outputDeadline = Date.now() + 5000;
      while (!read.output.chunks.some(chunk => chunk.text.includes('SECOND_PROCESS_OUTPUT')) && Date.now() < outputDeadline) {
        read = await controller.readOperation({ ...ownScope, after: 0, limit: 200 });
        if (!read.output.chunks.length) await Bun.sleep(20);
      }
      expect(read.output.chunks.map(chunk => chunk.text).join('')).toContain('SECOND_PROCESS_OUTPUT');
      const stopped = await controller.cancel({ ...ownScope, expectedRevision: read.operation.revision });
      assertSchema('ProcessOperation', stopped);
      expect(stopped.operation.state).toBe('cancelled');
      expect(stopped.output.chunks.map(chunk => chunk.text).join('')).toContain('SECOND_PROCESS_OUTPUT');
    } finally { controller.close(); transport.close(); }
  } finally { await f.close(); }
}, 30000);
