import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Context } from 'hono';
import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCortxContributionReference,
  noopLogger,
  type AgentEvent,
  type CortxContributionConfig,
  type RuntimeAgentEventEnvelope,
  type RuntimeAgentStreamEnvelope,
  type SkillInfo,
  type AgentPluginChange,
  type PortableActorEnvelope,
  type PortableAdminScope,
  type PortableTemplateList,
} from '@cortx-ai/sdk';
import {
  AggregateCommitLog,
  AdminDomainError,
  CortxHostScope,
  CortxPluginAdminService,
  CortxRuntime,
  ChangesDomainService,
  ChildAgentDomainService,
  BrowserPreviewDomainService,
  FileActionProposalRepository,
  FileProductDomainRepository,
  FileArtifactRepository,
  FileProcessOperationRepository,
  FileOrchestrationRepository,
  OFFICIAL_TOOL_PROFILE_ALIASES,
  ProductDomainService,
  ProcessDomainService,
  OrchestrationService,
  WorkbenchDomainService,
  WorkspaceCapabilityRuntime,
  createWorkspaceBoundary,
  openProjectWorkspaceProvider,
  agentPluginRegistryPath,
  installAgentPlugin,
  updateAgentPlugin,
  manageAgentPlugin,
  uninstallAgentPlugin,
  type PluginSource,
  type McpHostPolicy,
  listInstalledAgentPlugins,
  listPluginAgents,
  projectAgentPlugin,
  isRuntimeError,
  parseAgentResourceReference,
  resolveWorkspace,
  RuntimeError,
  RuntimeChildSessionPort,
  type AdminDomainService,
  type RuntimeApprovalMode,
  type RuntimeDefaultCapabilities,
  type RuntimeToolProfile,
  type RuntimeSessionCreateRequest,
  type RuntimeSessionInfo,
  type RuntimeSessionUpdateRequest,
  type SessionSummaryProjection,
  type WorkspaceToolMode,
} from '@cortx-ai/runtime';
import type { PluginAdminAction, PluginAdminService } from '@synax-ai/sdk';
import type { ServerConfig } from './types.js';
import {
  configuredAuthPrincipals,
  createAuthMiddleware,
  getAuthPrincipal,
  principalContributionConfigs,
  type AuthPrincipal,
} from './auth.js';
import { hydrateHistoricalFileEditDetails } from './file-edit-details.js';
import {
  isPluginAdminHttpPath,
  mountPluginAdminHttp,
  pluginAdminErrorResponse,
  pluginAdminHttpAction,
} from './plugin-admin-http.js';
import {
  assertServerRequestSecurity,
  isAllowedOrigin,
  pluginAdminGrantIsCurrent,
} from './security.js';
import { assertOptionalString, requireString } from './http.js';
import { listServerModels, mountCatalogRoutes } from './routes/catalog-routes.js';
import { assertAgentPluginOwner, authorizeAgentPluginReferences, listAuthorizedAgentPlugins } from './authorization.js';
import { mountEventRoutes } from './routes/event-routes.js';
import {
  RUNTIME_SESSION_SERVER_PROFILE_METADATA_KEY,
  mountProductRoutes,
} from './routes/product-routes.js';
import { mountSessionRoutes } from './routes/session-routes.js';
import { mountWorkbenchRoutes } from './routes/workbench-routes.js';
import { mountChangesRoutes } from './routes/changes-routes.js';
import {
  browserPreviewRequestScope,
  isBrowserPreviewProxyRequest,
  mountOperationRoutes,
} from './routes/operation-routes.js';
import { mountOrchestrationRoutes } from './routes/orchestration-routes.js';
import { createChildAgentContextLoader, mountChildAgentRoutes } from './routes/child-agent-routes.js';
import { mountAdminRoutes } from './routes/admin-routes.js';
import { mountUiRoutes } from './routes/ui-routes.js';
import { WebExtensionHost } from './web-extension-host.js';
import { createAdminDomainComposition, createServerAdminSecretStore, isInternalAdminPluginContext } from './admin-composition.js';
import { createServerAdminCatalogProjection } from './admin-catalog-projection.js';
import {
  createProtocolRequestLimitMiddleware,
  mountProtocolBoundary,
  portableError,
} from './middleware/protocol.js';

export interface ServerRuntimeHandle {
  app: Hono;
  runtime: CortxRuntime;
  productDomainService: ProductDomainService;
  workbenchDomainService: WorkbenchDomainService;
  changesDomainService: ChangesDomainService;
  processDomainService: ProcessDomainService;
  orchestrationService: OrchestrationService;
  childAgentDomainService: ChildAgentDomainService;
  browserPreviewDomainService: BrowserPreviewDomainService;
  handleWebSocketUpgrade(request: Request, server: { upgrade(request: Request, options: { data: PreviewWebSocketData }): boolean }): Promise<boolean>;
  websocket: PreviewWebSocketHandler;
  pluginAdminService: PluginAdminService;
  adminDomainService: AdminDomainService;
  close(): Promise<void>;
}

interface PreviewWebSocketData {
  upstream: WebSocket;
  downstream?: { send(message: string | ArrayBuffer | Uint8Array): unknown; close(code?: number, reason?: string): unknown };
  pendingToDownstream: Array<string | ArrayBuffer>;
  pendingToUpstream: Array<string | ArrayBuffer | Uint8Array>;
  release(): void;
}

interface PreviewWebSocketHandler {
  open(socket: { data: PreviewWebSocketData; send(message: string | ArrayBuffer): unknown; close(code?: number, reason?: string): unknown }): void;
  message(socket: { data: PreviewWebSocketData; close(code?: number, reason?: string): unknown }, message: string | ArrayBuffer | Uint8Array): void;
  close(socket: { data: PreviewWebSocketData }, code: number, reason: string): void;
}

const MAX_PREVIEW_WEBSOCKETS = 32;
const MAX_PREVIEW_WEBSOCKET_QUEUE = 64;
const MAX_PREVIEW_WEBSOCKET_MESSAGE_BYTES = 1024 * 1024;

export const SERVER_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/health', access: 'public-health' },
] as const;

interface WorkspaceDirectoryEntry {
  name: string;
  path: string;
}

interface WorkspaceDirectoryListing {
  roots: string[];
  current: string;
  parent?: string;
  entries: WorkspaceDirectoryEntry[];
}

interface WebSkillInfo {
  name: string;
  description: string;
  arguments?: string[];
  dirPath: string;
}

interface WebChildSession {
  runId: string;
  parentSessionId: string;
  parentRunId?: number;
  toolCallId: string;
  description: string;
  isBackground: boolean;
  status: 'running' | 'completed' | 'error' | 'interrupted' | 'cancelled';
  output: string;
  iterations: number;
  toolCallCount: number;
  startedAt: number;
  completedAt?: number;
}

function serializeEvent(event: AgentEvent): string {
  if (event.type === 'error' && event.error instanceof Error) {
    return JSON.stringify({ ...event, error: { message: event.error.message, name: event.error.name } });
  }
  return JSON.stringify(event);
}

function serializeEnvelope(envelope: RuntimeAgentStreamEnvelope): string {
  if (envelope.event.type === 'error' && envelope.event.error instanceof Error) {
    return JSON.stringify({
      ...envelope,
      event: {
        ...envelope.event,
        error: { message: envelope.event.error.message, name: envelope.event.error.name },
      },
    });
  }
  return JSON.stringify(envelope);
}

