import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { ProjectDomain, ProductDomainService, MemoryProductDomainRepository } from '@cortx-ai/runtime';
import { createServerRuntime } from '../src/server.js';
import { createWebExtensionAssetResolver } from '../src/web-extension-host.js';
import { buildUiFixture } from '../../web/e2e/build-fixture.js';
import type { AgentLanguageClient, InteractionInput, InteractionResult, Tool } from '@cortx-ai/sdk';
import { createRecoveryBrowserControls } from './recovery-browser-controls.js';

const recovery = process.argv.includes('--recovery') ? createRecoveryBrowserControls('fixture-key') : undefined;
const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-ui-browser-')));
const assetRoot = join(root, 'assets'); await mkdir(assetRoot);
if (!recovery) {
const build = await Bun.build({ entrypoints: [resolve('packages/web/e2e/fixtures/ui-extension.ts')], outdir: assetRoot, naming: 'extension.js', target: 'browser', format: 'esm', minify: true });
if (!build.success) throw new Error('External production bundle failed');
await Bun.write(join(assetRoot, 'theme.css'), Bun.file(resolve('packages/web/e2e/fixtures/ui-extension.css')));
}
const development = process.argv.includes('--development');
const page = recovery ? undefined : await buildUiFixture({ development });
const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ui-browser-fixture', root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('ui-browser-fixture') }) });
let calls = 0;
let configuration: unknown;
const interactions: Array<{ sessionId: string; input: InteractionInput; result?: InteractionResult }> = [];
if (!recovery) {
await project.register({ manifest: { manifestVersion: 1, id: 'ui-fixture', name: 'UI fixture', version: '1.0.0', runtime: { main: 'inline' },
  config: { fields: [{ name: 'enabled', type: 'boolean', default: false }] },
  contributes: { 'web.extension': [{ id: 'web', executable: true }], 'runtime.command': [{ id: 'command', executable: true }] },
}, setup(ctx) {
  configuration = structuredClone(ctx.configuration);
  ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: [
    { id: 'panel', title: 'External panel', kind: 'panel', scope: 'application' },
    { id: 'message', title: 'External message', kind: 'message', match: 'assistant', scope: 'session' },
    { id: 'tool', title: 'External tool', kind: 'tool', match: 'fixture', scope: 'session' },
    { id: 'settings', title: 'External settings', kind: 'settings', scope: 'application' },
  ] }) });
  ctx.bind({ type: 'runtime.command', id: 'command', factory: () => ({ name: '/fixture', description: 'Count one command', handler() { calls++; } }) });
} });
}
const fingerprint = recovery ? undefined : (await project.registry.getCatalogEntry('ui-fixture'))!.candidateFingerprint;
const hash = async (file: string) => createHash('sha256').update(await Bun.file(join(assetRoot, file)).bytes()).digest('hex');
const webExtensionAssets = createWebExtensionAssetResolver(project, recovery ? [] : [{ reference: 'ui-fixture/web', candidateFingerprint: fingerprint!, root: assetRoot, files: [
  { id: 'main', file: 'extension.js', mediaType: 'text/javascript', sha256: await hash('extension.js') },
  { id: 'theme', file: 'theme.css', mediaType: 'text/css', sha256: await hash('theme.css') },
] }], root);
if (!recovery && process.argv.includes('--deferred')) {
  const disabled = await project.registry.disable('ui-fixture');
  if (!disabled.accepted || (await disabled.operation.wait()).status !== 'succeeded') throw new Error('Fixture could not defer activation');
}
const fixtureLanguage: AgentLanguageClient = recovery?.language ?? { async *stream(request) {
  const completed = request.messages.at(-1)?.role === 'tool';
  if (completed) {
    yield { type: 'text-start', id: 'text' }; yield { type: 'text-delta', id: 'text', delta: 'Fixture completed' }; yield { type: 'text-end', id: 'text' };
  } else {
    yield { type: 'tool-input-start', id: 'ask-call', toolName: 'ask' }; yield { type: 'tool-input-delta', id: 'ask-call', delta: '{}' }; yield { type: 'tool-input-end', id: 'ask-call' };
  }
  yield { type: 'finish', finishReason: completed ? 'stop' : 'tool-calls', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } };
} };
const handle = createServerRuntime({ apiKey: 'fixture-key', projectDomain: project,
  productDomainService: new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root] }),
  language: fixtureLanguage as unknown as Parameters<typeof createServerRuntime>[0]['language'], model: 'fixture',
  toolMode: 'none', workspaceProviderRequired: false, automationSchedulerIntervalMs: false,
  defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], webExtensionAssets,
  ...(recovery ? { capabilities: { skills: false, subAgents: false, approval: false } } : {}),
});
const created = await handle.app.request('/projects', { method: 'POST', headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ commandId: 'fixture-project', title: 'Fixture', workspacePath: root }) }, { remoteAddress: '127.0.0.1' });
const data = await created.json() as { project: { projectId: string } };
if (!created.ok || !data.project) throw new Error('Fixture project could not be created');
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 255, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (recovery) {
    const controlled = await recovery.handle(request, handle.runtime, request => handle.app.fetch(request, { remoteAddress: '127.0.0.1' }));
    if (controlled) return controlled;
    if (path === '/' || path.startsWith('/fixture')) return new Response('Recovery API fixture. Open the original Web App through its Vite proxy.', { status: 404 });
  }
  if (path === '/favicon.ico') return new Response(null, { status: 204 });
  if (path === '/') return new Response(`<!doctype html><html><head><title>UI host fixture</title><link rel="stylesheet" href="/fixture.css"></head><body data-project="${data.project.projectId}" data-react-mode="${development ? 'development' : 'production'}"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`, { headers: {
    'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; script-src 'self' blob:; style-src 'self' blob: 'unsafe-inline'; connect-src 'self'; img-src 'self' blob:; font-src blob:",
  } });
  if (path === '/fixture.js') return new Response(page!.js, { headers: { 'Content-Type': 'text/javascript' } });
  if (path === '/fixture.css') return new Response(page!.css, { headers: { 'Content-Type': 'text/css' } });
  if (path === '/fixture-status') return Response.json({ calls, configuration, interactions, sessions: handle.runtime.listSessions().map(session => ({ id: session.id, runPhase: session.runPhase, pendingRequests: session.pendingRequests })) });
  if (path === '/fixture-interaction' && request.method === 'POST') {
    if (request.headers.get('Authorization') !== 'Bearer fixture-key') return new Response(null, { status: 401 });
    const body = await request.json() as { kind: string; timeout?: boolean };
    const input: InteractionInput = body.kind === 'select' ? { kind: 'select', prompt: 'Fixture choose region', options: [{ id: 'east', label: 'East' }, { id: 'west', label: 'West' }] }
      : body.kind === 'input' ? { kind: 'input', prompt: 'Fixture enter label', maxLength: 20 }
      : body.kind === 'notify' ? { kind: 'notify', prompt: 'Fixture notification', level: 'info' }
      : { kind: 'confirm', prompt: 'Fixture continue?' };
    const record = { sessionId: '', input } as typeof interactions[number];
    const tool: Tool = { name: 'ask', description: 'Controlled loopback fixture', inputSchema: { type: 'object', properties: {} }, async execute(_input, ctx) {
      record.result = await ctx.ui!.interact(input, { timeoutMs: body.timeout ? 1000 : 60_000 });
      return { success: true, output: JSON.stringify(record.result) };
    } };
    const session = await handle.runtime.createSession({ tools: [tool], approvalMode: 'interactive', capabilities: { approval: false, skills: false, subAgents: false } });
    record.sessionId = session.id; interactions.push(record);
    return Response.json({ sessionId: session.id });
  }
  return handle.app.fetch(request, { remoteAddress: '127.0.0.1' });
} });
console.log(`UI_BROWSER_FIXTURE=http://127.0.0.1:${server.port}`);
if (recovery) console.log(`RECOVERY_BROWSER_FIXTURE=${JSON.stringify({ mode: 'recovery', root, projectId: data.project.projectId,
  controls: '/__recovery/status, /__recovery/arm, /__recovery/release', simulation: 'synthetic HTTP 503; use original App via Vite' })}`);
console.log('Native browser acceptance required: docs/ui-host-browser-acceptance.md. This server does not assert browser success.');
const stop = async () => { recovery?.close(); server.stop(true); await handle.close(); await project.close(); await rm(root, { recursive: true, force: true }); process.exit(0); };
process.once('SIGTERM', () => { void stop(); }); process.once('SIGINT', () => { void stop(); });
