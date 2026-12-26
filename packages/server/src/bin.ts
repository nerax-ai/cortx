import { Synax } from '@synax-ai/core';
import {
  createFilesystemPluginRegistry,
  createFilesystemPluginSecretsBackend,
} from '@nerax-ai/plugin';
import { getStorage } from '@nerax-ai/storage';
import { createLogger } from '@nerax-ai/logger';
import {
  DEFAULT_MODEL_REQUEST_TIMEOUT_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  type CortxContributionConfig,
} from '@cortx-ai/sdk';
import type { GroupConfig, ProviderConfig } from '@synax-ai/sdk';
import { existsSync } from 'node:fs';
import { delimiter, dirname, parse, resolve } from 'node:path';
import {
  FileDurableRunStore,
  ProjectDomain,
  ProjectIdentityStore,
  RestrictedPluginExecutionBoundary,
  createRestrictedPluginCandidateLoader,
  createStandaloneCortxTopology,
  resolveActiveDurableRoot,
  type RestrictedPluginGrantReview,
  type RuntimeApprovalMode,
  type WorkspaceToolMode,
} from '@cortx-ai/runtime';
import { createServerRuntime } from './server.js';
import { configuredAuthPrincipals, resolveStartupApiKey, type ServerAuthKey } from './auth.js';
import { actorFromAuthPrincipal } from './authorization.js';
import { configuredPluginSources } from './plugin-sources.js';
import { bootstrapAdminProviders } from './provider-admin-bootstrap.js';
import { loadRestrictedPluginWorker, reviewedRestrictedPluginGrants } from './restricted-plugin-runtime.js';
import { SynaxProviderActivationBridge } from './synax-provider-activation.js';
import { currentSynaxModelCatalog } from './synax-model-catalog.js';
import { createWebExtensionAssetResolver, type ReviewedWebExtensionAssets } from './web-extension-host.js';

interface CortxConfig {
  model: string;
  system?: string;
  maxIterations?: number;
  turnTimeoutMs?: number;
  modelRequestTimeoutMs?: number;
  maxSessions?: number;
  maxEventsPerSession?: number;
  idleTimeoutMs?: number;
  contextWindowTokens?: number;
  allowLoopbackEgress?: boolean;
  serverOrigin?: string;
  workingDirectory?: string;
  allowedWorkspaceRoots?: string[];
  pluginRegistryPath?: string;
  apiKeys?: ServerAuthKey[];
  toolMode?: WorkspaceToolMode;
  approvalMode?: RuntimeApprovalMode;
  workspaceToolsPlugin?: string | false;
  plugins?: string[];
  pluginRuntime?: {
    workerModule?: string;
    auditedInProcessPlugins?: Record<string, string[]>;
    restrictedGrants?: Record<string, RestrictedPluginGrantReview & { digests: string[] }>;
  };
  contributions?: CortxContributionConfig[];
  /** Explicit host review, separate from executable or Agent Plugin manifests. */
  webExtensionAssets?: ReviewedWebExtensionAssets[];
  providers?: ProviderConfig[];
  groups?: GroupConfig[];
  security?: {
    allowedOrigins?: string[];
    trustedProxy?: { addresses: string[]; forwardedProtoHeader?: string };
  };
}

export async function loadServerConfig(): Promise<CortxConfig | undefined> {
  return getStorage('cortx').config.readJSON<CortxConfig>('cortx.json');
}

const log = createLogger({
  appName: 'cortx',
  console: false,
  files: [{ filename: 'server-%DATE%.log', level: 'debug' }],
});

function findProjectRoot(start: string): string {
  let current = resolve(start);
  let packageFallback: string | undefined;
  while (true) {
    if (existsSync(resolve(current, '.git'))) return current;
    if (!packageFallback && existsSync(resolve(current, 'package.json'))) packageFallback = current;
    const parent = dirname(current);
    if (parent === current) return packageFallback ?? resolve(start);
    current = parent;
  }
}

function readEnvPathList(name: string): string[] {
  return (process.env[name] ?? '')
    .split(delimiter)
    .map((path) => path.trim())
    .filter(Boolean);
}