function serializeEventData(event: AgentEvent): import('./routes/event-contract.js').WireAgentEvent {
  return JSON.parse(serializeEvent(event));
}

function serializeEnvelopeData(envelope: RuntimeAgentEventEnvelope): import('./routes/event-contract.js').WireAgentEventEnvelope {
  return JSON.parse(serializeEnvelope(envelope));
}

function serializeSkillInfo(skill: SkillInfo): WebSkillInfo {
  return {
    name: skill.name,
    description: skill.description,
    arguments: skill.arguments,
    dirPath: skill.dirPath,
  };
}

function serializeChildSession(child: ReturnType<CortxRuntime['getChildSession']>): WebChildSession {
  return {
    runId: child.runId,
    parentSessionId: child.parentSessionId,
    parentRunId: child.parentRunId,
    toolCallId: child.toolCallId,
    description: child.description,
    isBackground: child.isBackground,
    status: child.status,
    output: child.output,
    iterations: child.iterations,
    toolCallCount: child.toolCallCount,
    startedAt: child.startedAt,
    completedAt: child.completedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveServerProfileId(config: ServerConfig): string {
  const profileId = (config.serverProfileId ?? `server:${config.projectDomain.runtimeDomainId}`).trim();
  if (!profileId) throw new Error('serverProfileId must be non-empty');
  return profileId;
}

function resolveServerCanonicalOrigin(config: ServerConfig): string {
  const configured = config.serverCanonicalOrigin?.trim();
  if (configured) {
    const url = new URL(configured);
    if (url.origin === 'null' || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('serverCanonicalOrigin must be an absolute URL origin');
    }
    return url.origin;
  }
  const host = config.host ?? '127.0.0.1';
  const encodedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return new URL(`http://${encodedHost}:${config.port ?? 3000}`).origin;
}

function resolveBrowserPreviewOrigin(config: ServerConfig): string {
  const value = config.browserPreviewOrigin ?? `http://preview.localhost:${config.port ?? 3000}`;
  const origin = new URL(value);
  const localHttp = origin.protocol === 'http:' && origin.hostname === 'preview.localhost';
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || (origin.protocol !== 'https:' && !localHttp)) {
    throw new Error('browserPreviewOrigin must be a dedicated HTTPS origin or local preview.localhost origin');
  }
  return origin.origin;
}

function serverOwnedSessionMetadata(
  config: ServerConfig,
  value: unknown,
): Record<string, unknown> {
  if (value !== undefined && !isRecord(value)) {
    throw new RuntimeError('invalid_request', 'metadata must be an object');
  }
  return {
    ...(value as Record<string, unknown> | undefined),
    [RUNTIME_SESSION_SERVER_PROFILE_METADATA_KEY]: resolveServerProfileId(config),
  };
}

function getDefaultWorkingDirectory(config: ServerConfig): string {
  return config.defaultWorkingDirectory ?? process.cwd();
}

export function resolveServerProductStorageRoot(
  config: Pick<ServerConfig, 'defaultWorkingDirectory' | 'productStorageRoot'>,
): string {
  return config.productStorageRoot
    ? resolve(config.productStorageRoot)
    : resolve(config.defaultWorkingDirectory ?? process.cwd(), '.cortx');
}

function getServerAllowedWorkspaceRoots(config: ServerConfig): string[] {
  const defaultWorkingDirectory = getDefaultWorkingDirectory(config);
  return config.allowedWorkspaceRoots?.length ? config.allowedWorkspaceRoots : [defaultWorkingDirectory];
}

function getRuntimeAllowedWorkspaceRoots(config: ServerConfig): string[] {
  return [
    ...new Set([
      ...getServerAllowedWorkspaceRoots(config),
      ...(config.apiKeys ?? []).flatMap((entry) => entry.allowedWorkspaceRoots ?? []),
    ]),
  ];
}

function getPluginRegistryPath(config: ServerConfig): string {
  return config.pluginRegistryPath ?? agentPluginRegistryPath(resolveServerProductStorageRoot(config));
}

function getPrincipalAllowedWorkspaceRoots(config: ServerConfig, principal: AuthPrincipal | undefined): string[] {
  return principal?.allowedWorkspaceRoots?.length ? principal.allowedWorkspaceRoots : getServerAllowedWorkspaceRoots(config);
}

async function authorizeWorkspace(
  config: ServerConfig,
  principal: AuthPrincipal | undefined,
  requested?: string,
  includeCanonicalRoots = false,
): ReturnType<typeof resolveWorkspace> {
  try {
    const roots = getPrincipalAllowedWorkspaceRoots(config, principal);
    return await resolveWorkspace({
      requested,
      defaultWorkingDirectory: getDefaultWorkingDirectory(config),
      // Installed sources are canonical. Accept only aliases of these same grants.
      allowedRoots: includeCanonicalRoots ? [...roots, ...await Promise.all(roots.map((root) => realpath(root)))] : roots,
    });
  } catch (error) {
    if (principal?.allowedWorkspaceRoots?.length && isRuntimeError(error) && error.kind === 'invalid_workspace') {
      throw new RuntimeError('permission_denied', 'workspace is outside the current API key scope', {
        requested,
        principal: principal.id,
        allowedRoots: principal.allowedWorkspaceRoots,
      });
    }
    throw error;
  }
}

const APPROVAL_MODE_RANK: Record<RuntimeApprovalMode, number> = {
  deny: 0,
  interactive: 1,
  'full-access': 2,
};

function filterToolProfilesForPrincipal(
  profiles: RuntimeToolProfile[],
  principal: AuthPrincipal | undefined,
): RuntimeToolProfile[] {
  if (!principal?.allowedToolProfiles) return profiles;
  const allowed = new Set(principal.allowedToolProfiles);
  return profiles.filter((profile) => allowed.has(profile.use));
}

function assertWithinApprovalScope(
  requested: RuntimeApprovalMode | undefined,
  allowed: RuntimeApprovalMode | undefined,
  principal: AuthPrincipal,
): void {
  if (!requested || !allowed) return;
  const requestedRank = (APPROVAL_MODE_RANK as Record<string, number | undefined>)[requested];
  if (requestedRank === undefined) {
    throw new RuntimeError('invalid_request', 'approvalMode must be one of: deny, interactive, full-access', {
      approvalMode: requested,
    });
  }
  if (requestedRank <= APPROVAL_MODE_RANK[allowed]) return;
  throw new RuntimeError('permission_denied', 'approvalMode is outside the current API key scope', {
    requested,
    allowed,
    principal: principal.id,
  });
}

function applyPrincipalSessionBounds<T extends RuntimeSessionCreateRequest>(
  request: T,
  config: ServerConfig,
  principal: AuthPrincipal | undefined,
  profiles: RuntimeToolProfile[],
): T {
  const next = { ...request };
  next.toolMode = resolveAuthorizedToolProfile(next.toolMode ?? config.toolMode ?? 'none', principal, profiles);
  next.approvalMode = resolveAuthorizedApproval(next.approvalMode, config, principal);
  next.capabilities = resolveAuthorizedCapabilities(next.capabilities, config.capabilities, principal);
  return next as T;
}

async function buildAuthorizedSessionRequest(
  c: Context,
  config: ServerConfig,
  body: Record<string, unknown>,
  profiles: RuntimeToolProfile[],
): Promise<RuntimeSessionCreateRequest> {
  body = publicSessionOptions(body);
  const principal = getAuthPrincipal(c);
  const agent = body.agent === undefined ? undefined : parseAgentResourceReference(body.agent);
  const requested = assertOptionalString(body.workingDirectory, 'workingDirectory');
  const workspace = await authorizeWorkspace(config, principal, requested);
  const assets = await authorizeSessionAssets(
    config,
    principal,
    workspace.workingDirectory,
    body.skillPaths,
    agent ? [agent.plugin, ...(optionalStringArray(body.plugins, 'plugins') ?? [])] : body.plugins,
  );
  const request = applyPrincipalSessionBounds(
    {
      ...body,
      creatorPrincipalId: principal?.id,
      workingDirectory: workspace.workingDirectory,
      metadata: serverOwnedSessionMetadata(config, body.metadata),
      ...assets,
      ...(agent ? { agent: { ...agent, plugin: assets.plugins![0] } } : {}),
      contributions: resolveAuthorizedContributions(body.contributions, config, principal),
    } as RuntimeSessionCreateRequest,
    config,
    principal,
    profiles,
  ) as RuntimeSessionCreateRequest;
  return request;
}

async function buildAuthorizedSessionUpdateRequest(
  c: Context,
  config: ServerConfig,
  session: RuntimeSessionInfo,
  body: Record<string, unknown>,
  profiles: RuntimeToolProfile[],
): Promise<RuntimeSessionUpdateRequest> {
  if (body.agent !== undefined) throw new RuntimeError('invalid_request', 'agent can only be selected when creating a session');
  body = publicSessionOptions(body);
  const principal = getAuthPrincipal(c);
  const request = {
    ...body,
    ...(body.metadata === undefined ? {} : { metadata: serverOwnedSessionMetadata(config, body.metadata) }),
    ...(await authorizeSessionAssets(
      config,
      principal,
      session.workingDirectory,
      body.skillPaths,
      body.plugins,
    )),
  } as RuntimeSessionUpdateRequest;
  if (request.toolMode !== undefined) request.toolMode = resolveAuthorizedToolProfile(request.toolMode, principal, profiles);
  if (request.approvalMode !== undefined) request.approvalMode = resolveAuthorizedApproval(request.approvalMode, config, principal);
  if (request.capabilities !== undefined) {
    request.capabilities = resolveAuthorizedCapabilities(request.capabilities, config.capabilities, principal);
  }
  return request;
}

function publicSessionOptions(body: Record<string, unknown>): Record<string, unknown> {
  if (body.skillPacks !== undefined) throw new RuntimeError('invalid_request', 'skillPacks was removed; use plugins');
  if (body.tools !== undefined) throw new RuntimeError('invalid_request', 'Executable tools are host-owned; select an authorized tool profile');
  const fields = ['id', 'agent', 'workingDirectory', 'model', 'reasoningEffort', 'system', 'maxIterations', 'contextWindowTokens',
    'toolMode', 'approvalMode', 'capabilities', 'skillPaths', 'plugins', 'contributions', 'metadata'];
  return Object.fromEntries(fields.filter((field) => body[field] !== undefined).map((field) => [field, body[field]]));
}

async function authorizeSessionAssets(
  config: ServerConfig,
  principal: AuthPrincipal | undefined,
  sourceRoot: string,
  rawSkillPaths: unknown,
  rawPlugins: unknown,
): Promise<Pick<RuntimeSessionCreateRequest, 'skillPaths' | 'plugins'>> {
  const skillPaths = optionalStringArray(rawSkillPaths, 'skillPaths')?.map((path) => resolve(sourceRoot, path));
  const plugins = optionalStringArray(rawPlugins, 'plugins');
  for (const path of skillPaths ?? []) await authorizeWorkspace(config, principal, path);

  const normalizedPlugins = await authorizeAgentPluginReferences(getPluginRegistryPath(config), principal, plugins);
  return {
    ...(rawSkillPaths === undefined ? {} : { skillPaths: skillPaths ?? [] }),
    ...(rawPlugins === undefined ? {} : { plugins: normalizedPlugins }),
  };
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim())) {
    throw new RuntimeError('invalid_request', `${field} must be an array of non-empty strings`);
  }
  return value as string[];
}

