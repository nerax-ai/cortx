import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend, type DeclarativePlugin } from '@nerax-ai/plugin';
import { Synax } from '@synax-ai/core';
import type { Provider } from '@synax-ai/sdk';
import { FileDurableRunStore, ProjectDomain } from '@cortx-ai/runtime';
import { noopLogger, type InteractionInput, type InteractionResult, type ToolContext } from '@cortx-ai/sdk';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server';
import { SynaxProviderActivationBridge } from '../src/synax-provider-activation';
import { currentSynaxModelCatalog } from '../src/synax-model-catalog';
import { createWebExtensionAssetResolver } from '../src/web-extension-host';
import { createReviewBrowserFixture } from './review-browser-fixture';
import { createExtensionBrowserFixture } from './extension-browser-fixture';
import { createOfficialOpsBrowserFixture } from './official-ops-browser-fixture';
import { createSourceExtensionBrowserFixture } from './source-extension-browser-fixture';

/** Owned loopback fixture: real Synax activation, Server, storage and workspace provider. */
export async function startWorkbenchFixture(options: { workspaceProviderModule: string; actionCapabilities?: string[]; userRequests?: boolean; reviewActions?: boolean; firstRun?: boolean; uiExtensions?: boolean; deferUiExtensions?: boolean; opsConsumer?: string; sourceExtensions?: boolean; durable?: boolean }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-web-workbench-')));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'example.txt'), 'original fixture bytes\n');
  const apiKey = crypto.randomUUID();
  const otherApiKey = crypto.randomUUID();
  const profileId = `web-fixture-${crypto.randomUUID()}`;
  const sourceExtensions = options.sourceExtensions ? await createSourceExtensionBrowserFixture(root, workspace).catch(async error => {
    await rm(root, { recursive: true, force: true }); throw error;
  }) : undefined;
  const domain = sourceExtensions?.domain ?? new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: `web-e2e:${crypto.randomUUID()}`, root: join(root, 'extensions'),
    secretsBackend: new MemoryPluginSecretsBackend('web-e2e'),
  }) });
  const bridge = new SynaxProviderActivationBridge();
  const synax = new Synax({ registry: domain.registry, providers: [],
    groups: [{ id: 'fixture', members: [{ provider: 'fixture', model: 'fixture-model' }] }], logger: noopLogger,
    resolveSecret: bridge.resolveSecret, authorizeContributionConfiguration: () => true, allowLoopbackEgress: true });
  const runs: Array<{ prompt: string; partial: boolean; finished: boolean; aborted: boolean; release: () => void }> = [];
  const answers: string[] = [];
  const writes: string[] = [];
  const interactions: Array<{ prompt: string; result: InteractionResult }> = [];
  let modelQueries = 0;
  let providerProbes = 0;
  let providerFailure: unknown;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let handle: ServerRuntimeHandle | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const run of runs) run.release();
    server?.stop(true);
    try { await handle?.close(); }
    finally { try { await synax.close(); } finally { await domain.close(); await rm(root, { recursive: true, force: true }); } }
  };
  const plugin: DeclarativePlugin = {
    manifest: { manifestVersion: 1, id: '@cortx-test/workbench-provider', name: 'Workbench fixture provider', version: '1.0.0', runtime: { main: 'inline' },
      contributes: { provider: { id: 'main', executable: true, schema: { fields: [
        { name: 'apiKey', type: 'string', secret: true, required: true }, { name: 'baseURL', type: 'string', required: true },
        { name: 'streaming', type: 'boolean', default: true },
      ] } } } },
    setup(ctx) { ctx.bind({ type: 'provider', id: 'main', factory(_configuration, host): Provider {
      return { id: host.instanceId, name: 'Local controlled provider',
        models: [{ id: 'fixture-model', type: 'language', name: 'Fixture model', limits: { context: 32768, output: 1024 } }],
        language: {
        async models() { modelQueries++; return [{ id: 'fixture-model', name: 'Fixture model', limits: { context: 32768, output: 1024 }, capabilities: { streaming: true, reasoning: true } }]; },
        async generate(request) {
          request.abortSignal?.throwIfAborted();
          if (request.model !== 'fixture-model') throw new Error('Unknown fixture upstream model');
          providerProbes++;
          return { id: 'fixture-probe', created: 0, model: request.model, choices: [] };
        },
        async *stream(request) {
          const message = request.messages.filter(item => item.role === 'user').at(-1);
          const prompt = typeof message?.content === 'string' ? message.content
            : (message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
          const opsRequest = options.opsConsumer && prompt.startsWith('OPS');
          if (opsRequest || (options.userRequests && /^(QUESTION|APPROVAL|INTERACTION)/.test(prompt))) {
            const completed = request.messages.at(-1)?.role === 'tool';
            if (completed) {
              yield { type: 'text-start', id: 'text' };
              yield { type: 'text-delta', id: 'text', delta: `Tool round completed: ${prompt}` };
              yield { type: 'text-end', id: 'text' };
            } else {
              const id = crypto.randomUUID();
              yield { type: 'tool-input-start', id, toolName: opsRequest ? 'ops_diagnose' : prompt.startsWith('QUESTION') ? 'fixture_question' : prompt.startsWith('INTERACTION') ? 'fixture_interaction' : 'fixture_write' };
              yield { type: 'tool-input-delta', id, delta: JSON.stringify(opsRequest ? {} : { text: prompt }) };
              yield { type: 'tool-input-end', id };
            }
            yield { type: 'finish', finishReason: completed ? 'stop' : 'tool-calls', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } };
            return;
          }
          const gate = Promise.withResolvers<void>();
          const run = { prompt, partial: false, finished: false, aborted: false, release: () => gate.resolve() };
          runs.push(run);
          const abort = () => { run.aborted = true; gate.resolve(); };
          request.abortSignal?.addEventListener('abort', abort, { once: true });
          try {
            request.abortSignal?.throwIfAborted();
            if (!prompt.includes('NO_REASONING')) {
              yield { type: 'reasoning-start', id: 'reasoning' };
              yield { type: 'reasoning-delta', id: 'reasoning', delta: `Reasoning for ${prompt}` };
              yield { type: 'reasoning-end', id: 'reasoning' };
            }
            yield { type: 'text-start', id: 'text' };
            yield { type: 'text-delta', id: 'text', delta: `Partial reply for ${prompt}` };
            run.partial = true;
            await gate.promise;
            request.abortSignal?.throwIfAborted();
            yield { type: 'text-delta', id: 'text', delta: ' — complete' };
            yield { type: 'text-end', id: 'text' };
            yield { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } };
            run.finished = true;
          } finally { request.abortSignal?.removeEventListener('abort', abort); }
        },
      } };
    } }); },
  };
  try {
    const review = options.reviewActions ? await createReviewBrowserFixture(workspace, profileId) : undefined;
    await domain.register(plugin);
    const official = await import(pathToFileURL(options.workspaceProviderModule).href);
    await domain.register(official.default);
    const extensions = options.uiExtensions ? await createExtensionBrowserFixture(domain, root, options.deferUiExtensions) : undefined;
    const ops = options.opsConsumer ? await createOfficialOpsBrowserFixture(domain, options.opsConsumer) : undefined;
    const reviews = await Promise.all([...(extensions ? [extensions.grant] : []), ...(ops ? [ops.grant] : [])].map(async grant => ({
      reference: grant.lease.canonicalId, candidateFingerprint: grant.candidateFingerprint, root: grant.root,
      files: await Promise.all(grant.files.map(async file => ({ ...file,
        sha256: createHash('sha256').update(await Bun.file(join(grant.root, file.file)).bytes()).digest('hex'),
      }))),
    })));
    if (options.userRequests) await domain.register({
      manifest: { manifestVersion: 1, id: '@cortx-test/requests', name: 'Request fixtures', version: '1', runtime: { main: 'inline' },
        contributes: { 'agent.tool': [{ id: 'question', executable: true }, { id: 'write', executable: true }, { id: 'interaction', executable: true }] } },
      setup(ctx) {
        const inputSchema = { type: 'object' as const, properties: { text: { type: 'string' as const } }, required: ['text'] };
        ctx.bind({ type: 'agent.tool', id: 'question', factory: () => ({ name: 'fixture_question', sideEffects: 'read', inputSchema,
          async execute(input: Record<string, unknown>, tool: ToolContext) {
            const answer = await tool.askUser!(String(input.text));
            answers.push(answer);
            return { success: true, output: answer };
          } }) });
        ctx.bind({ type: 'agent.tool', id: 'write', factory: () => ({ name: 'fixture_write', sideEffects: 'write', inputSchema,
          async execute(input: Record<string, unknown>) {
            const text = String(input.text);
            await writeFile(join(workspace, 'approved.txt'), text);
            writes.push(text);
            return { success: true, output: 'written' };
          } }) });
        ctx.bind({ type: 'agent.tool', id: 'interaction', factory: () => ({ name: 'fixture_interaction', sideEffects: 'read', inputSchema,
          async execute(input: Record<string, unknown>, tool: ToolContext) {
            const prompt = String(input.text);
            const interaction: InteractionInput = prompt.startsWith('INTERACTION input') ? { kind: 'input', prompt, maxLength: 80 }
              : prompt.startsWith('INTERACTION select') ? { kind: 'select', prompt, options: [{ id: 'east', label: 'East' }, { id: 'west', label: 'West' }] }
              : prompt.startsWith('INTERACTION notify') ? { kind: 'notify', prompt } : { kind: 'confirm', prompt };
            const result = await tool.ui!.interact(interaction, { timeoutMs: 60_000 });
            interactions.push({ prompt, result });
            return { success: true, output: JSON.stringify(result) };
          } }) });
      },
    });
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 255,
      fetch: request => handle ? handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) : new Response(null, { status: 503 }) });
    const port = server.port;
    const startHandle = () => createServerRuntime({
      port,
      apiKey,
      ...(options.actionCapabilities || review ? { apiKeys: [
        { id: 'web-fixture', key: apiKey, admin: true, allowedWorkspaceRoots: [workspace], actionCapabilities: options.actionCapabilities ?? review!.actionCapabilities },
        ...(review ? [{ id: 'other-fixture', key: otherApiKey, allowedWorkspaceRoots: [workspace], actionCapabilities: review.actionCapabilities }] : []),
      ] } : {}),
      ...(review ? { productDomainService: review.products, changesDomainService: review.service } : {}),
      host: '127.0.0.1', serverProfileId: profileId,
      projectDomain: domain, language: synax.language, model: 'fixture/fixture-model',
      getModelCatalog: () => currentSynaxModelCatalog(synax),
      ...(sourceExtensions ? { pluginRuntimePolicy: { auditedInProcessPlugins: sourceExtensions.auditedInProcessPlugins } } : {}),
      productStorageRoot: join(root, 'product'), pluginRegistryPath: join(root, 'agent-plugins.json'),
      ...(options.durable ? { durableStore: new FileDurableRunStore(join(root, 'runs')) } : {}),
      defaultWorkingDirectory: workspace, allowedWorkspaceRoots: [workspace],
      toolMode: 'none', workspaceProviderRequired: true, automationSchedulerIntervalMs: false,
      webExtensionAssets: createWebExtensionAssetResolver(domain, reviews, root),
      contributions: [...(options.userRequests ? [{ use: '@cortx-test/requests/question' }, { use: '@cortx-test/requests/write' }, { use: '@cortx-test/requests/interaction' }] : []), ...(ops?.contributions ?? [])],
      providerAdapter: {
        async prepare(configuration) {
          try { return await bridge.prepare(synax, configuration); }
          catch (error) { providerFailure = error; throw error; }
        },
        remove: id => bridge.remove(synax, id),
      },
    });
    handle = startHandle();
    const disconnectSockets = async () => {
      if (closed) throw new Error('Fixture closed');
      await server!.stop(true);
      server = Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 255,
        fetch: request => handle!.app.fetch(request, { remoteAddress: '127.0.0.1' }) });
    };
    // Reconstruct the actual Server and Runtime from persisted facts. This is
    // not a browser reload and does not claim to simulate an OS-process crash.
    const restart = async () => {
      if (!options.durable || closed) throw new Error('Restart requires this live fixture to own a durable root');
      await server!.stop(true);
      await handle!.close();
      handle = undefined;
      server = Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 255,
        fetch: request => handle ? handle.app.fetch(request, { remoteAddress: '127.0.0.1' }) : new Response(null, { status: 503 }) });
      handle = startHandle();
      await handle.runtime.restoreDurableSessions({ autoResume: false });
    };
    const baseURL = `http://127.0.0.1:${server.port}`;
    const request = async (path: string, init?: RequestInit) => {
      const response = await fetch(`${baseURL}${path}`, { ...init, headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...init?.headers } });
      const body = await response.json();
      if (!response.ok) throw new Error(`Fixture ${path} HTTP ${response.status}: ${JSON.stringify(body)}`, { cause: providerFailure });
      return body;
    };
    const inventory = await request('/admin/inventory?scope=global');
    if (!options.firstRun) await request('/admin/commands', { method: 'POST', body: JSON.stringify({ commandId: crypto.randomUUID(), expectedRevision: inventory.inventory.revision,
      action: 'provider.configure', input: { id: 'fixture', use: '@cortx-test/workbench-provider/main', baseURL, upstreamModel: 'fixture-model', credential: 'owned-test-credential' } }) });
    const created = await request('/projects', { method: 'POST', body: JSON.stringify({ commandId: crypto.randomUUID(), title: 'Workbench fixture', workspacePath: workspace }) });
    return { root, workspace, apiKey, otherApiKey, baseURL, projectId: created.project.projectId as string, request, runs, answers, writes, interactions, review, extensions, ops, sourceExtensions,
      get modelQueries() { return modelQueries; }, get providerProbes() { return providerProbes; }, restart, disconnectSockets, close };
  } catch (error) { await close(); throw error; }
}