function readPositiveEnvNumber(name: string): number | undefined {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

function defaultWorkspaceToolsPluginSource(projectRoot: string): string | undefined {
  const candidate = resolve(projectRoot, '..', 'cortx-plugins', 'workspace-tools');
  return existsSync(resolve(candidate, 'manifest.json')) ? `file:${candidate}` : undefined;
}

async function submitPluginSource(projectDomain: ProjectDomain, source: string): Promise<void> {
  try {
    const mutation = await projectDomain.registry.install(source, { enabled: true });
    if (!mutation.accepted) {
      log.warn(`[server] Plugin desired revision conflict while submitting ${source}`);
      return;
    }
    const result = await mutation.operation.wait();
    if (result.status !== 'succeeded') {
      log.warn(`[server] Plugin ${source} is ${result.status}; administration remains available for recovery`);
    }
  } catch (error) {
    log.warn(`[server] Plugin ${source} could not be submitted: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main() {
  const config = await loadServerConfig();
  if (!config) throw new Error('No Cortx config found');

  const sourceProjectRoot = findProjectRoot(import.meta.dir);
  const projectRoot = findProjectRoot(resolve(config.workingDirectory ?? sourceProjectRoot));
  const identityStore = new ProjectIdentityStore({ projectRoot });
  const identity = identityStore.resolve({ mode: identityStore.read() ? 'retain' : 'create' });
  const storage = getStorage('cortx');
  const sourceProductStorageRoot = resolve(projectRoot, '.cortx');
  const productStorageRoot = await resolveActiveDurableRoot(
    sourceProductStorageRoot,
    process.env.CORTX_PRODUCT_STORAGE_MARKER,
  );
  const productStorageRoots = [
    sourceProductStorageRoot,
    productStorageRoot,
    storage.data.path,
    storage.config.path,
    storage.cache.path,
    storage.state.path,
  ];
  const restrictedPluginWorker = await loadRestrictedPluginWorker(config.pluginRuntime?.workerModule, projectRoot);
  const restrictedPluginBoundary = new RestrictedPluginExecutionBoundary({
    worker: restrictedPluginWorker,
    productStorageRoots,
  });
  const registry = createFilesystemPluginRegistry({
    appName: 'cortx',
    runtimeDomainId: identity.runtimeDomainId,
    secretsBackend: createFilesystemPluginSecretsBackend({
      appName: 'cortx',
      runtimeDomainId: identity.runtimeDomainId,
    }),
    logger: log.scope('plugins'),
    wrapExternalCandidateLoader: createRestrictedPluginCandidateLoader({
      boundary: restrictedPluginBoundary,
      auditedBuiltIns: config.pluginRuntime?.auditedInProcessPlugins,
      reviewGrants: (desired, digest) => {
        const grants = reviewedRestrictedPluginGrants(config.pluginRuntime?.restrictedGrants, desired, digest);
        return grants && {
          ...grants,
          workspaceRoots: grants.workspaceRoots.map((root) => resolve(projectRoot, root)),
        };
      },
    }),
    runtimeCacheDir: resolve(import.meta.dir, '..', 'node_modules', '.nerax-runtime-cache', 'cortx'),
  });
  const projectDomain = new ProjectDomain({
    registry,
    runtimeDomainId: identity.runtimeDomainId,
    logger: log.scope('project-domain'),
  });
  await projectDomain.start();
  for (const source of configuredPluginSources(config, {
    environmentWorkspaceToolsPlugin: process.env.CORTX_WORKSPACE_TOOLS_PLUGIN,
    defaultWorkspaceToolsPlugin: defaultWorkspaceToolsPluginSource(sourceProjectRoot),
  })) await submitPluginSource(projectDomain, source);

  const providerActivation = new SynaxProviderActivationBridge();
  const synax = new Synax({
    registry: projectDomain.registry,
    providers: [],
    groups: config.groups ?? [],
    logger: log.scope('synax'),
    allowLoopbackEgress: config.allowLoopbackEgress,
    resolveSecret: providerActivation.resolveSecret,
  });

  const defaultWorkingDirectory = projectRoot;
  const configuredRoots = [...readEnvPathList('CORTX_WORKSPACE_ROOTS'), ...(config.allowedWorkspaceRoots ?? [])];
  const browseRoots = configuredRoots.length ? configuredRoots : [parse(defaultWorkingDirectory).root];
  const allowedWorkspaceRoots = [...new Set([...browseRoots, defaultWorkingDirectory].map((path) => resolve(path)))];
  // Only explicit overrides are global. Resolve model metadata per session
  // from the live catalog, never inherit the default model's limit.
  const contextWindowTokens = readPositiveEnvNumber('CORTX_CONTEXT_WINDOW_TOKENS') ?? config.contextWindowTokens;
  const maxSessions = readPositiveEnvNumber('CORTX_MAX_RUNNING_SESSIONS') ?? config.maxSessions ?? 10;
  const maxEventsPerSession = readPositiveEnvNumber('CORTX_MAX_EVENTS_PER_SESSION') ?? config.maxEventsPerSession;
  const idleTimeoutMs = readPositiveEnvNumber('CORTX_IDLE_TIMEOUT_MS') ?? config.idleTimeoutMs ?? 30 * 60 * 1000;
  const turnTimeoutMs = readPositiveEnvNumber('CORTX_TURN_TIMEOUT_MS') ?? config.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const modelRequestTimeoutMs = readPositiveEnvNumber('CORTX_MODEL_REQUEST_TIMEOUT_MS')
    ?? config.modelRequestTimeoutMs
    ?? DEFAULT_MODEL_REQUEST_TIMEOUT_MS;
  const host = process.env.HOST || '127.0.0.1';
  const apiKey = resolveStartupApiKey({
    host,
    configuredApiKey: process.env.CORTX_API_KEY,
    hasAdditionalKeys: Boolean(config.apiKeys?.length),
  });
  const port = Number(process.env.PORT) || 3000;
  const startupAdminPrincipal = configuredAuthPrincipals({ apiKey, apiKeys: config.apiKeys }).find((principal) => principal.isAdmin);
  if (!startupAdminPrincipal) throw new Error('Provider administration bootstrap requires a configured human administrator principal');
  const startupAdminActor = actorFromAuthPrincipal(startupAdminPrincipal);
  if (startupAdminActor.kind !== 'human') throw new Error('Provider administration bootstrap requires a configured human administrator principal');

  const serverRuntimeConfig = {
    apiKey,
    apiKeys: config.apiKeys,
    host,
    serverCanonicalOrigin: process.env.CORTX_SERVER_ORIGIN || config.serverOrigin,
    adminSecrets: {
      root: resolve(productStorageRoot, 'admin-secrets'),
      allowEphemeralLoopback: process.env.CORTX_ALLOW_EPHEMERAL_ADMIN_SECRETS === '1',
    },
    providerAdapter: {
      prepare: (provider) => providerActivation.prepare(synax, provider),
      remove: (id) => providerActivation.remove(synax, id),
    },
    pluginRuntimePolicy: {
      auditedInProcessPlugins: config.pluginRuntime?.auditedInProcessPlugins,
    },
    security: config.security,
    projectDomain,
    webExtensionAssets: createWebExtensionAssetResolver(projectDomain, config.webExtensionAssets ?? [], projectRoot),
    contributions: config.contributions,
    language: synax.language,
    model: config.model,
    models: synax.listModels(),
    modelCatalog: synax.listModelCatalog(),
    getModelCatalog: () => currentSynaxModelCatalog(synax),
    system: config.system,
    maxIterations: config.maxIterations,
    turnTimeoutMs,
    modelRequestTimeoutMs,
    contextWindowTokens,
    defaultWorkingDirectory,
    productStorageRoot,
    allowedWorkspaceRoots,
    pluginRegistryPath: process.env.CORTX_AGENT_PLUGIN_REGISTRY_PATH ?? config.pluginRegistryPath,
    toolMode: config.toolMode ?? 'none',
    approvalMode: config.approvalMode ?? 'interactive',
    durableStore: new FileDurableRunStore(process.env.CORTX_DURABLE_DIR || resolve(productStorageRoot, 'runtime')),
    logger: log.scope('server'),
    maxSessions,
    maxEventsPerSession,
    idleTimeoutMs,
  } satisfies Parameters<typeof createServerRuntime>[0];
  const handle = createServerRuntime(serverRuntimeConfig);
  try {
    await bootstrapAdminProviders({
      service: handle.adminDomainService,
      legacyProviders: config.providers ?? [],
      actor: startupAdminActor,
      activateProvider: (provider) => providerActivation.activate(synax, provider),
      persistSanitizedProviders: async (providers) => {
        await storage.config.writeJSON('cortx.json', { ...config, providers });
        config.providers = providers;
      },
    });
    serverRuntimeConfig.models = synax.listModels();
    serverRuntimeConfig.modelCatalog = synax.listModelCatalog();
    await handle.runtime.restoreDurableSessions({ autoResume: false });

    const server = Bun.serve({
      hostname: host,
      port,
      idleTimeout: 255,
      async fetch(request, server) {
        if (await handle.handleWebSocketUpgrade(request, server)) return undefined;
        return handle.app.fetch(request, { remoteAddress: server.requestIP(request)?.address ?? null });
      },
      websocket: handle.websocket,
    });
    const topology = createStandaloneCortxTopology({
      projectDomain,
      synax,
      runtime: handle,
      logger: { close: async () => void (await log.close()) },
    });

    console.log(`Cortx Server: http://${host}:${port}`);
    console.log(`Model: ${config.model}`);
    console.log(`Workspace: ${defaultWorkingDirectory}`);
    console.log(`Runtime domain: ${identity.runtimeDomainId}`);

    await new Promise<void>((resolveShutdown) => {
      let closing = false;
      const close = async () => {
        if (closing) return;
        closing = true;
        server.stop();
        await topology.close();
        resolveShutdown();
      };
      process.on('SIGINT', close);
      process.on('SIGTERM', close);
    });
  } catch (error) {
    await handle.close().catch((closeError) => {
      log.error(closeError);
    });
    throw error;
  }
}

main().catch(async (error) => {
  log.error(error);
  await log.close();
  console.error(error);
  process.exit(1);
});