function resolveAuthorizedToolProfile(
  requested: WorkspaceToolMode,
  principal: AuthPrincipal | undefined,
  profiles: RuntimeToolProfile[],
): WorkspaceToolMode {
  const canonical = OFFICIAL_TOOL_PROFILE_ALIASES[requested as keyof typeof OFFICIAL_TOOL_PROFILE_ALIASES] ?? requested;
  if (canonical !== OFFICIAL_TOOL_PROFILE_ALIASES.none && !profiles.some((profile) => profile.use === canonical)) {
    throw new RuntimeError('invalid_request', `toolMode profile not found: ${requested}`, {
      toolMode: requested,
      availableToolModes: profiles.map((profile) => profile.use),
    });
  }
  if (principal?.allowedToolProfiles && !principal.allowedToolProfiles.includes(canonical)) {
    throw new RuntimeError('permission_denied', 'toolMode is outside the current principal scope', {
      requested: canonical,
      allowed: principal.allowedToolProfiles,
      principal: principal.id,
    });
  }
  return canonical;
}

function resolveAuthorizedApproval(
  requested: RuntimeApprovalMode | undefined,
  config: ServerConfig,
  principal: AuthPrincipal | undefined,
): RuntimeApprovalMode {
  const serverCeiling = config.approvalMode ?? 'interactive';
  const ceiling =
    principal?.approvalMode && APPROVAL_MODE_RANK[principal.approvalMode] < APPROVAL_MODE_RANK[serverCeiling]
      ? principal.approvalMode
      : serverCeiling;
  const value = requested ?? ceiling;
  if (principal) assertWithinApprovalScope(value, ceiling, principal);
  else if (APPROVAL_MODE_RANK[value] > APPROVAL_MODE_RANK[ceiling]) {
    throw new RuntimeError('permission_denied', 'approvalMode exceeds the Server ceiling');
  }
  return value;
}

function resolveAuthorizedCapabilities(
  requested: unknown,
  serverCeiling: RuntimeDefaultCapabilities | undefined,
  principal: AuthPrincipal | undefined,
): RuntimeDefaultCapabilities {
  if (requested !== undefined && !isRecord(requested)) {
    throw new RuntimeError('invalid_request', 'capabilities must be an object');
  }
  const principalCeiling = principal?.capabilities;
  const allowed: Required<RuntimeDefaultCapabilities> = {
    skills: serverCeiling?.skills !== false && principalCeiling?.skills !== false,
    subAgents: serverCeiling?.subAgents !== false && principalCeiling?.subAgents !== false,
    approval: serverCeiling?.approval !== false && principalCeiling?.approval !== false,
  };
  const input = requested ?? {};
  const value = { ...allowed };
  for (const key of ['skills', 'subAgents', 'approval'] as const) {
    const flag = input[key];
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') {
      throw new RuntimeError('invalid_request', `capabilities.${key} must be a boolean`);
    }
    if (flag && !allowed[key]) {
      throw new RuntimeError('permission_denied', `capability is outside the current principal scope: ${key}`, {
        capability: key,
        principal: principal?.id,
      });
    }
    value[key] = flag;
  }
  return value;
}

function resolveAuthorizedContributions(
  requested: unknown,
  config: ServerConfig,
  principal: AuthPrincipal | undefined,
): CortxContributionConfig[] {
  const configured = principalContributionConfigs(config.contributions ?? [], principal);
  if (requested === undefined) return configured;
  if (!Array.isArray(requested)) throw new RuntimeError('invalid_request', 'contributions must be an array');
  const globallyAllowed = new Set((config.contributions ?? []).map((entry) => entry.use));
  const principalAllowed = principal?.allowedContributions ? new Set(principal.allowedContributions) : undefined;
  return requested.map((value, index) => {
    if (!isRecord(value) || typeof value.use !== 'string') {
      throw new RuntimeError('invalid_request', `contributions[${index}].use must be canonical`);
    }
    const canonical = parseCortxContributionReference(value.use).canonicalId;
    if (!globallyAllowed.has(canonical) || (principalAllowed && !principalAllowed.has(canonical))) {
      throw new RuntimeError('permission_denied', 'contribution is outside the current principal scope', {
        contribution: canonical,
        principal: principal?.id,
      });
    }
    if (value.options !== undefined && !isRecord(value.options)) {
      throw new RuntimeError('invalid_request', `contributions[${index}].options must be an object`);
    }
    return { use: canonical, options: value.options } as CortxContributionConfig;
  });
}

async function authorizePluginAdminAction(
  config: ServerConfig,
  principal: AuthPrincipal | undefined,
  action: PluginAdminAction,
): Promise<void> {
  if (action.type !== 'plugin.install' && action.type !== 'source.inspect') return;
  const path = localPluginSourcePath(action.source, getDefaultWorkingDirectory(config));
  if (!path) return;
  try {
    await authorizeWorkspace(config, principal, path);
  } catch (error) {
    if (isRuntimeError(error) && (error.kind === 'invalid_workspace' || error.kind === 'permission_denied')) {
      throw Object.assign(new Error('Local plugin source is outside the authenticated principal workspace roots'), {
        code: 'forbidden',
      });
    }
    throw error;
  }
}

function localPluginSourcePath(source: string, defaultWorkingDirectory: string): string | undefined {
  if (source.startsWith('file:')) {
    try {
      return fileURLToPath(new URL(source));
    } catch {
      throw Object.assign(new Error('Local plugin source must be a valid file URL'), { code: 'invalid_request' });
    }
  }
  if (isAbsolute(source) || source.startsWith('./') || source.startsWith('../')) {
    return resolve(defaultWorkingDirectory, source);
  }
  return undefined;
}

async function assertSessionAccess(c: Context, config: ServerConfig, session: RuntimeSessionInfo): Promise<void> {
  const principal = getAuthPrincipal(c);
  if (!principal?.isAdmin && (!session.creatorPrincipalId || session.creatorPrincipalId !== principal?.id)) {
    throw new RuntimeError('permission_denied', 'Session access is limited to its creator or an administrator', {
      sessionId: session.id,
      principal: principal?.id,
    });
  }
  await authorizeWorkspace(config, principal, session.workingDirectory);
}

async function getAuthorizedSession(
  runtime: CortxRuntime,
  c: Context,
  config: ServerConfig,
  id: string,
): Promise<RuntimeSessionInfo> {
  let session: RuntimeSessionInfo;
  try {
    session = runtime.getSession(id);
  } catch (error) {
    if (!isRuntimeError(error) || error.kind !== 'session_not_found') throw error;
    await runtime.restoreDurableSessions({ autoResume: false });
    session = runtime.getSession(id);
  }
  await assertSessionAccess(c, config, session);
  return session;
}

async function listAuthorizedSessions(runtime: CortxRuntime, c: Context, config: ServerConfig): Promise<RuntimeSessionInfo[]> {
  await runtime.restoreDurableSessions({ autoResume: false });
  const visible: RuntimeSessionInfo[] = [];
  for (const session of runtime.listSessions()) {
    try {
      await assertSessionAccess(c, config, session);
      visible.push(session);
    } catch (error) {
      if (isRuntimeError(error) && (error.kind === 'permission_denied' || error.kind === 'invalid_workspace')) continue;
      throw error;
    }
  }
  return visible;
}

function canReadSessionSummary(
  c: Context,
  config: ServerConfig,
  summary: SessionSummaryProjection,
): boolean {
  const principal = getAuthPrincipal(c);
  if (!principal?.isAdmin && (!summary.creatorPrincipalId || summary.creatorPrincipalId !== principal?.id)) {
    return false;
  }
  const workingDirectory = resolve(summary.workingDirectory);
  return getPrincipalAllowedWorkspaceRoots(config, principal).some((root) => {
    const pathFromRoot = relative(resolve(root), workingDirectory);
    return pathFromRoot === '' || (!pathFromRoot.startsWith('..') && !isAbsolute(pathFromRoot));
  });
}

async function tryAuthorizeDirectory(
  c: Context,
  config: ServerConfig,
  path: string,
): Promise<string | undefined> {
  try {
    const workspace = await authorizeWorkspace(config, getAuthPrincipal(c), path);
    const info = await stat(workspace.workingDirectory);
    if (!info.isDirectory()) return undefined;
    return workspace.workingDirectory;
  } catch (error) {
    if (isRuntimeError(error) && (error.kind === 'permission_denied' || error.kind === 'invalid_workspace')) {
      return undefined;
    }
    return undefined;
  }
}

async function listWorkspaceDirectories(c: Context, config: ServerConfig): Promise<WorkspaceDirectoryListing> {
  const principal = getAuthPrincipal(c);
  const roots = getPrincipalAllowedWorkspaceRoots(config, principal).map((root) => resolve(root));
  const requested = c.req.query('path');
  const workspace = await authorizeWorkspace(config, principal, requested || getDefaultWorkingDirectory(config));
  const current = workspace.workingDirectory;
  let currentInfo: Awaited<ReturnType<typeof stat>>;
  try {
    currentInfo = await stat(current);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RuntimeError('invalid_workspace', `workspace path is not accessible: ${current}`, { cause: message });
  }
  if (!currentInfo.isDirectory()) {
    throw new RuntimeError('invalid_workspace', `workspace path is not a directory: ${current}`, { requested: current });
  }
  const parentPath = dirname(current);
  const parent = parentPath === current ? undefined : await tryAuthorizeDirectory(c, config, parentPath);
  const children = await readdir(current, { withFileTypes: true });
  const entries: WorkspaceDirectoryEntry[] = [];

  for (const child of children) {
    if (!child.isDirectory() && !child.isSymbolicLink()) continue;
    const childPath = resolve(current, child.name);
    const authorized = await tryAuthorizeDirectory(c, config, childPath);
    if (authorized) entries.push({ name: child.name, path: authorized });
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { roots, current, parent, entries };
}

async function installAgentPluginFromBody(c: Context, config: ServerConfig, body: Record<string, unknown>) {
  const id = assertOptionalString(body.id, 'id');
  const source = await authorizedPluginSource(c, config, body);
  if (!source) throw new RuntimeError('invalid_request', 'path or git is required');
  try {
    return projectAgentPlugin(await installAgentPlugin({
    registryPath: getPluginRegistryPath(config),
    source,
    id,
    creatorPrincipalId: getAuthPrincipal(c)?.id,
    isAdmin: getAuthPrincipal(c)?.isAdmin,
    }));
  } catch (error) {
    if (isRuntimeError(error)) throw error;
    throw new RuntimeError('invalid_request', 'Plugin source or inventory is invalid');
  }
}

function pluginActor(c: Context, config: ServerConfig) {
  return { registryPath: getPluginRegistryPath(config), id: c.req.param('id')!, creatorPrincipalId: getAuthPrincipal(c)?.id, isAdmin: getAuthPrincipal(c)?.isAdmin };
}

async function pluginManagementResult<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) { if (isRuntimeError(error)) throw error; throw new RuntimeError('invalid_request', 'Plugin inventory or managed content is invalid; no source paths are exposed'); }
}

async function authorizedPluginSource(c: Context, config: ServerConfig, body: Record<string, unknown>): Promise<PluginSource | undefined> {
  if (body.path !== undefined && body.git !== undefined) throw new RuntimeError('invalid_request', 'Choose either path or git');
  if (body.git !== undefined) {
    // Network installation is separate authority from reading a local workspace.
    if (!getAuthPrincipal(c)?.isAdmin) throw new RuntimeError('permission_denied', 'Remote Git installation requires an administrator');
    if (!isRecord(body.git)) throw new RuntimeError('invalid_request', 'git must be an object');
    return { kind: 'git', url: requireString(body.git.url, 'git.url'), revision: assertOptionalString(body.git.revision, 'git.revision') };
  }
  if (body.path === undefined) return undefined;
  const path = resolve(getDefaultWorkingDirectory(config), requireString(body.path, 'path'));
  const authorized = await authorizeWorkspace(config, getAuthPrincipal(c), path, true);
  return { kind: 'local', path: authorized.realWorkingDirectory };
}

async function updateAuthorizedPlugin(c: Context, config: ServerConfig, body: Record<string, unknown>) {
  const actor = pluginActor(c, config);
  const existing = (await listInstalledAgentPlugins(actor.registryPath)).find((entry) => entry.id === actor.id);
  if (!existing) throw new RuntimeError('invalid_request', 'Plugin is not installed');
  assertAgentPluginOwner(getAuthPrincipal(c), existing);
  const source = await authorizedPluginSource(c, config, body)
    ?? await authorizedPluginSource(c, config, existing.source?.kind === 'git' ? { git: existing.source } : { path: existing.sourcePath });
  try { return projectAgentPlugin(await updateAgentPlugin({ ...actor, source, expectedContentKey: existing.contentKey ?? null })); }
  catch (error) { if (isRuntimeError(error)) throw error; throw new RuntimeError('invalid_request', 'Plugin update failed; the previous installation is unchanged'); }
}

async function launchAuthorizedAgent(
  runtime: CortxRuntime,
  config: ServerConfig,
  c: Context,
  body: Record<string, unknown>,
): Promise<RuntimeSessionInfo> {
  const plugin = requireString(body.plugin, 'plugin');
  const agent = requireString(body.agent, 'agent');
  const prompt = requireString(body.prompt, 'prompt');
  if (body.session !== undefined && !isRecord(body.session)) throw new RuntimeError('invalid_request', 'session must be an object');
  const options = body.session as Record<string, unknown> | undefined ?? {};
  if (options.agent !== undefined) throw new RuntimeError('invalid_request', 'launchAgent session options cannot override agent');
  const plugins = [plugin, ...(optionalStringArray(options.plugins, 'plugins') ?? [])];
  const session = await buildAuthorizedSessionRequest(c, config, { ...options, plugins }, await runtime.listToolProfiles());
  return runtime.launchAgent({ plugin: session.plugins![0], agent, prompt }, session);
}

export function createServerRuntime(config: ServerConfig): ServerRuntimeHandle {
  const app = new Hono();
  const logger = config.logger ?? noopLogger;
  const serverProfileId = resolveServerProfileId(config);
  const canonicalOrigin = resolveServerCanonicalOrigin(config);
  const browserPreviewOrigin = resolveBrowserPreviewOrigin(config);
  const productStorageRoot = resolveServerProductStorageRoot(config);
  const secrets = createServerAdminSecretStore({ config, profileId: serverProfileId, productStorageRoot });
  const pluginHost = config.pluginMcpCredential ? { ...config.pluginHost, mcp: {
    ...config.pluginHost?.mcp,
    headers: async (request: Parameters<NonNullable<McpHostPolicy['headers']>>[0]) => {
      const headers = await config.pluginHost?.mcp?.headers?.(request) ?? {};
      const binding = config.pluginMcpCredential!({ installId: request.installId, resourceId: request.resourceId, sessionId: request.sessionId, destination: request.url.href });
      if (!binding) return headers;
      const credential = await secrets.get(binding.secretId, { profileId: serverProfileId, canonicalOrigin, destination: request.url.href });
      return { ...headers, [binding.header]: `${binding.prefix ?? ''}${credential}` };
    },
  } } : config.pluginHost;

  if (config.host === '0.0.0.0') {
    logger.warn('[server] Binding to 0.0.0.0 — server accessible from network. Ensure TLS is configured.');
  }
  const configuredCommitLog = config.productDomainService?.commitLog ??
    config.runtime?.value.commitLog ??
    config.commitLog;
  const runtime =
    config.runtime?.value ??
    new CortxRuntime({
      maxSessions: config.maxSessions,
      maxEventsPerSession: config.maxEventsPerSession,
      idleTimeoutMs: config.idleTimeoutMs,
      language: config.language,
      model: config.model,
      models: config.models,
      modelCatalog: config.modelCatalog,
      getModelCatalog: config.getModelCatalog,
      system: config.system,
      maxIterations: config.maxIterations,
      turnTimeoutMs: config.turnTimeoutMs,
      modelRequestTimeoutMs: config.modelRequestTimeoutMs,
      contextWindowTokens: config.contextWindowTokens,
      contextWindowSource: config.contextWindowSource,
      projectDomain: config.projectDomain,
      workspaceProviderRequired: config.workspaceProviderRequired ?? true,
      contributions: config.contributions,
      capabilities: config.capabilities,
      defaultWorkingDirectory: config.defaultWorkingDirectory,
      allowedWorkspaceRoots: getRuntimeAllowedWorkspaceRoots(config),
      toolMode: config.toolMode,
      approvalMode: config.approvalMode ?? 'interactive',
      durableStore: config.durableStore,
      ...(configuredCommitLog ? { commitLog: configuredCommitLog } : {}),
      pluginRegistryPath: getPluginRegistryPath(config),
      pluginHost,
      logger,
    });
  const commitLog: AggregateCommitLog = configuredCommitLog ?? runtime.commitLog;
  const ownsRuntime = config.runtime?.ownership !== 'borrowed';
  const productDomainService = config.productDomainService ?? new ProductDomainService(
    new FileProductDomainRepository(resolveServerProductStorageRoot(config)),
    { allowedWorkspaceRoots: getRuntimeAllowedWorkspaceRoots(config), commitLog },
  );
  if (runtime.commitLog !== productDomainService.commitLog) {
    throw new Error('Runtime and ProductDomainService must share one aggregate commit log');
  }
  const workspaceCapabilityScope = config.workbenchDomainService && config.changesDomainService && config.processDomainService && config.browserPreviewDomainService
    ? undefined
    : new CortxHostScope(`server-workbench:${crypto.randomUUID()}`, 'application');
  const workbenchWorkspaceRuntime = workspaceCapabilityScope
    ? new WorkspaceCapabilityRuntime({
      openProvider: (boundary, scope) => openProjectWorkspaceProvider(config.projectDomain, boundary, scope),
    })
    : undefined;
  const resolveCanonicalWorkspace = async ({ project, actor, commandId, source }: {
    project: { workspace: { canonicalPath: string } };
    session?: unknown;
    actor: Parameters<ChangesDomainService['executeQuery']>[1];
    commandId: string;
    source: 'web' | 'http' | 'agent-tool' | 'automation';
  }) => {
    const boundary = await createWorkspaceBoundary({ root: project.workspace.canonicalPath });
    const handshake = await workbenchWorkspaceRuntime!.open(boundary, workspaceCapabilityScope!);
    return {
      capabilities: workbenchWorkspaceRuntime!,
      context: {
        commandId,
        actor,
        boundary,
        provenance: { source, trust: 'untrusted' as const },
        signal: workspaceCapabilityScope!.signal,
      },
      isolation: handshake.advertisement?.platform.isolation ?? 'unavailable',
    };
  };
  const orchestrationService = config.orchestrationService ?? new OrchestrationService({
    repository: new FileOrchestrationRepository(productStorageRoot),
    products: productDomainService,
    sessions: {
      ensure: async ({ sessionId, creatorPrincipalId, projectId, workingDirectory, configuration }) => {
        let session: RuntimeSessionInfo;
        try {
          session = runtime.getSession(sessionId);
        } catch (error) {
          if (!(error instanceof RuntimeError) || error.kind !== 'session_not_found') throw error;
          session = await runtime.createSession({
            id: sessionId,
            creatorPrincipalId,
            workingDirectory,
            ...(typeof configuration.model === 'string' ? { model: configuration.model } : {}),
            ...(typeof configuration.reasoningEffort === 'string' ? { reasoningEffort: configuration.reasoningEffort } : {}),
            ...(typeof configuration.toolMode === 'string' ? { toolMode: configuration.toolMode as WorkspaceToolMode } : {}),
            metadata: { serverProfileId, projectId },
          });
        }
        return {
          sessionId: session.id,
          ownerPrincipalId: creatorPrincipalId,
          profileId: serverProfileId,
          workingDirectory: session.workingDirectory,
        };
      },
    },
    profileId: serverProfileId,
    commitLog,
  });
  let childAgentDomainService: ChildAgentDomainService;
  const loadChildAgentContext = createChildAgentContextLoader({
    products: productDomainService,
    orchestration: orchestrationService,
    runtime,
    service: () => childAgentDomainService,
  });
  childAgentDomainService = config.childAgentDomainService ?? new ChildAgentDomainService({
    products: productDomainService,
    sessions: new RuntimeChildSessionPort(runtime),
    profileId: serverProfileId,
    loadContext: loadChildAgentContext,
  });
  const workbenchDomainService = config.workbenchDomainService ?? new WorkbenchDomainService({
    products: productDomainService,
    artifacts: new FileArtifactRepository(productStorageRoot),
    profileId: serverProfileId,
    resolveWorkspace: resolveCanonicalWorkspace,
    readSessionEvents: async (session) => {
      try {
        return runtime.getEventEnvelopeHistory(session.sessionId);
      } catch {
        return [];
      }
    },
  });
  const changesDomainService = config.changesDomainService ?? new ChangesDomainService({
    products: productDomainService,
    artifacts: new FileArtifactRepository(productStorageRoot),
    proposals: new FileActionProposalRepository(productStorageRoot),
    profileId: serverProfileId,
    resolveWorkspace: resolveCanonicalWorkspace,
    readSessionEvents: async (session) => {
      try {
        return runtime.getEventEnvelopeHistory(session.sessionId);
      } catch {
        return [];
      }
    },
  });
  const processDomainService = config.processDomainService ?? new ProcessDomainService({
    products: productDomainService,
    operations: new FileProcessOperationRepository(productStorageRoot),
    profileId: serverProfileId,
    resolveWorkspace: resolveCanonicalWorkspace,
  });
  const browserPreviewDomainService = config.browserPreviewDomainService ?? new BrowserPreviewDomainService({
    readProcess: (operationId, actor) => processDomainService.readOperation(operationId, actor, 'http'),
    describeEndpoint: async (url, providerProcessId, process, actor, commandId) => {
      const [project, session] = await Promise.all([
        productDomainService.getProject(process.projectId, actor),
        productDomainService.getSession(process.sessionId, actor),
      ]);
      const workspace = await resolveCanonicalWorkspace({ project, session, actor, commandId, source: 'http' });
      return workspace.capabilities.describePreview({ url, providerProcessId }, workspace.context);
    },
  });
  const createPreviewWebSocket = config.browserPreviewWebSocketFactory ?? ((url: string) => new WebSocket(url));
  let activePreviewWebSockets = 0;
  const previewSockets = new Set<PreviewWebSocketData>();
  const websocket: PreviewWebSocketHandler = {
    open(socket) {
      const data = socket.data;
      data.downstream = socket;
      for (const message of data.pendingToDownstream.splice(0)) socket.send(message);
      if (data.upstream.readyState === WebSocket.OPEN) {
        for (const message of data.pendingToUpstream.splice(0)) data.upstream.send(message);
      }
    },
    message(socket, message) {
      const data = socket.data;
      if (webSocketMessageBytes(message) > MAX_PREVIEW_WEBSOCKET_MESSAGE_BYTES) {
        socket.close(1009, 'Preview WebSocket message limit exceeded');
        return;
      }
      if (data.upstream.readyState === WebSocket.OPEN) data.upstream.send(message);
      else if (data.pendingToUpstream.length < MAX_PREVIEW_WEBSOCKET_QUEUE) data.pendingToUpstream.push(message);
      else socket.close(1013, 'Preview WebSocket queue limit exceeded');
    },
    close(socket, code, reason) {
      const data = socket.data;
      data.release();
      if (data.upstream.readyState === WebSocket.OPEN || data.upstream.readyState === WebSocket.CONNECTING) {
        data.upstream.close(code === 1000 ? 1000 : 1011, reason || 'Preview client disconnected');
      }
    },
  };
  const pluginAdminService = new CortxPluginAdminService({
    projectDomain: config.projectDomain,
    limits: config.pluginSubscriptions,
    authorize: (context, grant) => isInternalAdminPluginContext(context) || pluginAdminGrantIsCurrent(context, config, grant),
  });
  const adminPrincipals = new Map(
    configuredAuthPrincipals({ apiKey: config.apiKey, apiKeys: config.apiKeys })
      .map((principal) => [principal.id, principal]),
  );
  const principalForActor = (actor: PortableActorEnvelope) => adminPrincipals.get(actor.principalId);
  const catalogProjection = createServerAdminCatalogProjection({
    profileId: serverProfileId,
    canonicalOrigin,
    listModels: () => listServerModels(config),
    listAgentPlugins: (actor) => listAuthorizedAgentPlugins(getPluginRegistryPath(config), principalForActor(actor)),
    listPluginConnections: async (actor) => (await Promise.all(runtime.listSessions()
      .filter(session => session.creatorPrincipalId === actor.principalId)
      .map(session => runtime.getPluginConnections(session.id)))).flat(),
    listAgentPresets: async (scope: PortableAdminScope, actor: PortableActorEnvelope) => {
      const projectId = scope.type === 'global' ? undefined : scope.projectId;
      const templates = await orchestrationService.executeQuery<PortableTemplateList>({
        kind: 'query',
        protocolVersion: 1,
        queryId: `admin-catalog:${crypto.randomUUID()}`,
        useCaseId: 'uc.template.list',
        actor: {
          principalId: actor.principalId,
          delegationChain: actor.delegationChain.map((hop) => hop.actorId),
        },
        scopes: projectId ? [{ type: 'project', id: projectId }] : [],
        input: projectId ? { projectId } : {},
      }, actor, 'http');
      return templates.templates.flatMap((template) => template.body.agentPreset || template.body.unavailableAgentPreset ? [{
        templateId: template.templateId,
        name: template.name,
        description: template.description,
        revision: template.revision,
        scope: template.scope,
        agentPreset: template.body.agentPreset,
        unavailableAgentPreset: template.body.unavailableAgentPreset,
      }] : []);
    },
    permissionFor: (actor) => {
      const principal = principalForActor(actor);
      return {
        principalId: actor.principalId,
        actorKind: actor.kind,
        executionProfile: actor.executionProfile,
        capabilities: actor.capabilities,
        allowedWorkspaceRoots: getPrincipalAllowedWorkspaceRoots(config, principal),
        allowedContributions: principal?.allowedContributions,
        allowedToolProfiles: principal?.allowedToolProfiles,
        pluginGrants: principal?.pluginGrants,
        approvalMode: principal?.approvalMode,
      };
    },
  });
  const adminDomainService = createAdminDomainComposition({
    config,
    profileId: serverProfileId,
    canonicalOrigin,
    productStorageRoot,
    pluginAdminService,
    catalogProjection,
    secrets,
    resolvePluginContext: async (action, actor) => {
      const principals = configuredAuthPrincipals(config).filter(entry => entry.id === actor.principalId);
      // The portable actor identifies a principal, not its credential. Do not
      // guess a credential's roots/grants when multiple keys share that identity.
      const principal = principals.length === 1 ? principals[0] : undefined;
      if (!actor.authenticated || !principal) throw new AdminDomainError('forbidden', 'A unique current authenticated Extension principal is required');
      try { await authorizePluginAdminAction(config, principal, action); }
      catch (error) {
        if ((error as { code?: string })?.code === 'forbidden') throw new AdminDomainError('forbidden', 'Local plugin source is outside the authenticated principal workspace roots');
        if ((error as { code?: string })?.code === 'invalid_request') throw new AdminDomainError('invalid_request', 'Local plugin source must be a valid file URL');
        throw error;
      }
      return { principalId: principal.id, grants: [...principal.pluginGrants], transport: 'http' };
    },
  });

  app.use('*', async (c, next) => {
    try {
      assertServerRequestSecurity(c, config);
      await next();
    } catch (error) {
      if (isPluginAdminHttpPath(c.req.path)) {
        return pluginAdminErrorResponse(c, pluginAdminHttpAction(c.req.path), error);
      }
      const source = error as { code?: string; message?: string };
      const status = source.code === 'invalid_request' ? 400 : 403;
      return c.json({ error: portableError(source.code ?? 'transport_security', source.message ?? 'Request transport rejected', false) }, status);
    }
  });
  app.use(
    '*',
    cors({
      origin: (origin, c) => (isAllowedOrigin(c, config) ? origin : ''),
    }),
  );
  app.use(
    '*',
    createAuthMiddleware(
      { apiKey: config.apiKey, apiKeys: config.apiKeys },
      {
        allowUnauthenticated: (c) =>
          (c.req.method === 'GET' || c.req.method === 'HEAD') &&
          isBrowserPreviewProxyRequest(c.req.url, browserPreviewOrigin),
        errorResponse: (c, error, status) => {
          if (isPluginAdminHttpPath(c.req.path)) {
            return pluginAdminErrorResponse(c, pluginAdminHttpAction(c.req.path), error);
          }
          return c.json(
            { error: portableError(status === 400 ? 'invalid_request' : 'transport_security', error instanceof Error ? error.message : String(error), false) },
            status,
          );
        },
      },
    ),
  );
  app.use('*', createProtocolRequestLimitMiddleware(config.protocol?.maxRequestBodyBytes));
  mountProtocolBoundary(app, {
    serverProfileId,
    canonicalOrigin,
    runtimeIncarnation: runtime.runtimeIncarnation,
    maxRequestBodyBytes: config.protocol?.maxRequestBodyBytes,
    sessionStreams: config.sessionFeeds,
    projectionStreams: config.projectionFeeds,
  });
  mountOperationRoutes(app, {
    processes: processDomainService,
    browser: browserPreviewDomainService,
    products: productDomainService,
    serverProfileId,
    browserPreviewOrigin,
  });
  mountOrchestrationRoutes(app, { service: orchestrationService, products: productDomainService, serverProfileId });
  mountChildAgentRoutes(app, { service: childAgentDomainService, products: productDomainService });
  mountAdminRoutes(app, { service: adminDomainService });
  const webExtensions = new WebExtensionHost(config.projectDomain, config.webExtensionAssets);
  mountUiRoutes(app, { host: webExtensions, products: productDomainService, serverProfileId });
  mountPluginAdminHttp(app, {
    service: pluginAdminService,
    config,
    authorizeAction: (c, action) => authorizePluginAdminAction(config, getAuthPrincipal(c), action),
    fenceAction: async (c, action) => {
      const reference = c.req.header('X-Cortx-UI-Contribution');
      const generation = c.req.header('X-Cortx-UI-Generation');
      if (reference === undefined && generation === undefined) return;
      if (action.type !== 'plugin.configure' || !reference || !generation || !/^\d+$/.test(generation)) throw new RuntimeError('invalid_request', 'Invalid UI configuration fence');
      const parsed = parseCortxContributionReference(reference);
      if (action.pluginId !== parsed.pluginId) throw new RuntimeError('permission_denied', 'UI configuration owner mismatch');
      const snapshot = await config.projectDomain.registry.snapshot();
      const lease = await config.projectDomain.resolveContribution('web.extension', reference);
      if (lease.generation !== Number(generation) || lease.signal.aborted) throw new RuntimeError('conflict', 'UI configuration generation expired');
      if (action.expectedRevision !== undefined && action.expectedRevision !== snapshot.desiredRevision) throw new RuntimeError('conflict', 'UI configuration revision expired');
      action.expectedRevision = snapshot.desiredRevision;
    },
  });

  // Health check
  app.get('/health', (c) => {
    const sessions = runtime.listSessions();
    return c.json({
      status: 'ok',
      uptime: process.uptime(),
      sessions: sessions.length,
      runningSessions: sessions.filter((session) => session.isRunning).length,
      maxSessions: config.maxSessions,
    });
  });

  mountEventRoutes(app, {
    runtime,
    authorizeSession: (c, sessionId) => getAuthorizedSession(runtime, c, config, sessionId),
    canReadSummary: (c, summary) => canReadSessionSummary(c, config, summary),
    serializeEvent,
    serializeEnvelope,
    serializeEventData,
    serializeEnvelopeData,
    hydrateHistory: hydrateHistoricalFileEditDetails,
    limits: config.sessionFeeds,
  });
  mountProductRoutes(app, {
    productDomain: productDomainService,
    runtime,
    serverProfileId,
    runtimeDomainId: config.projectDomain.runtimeDomainId,
    processes: processDomainService,
    authorizeWorkspace: async (c, path) =>
      (await authorizeWorkspace(config, getAuthPrincipal(c), path)).workingDirectory,
    limits: config.projectionFeeds,
  });
  mountWorkbenchRoutes(app, {
    service: workbenchDomainService,
    products: productDomainService,
  });
  mountChangesRoutes(app, {
    service: changesDomainService,
    products: productDomainService,
  });
  mountSessionRoutes(app, {
    runtime,
    productDomain: productDomainService,
    authorizeSession: (c, sessionId) => getAuthorizedSession(runtime, c, config, sessionId),
    listSessions: (c) => listAuthorizedSessions(runtime, c, config),
    buildCreateRequest: async (c, body) =>
      buildAuthorizedSessionRequest(c, config, body, await runtime.listToolProfiles()),
    buildUpdateRequest: async (c, session, body) =>
      buildAuthorizedSessionUpdateRequest(c, config, session, body, await runtime.listToolProfiles()),
    serializeSkill: serializeSkillInfo,
    serializeChild: serializeChildSession,
  });
  mountCatalogRoutes(app, {
    listModels: () => ({ models: listServerModels(config) }),
    launchAgent: async (c, body) => {
      const session = await launchAuthorizedAgent(runtime, config, c, body);
      return { sessionId: session.id, session };
    },
    listAgents: async (c) => ({ agents: listPluginAgents(await listAuthorizedAgentPlugins(getPluginRegistryPath(config), getAuthPrincipal(c))) }),
    listToolProfiles: async (c) => ({
      toolProfiles: filterToolProfilesForPrincipal(await runtime.listToolProfiles(), getAuthPrincipal(c)),
    }),
    listAgentPlugins: async (c) => ({ plugins: (await listAuthorizedAgentPlugins(getPluginRegistryPath(config), getAuthPrincipal(c))).map(projectAgentPlugin) }),
    installAgentPlugin: async (c, body) => ({ plugin: await installAgentPluginFromBody(c, config, body) }),
    manageAgentPlugin: async (c, body) => pluginManagementResult(async () => ({ plugin: projectAgentPlugin(await manageAgentPlugin({ ...pluginActor(c, config), change: body as AgentPluginChange })) })),
    updateAgentPlugin: async (c, body) => ({ plugin: await updateAuthorizedPlugin(c, config, body) }),
    uninstallAgentPlugin: async (c) => pluginManagementResult(() => uninstallAgentPlugin(pluginActor(c, config))),
    listWorkspaceDirectories: (c) => listWorkspaceDirectories(c, config),
  });

  const automationScheduler = config.automationSchedulerIntervalMs === false ? undefined : setInterval(() => {
    void orchestrationService.runSchedulerTick().catch((error) => logger.error('[server] Automation scheduler tick failed', { error }));
  }, config.automationSchedulerIntervalMs ?? 1_000);
  automationScheduler?.unref?.();

  let closePromise: Promise<void> | undefined;
  return {
    app,
    runtime,
    productDomainService,
    workbenchDomainService,
    changesDomainService,
    processDomainService,
    orchestrationService,
    childAgentDomainService,
    browserPreviewDomainService,
    async handleWebSocketUpgrade(request, server) {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return false;
      if (!isBrowserPreviewProxyRequest(request.url, browserPreviewOrigin)) return false;
      if (activePreviewWebSockets >= MAX_PREVIEW_WEBSOCKETS) return false;
      const scope = browserPreviewRequestScope(request.url, browserPreviewOrigin);
      if (!scope) return false;
      let target: string;
      try {
        target = browserPreviewDomainService.prepareWebSocketByToken(scope.previewId, scope.path).url;
      } catch {
        return false;
      }
      const upstream = createPreviewWebSocket(target);
      upstream.binaryType = 'arraybuffer';
      let released = false;
      const data: PreviewWebSocketData = {
        upstream,
        pendingToDownstream: [],
        pendingToUpstream: [],
        release() {
          if (released) return;
          released = true;
          activePreviewWebSockets = Math.max(0, activePreviewWebSockets - 1);
          previewSockets.delete(data);
        },
      };
      previewSockets.add(data);
      upstream.addEventListener('open', () => {
        for (const message of data.pendingToUpstream.splice(0)) upstream.send(message);
      });
      upstream.addEventListener('message', (event) => {
        const message = typeof event.data === 'string' ? event.data : event.data instanceof ArrayBuffer ? event.data : undefined;
        if (message === undefined || webSocketMessageBytes(message) > MAX_PREVIEW_WEBSOCKET_MESSAGE_BYTES) {
          data.downstream?.close(1009, 'Preview WebSocket message limit exceeded');
          return;
        }
        if (data.downstream) data.downstream.send(message);
        else if (data.pendingToDownstream.length < MAX_PREVIEW_WEBSOCKET_QUEUE) data.pendingToDownstream.push(message);
        else upstream.close(1013, 'Preview WebSocket queue limit exceeded');
      });
      upstream.addEventListener('close', (event) => {
        data.release();
        data.downstream?.close(event.code || 1011, event.reason || 'Preview upstream disconnected');
      });
      upstream.addEventListener('error', () => data.downstream?.close(1011, 'Preview upstream failed'));
      activePreviewWebSockets += 1;
      const upgraded = server.upgrade(request, { data });
      if (!upgraded) {
        data.release();
        upstream.close(1011, 'Preview upgrade rejected');
      }
      return upgraded;
    },
    websocket,
    pluginAdminService,
    adminDomainService,
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        const errors: unknown[] = [];
        if (automationScheduler) clearInterval(automationScheduler);
        for (const data of [...previewSockets]) {
          try {
            data.downstream?.close(1012, 'Server shutting down');
            if (data.upstream.readyState === WebSocket.OPEN || data.upstream.readyState === WebSocket.CONNECTING) {
              data.upstream.close(1012, 'Server shutting down');
            }
          } catch (error) {
            errors.push(error);
          } finally {
            data.release();
          }
        }
        await closeResource(() => webExtensions.close(), errors);
        await closeResource(() => pluginAdminService.close(), errors);
        await closeResource(() => workbenchDomainService.close(), errors);
        await closeResource(() => changesDomainService.close(), errors);
        await closeResource(() => processDomainService.close(), errors);
        await closeResource(async () => browserPreviewDomainService.close(), errors);
        await closeResource(async () => workspaceCapabilityScope?.close(new Error('Server closed')), errors);
        if (ownsRuntime) {
          try {
            await runtime.close();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length) throw new AggregateError(errors, 'Cortx Server close failed');
      })();
      return closePromise;
    },
  };
}

async function closeResource(close: () => void | Promise<void>, errors: unknown[]): Promise<void> {
  try {
    await close();
  } catch (error) {
    errors.push(error);
  }
}

function webSocketMessageBytes(message: string | ArrayBuffer | Uint8Array): number {
  return typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength;
}

export function createServer(config: ServerConfig): Hono {
  return createServerRuntime(config).app;
}
