import { normalizeCommandId, parseApprovalMode, parseOptionalStringArray, parseOptionalPositiveInteger, normalizeContributionConfigs, normalizeModelId, normalizeReasoningEffort, resolveLanguageModelContextWindow, normalizeResponseFormat } from './runtime-config.js';
import { appendPromptHistory, backfillUserMessageEnvelopes, pageEventHistory, restoreSessionEventHistory, parentAttributionFor, type RuntimeEventEnvelopeHistoryPageOptions, type RuntimeEventEnvelopeHistoryPage } from './event-journal/history.js';
export type { RuntimeEventEnvelopeHistoryPageOptions, RuntimeEventEnvelopeHistoryPage } from './event-journal/history.js';
import type { LanguageClient } from '@synax-ai/core';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  AgentDurableRunStore,
  AgentEvent,
  AgentRunCheckpoint,
  ContextUsageSource,
  CortxContributionConfig,
  LanguageMessage,
  Logger,
  RuntimeAgentEventEnvelope,
  RuntimeAgentStreamEnvelope,
  RuntimeAgentStreamFrameEnvelope,
  SkillInfo,
  Tool,
} from '@cortx-ai/sdk';
import {
  AGENT_RUN_CHECKPOINT_SCHEMA_VERSION,
  DEFAULT_MODEL_REQUEST_TIMEOUT_MS,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_TURN_TIMEOUT_MS,
  noopLogger,
  snapshotAgentData,
} from '@cortx-ai/sdk';
import { recoveryCalls } from '@cortx-ai/core';
import { completedBoundary, selectPrefix } from './sessions/fork.js';
import { recoveredMessages, reviewCheckpoint } from './runs/recovery.js';
import { RuntimeError } from './errors.js';
import { DEFAULT_RUNTIME_CAPABILITIES, type RuntimeDefaultCapabilities } from './default-capabilities.js';
import { listRuntimeToolProfiles, parseWorkspaceToolMode, resolveRuntimeToolProfile } from './tool-mount.js';
import type { WorkspaceToolMode } from './workspace-tool-mode.js';
import { resolveWorkspace } from './workspace.js';
import {
  SubAgentSessionStore,
} from './capabilities/index.js';
import type { SubAgentSession } from './capabilities/sub-agent/session-store.js';
import { agentPluginRegistryPath, resolveAgentPluginReferences } from './assets/agent-plugin-registry.js';
import type { PluginPromptResource } from './assets/agent-plugin.js';
import type { PluginExecutionHost } from './assets/plugin-activation.js';
import { pluginPromptResources } from './assets/plugin-prompts.js';
import { agentRoleSystem, bindPluginAgent, parseAgentResourceReference, selectPluginAgent, type RuntimeAgentBinding } from './assets/agent-role.js';
import {
  RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
  isRuntimeDurableRunStore,
  type RuntimeEventEnvelopeSnapshot,
  type RuntimeDurableRunStore,
  type RuntimeSessionSnapshot,
  type RuntimeSubAgentSessionSnapshot,
} from './durable/types.js';
import type {
  ManagedRuntimeSession,
  RuntimeApprovalMode,
  RuntimeCommandOptions,
  RuntimePendingInteraction,
  RuntimeFollowUpAdmission,
  RuntimeSessionCreateRequest,
  RuntimeSessionCopyRequest,
  RuntimeSessionInfo,
  RuntimeSessionLocalState,
  RuntimeSessionUpdateRequest,
} from './session.js';
import { CortxHostScope } from './host-scope.js';
import type { ProjectDomain } from './project-domain.js';
import { RuntimeEventJournal } from './event-journal/event-journal.js';
import {
  AggregateCommitLog,
  type AggregateCommitInput,
} from './commit-log/index.js';
import { RuntimeSessionRegistry, summarizeSessionProjection, sessionSummaryChangeFromCommit } from './sessions/session-registry.js';
import type {
  PendingSessionSummaryChange,
  SessionSummaryBaseline,
  SessionSummaryChange,
  SessionSummaryProjection,
} from './sessions/session-registry.js';
import { RuntimeInputSource } from './sessions/runtime-input-source.js';
import { RuntimeCommandLedger } from './sessions/runtime-command-ledger.js';
import { stableJson } from './serialization/stable-json.js';
import { SessionCommandQueue } from './runs/session-command-queue.js';
import { RuntimeRunCoordinator } from './runs/runtime-run-coordinator.js';
import {
  RuntimeHostFactory,
  type RuntimeHost,
} from './host/runtime-host-factory.js';
import type { WorkspaceCapabilityResource } from './workspaces/index.js';
import {
  addRuntimeSessionUsage,
  restoreRuntimeSessionUsage,
  applyRuntimeSessionEventProjection,
  enrichRuntimeSessionEvent,
  projectRuntimeSession,
  snapshotRuntimeSession,
} from './sessions/session-projector.js';

function sameOptionalStringSet(left: string[] | undefined, right: string[] | undefined): boolean {
  const normalized = (value: string[] | undefined) => value === undefined ? null : [...new Set(value)].sort();
  return stableJson(normalized(left)) === stableJson(normalized(right));
}

export interface CortxRuntimeOptions {
  language: LanguageClient;
  model: string;
  models?: unknown[];
  modelCatalog?: unknown[];
  getModelCatalog?: () => unknown[];
  system?: string;
  maxIterations?: number;
  /** Maximum wall time for one Agent turn, including the Provider stream and tool phase. */
  turnTimeoutMs?: number;
  /** Maximum inactivity between Provider stream events before Core aborts that attempt. */
  modelRequestTimeoutMs?: number;
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  projectDomain?: ProjectDomain;
  workspaceProviderRequired?: boolean;
  contributions?: CortxContributionConfig[];
  tools?: Tool[];
  toolMode?: WorkspaceToolMode;
  approvalMode?: RuntimeApprovalMode;
  capabilities?: RuntimeDefaultCapabilities;
  defaultWorkingDirectory?: string;
  allowedWorkspaceRoots?: string[];
  /** Maximum sessions allowed to run concurrently. Idle loaded sessions do not count toward this limit. */
  maxSessions?: number;
  maxEventsPerSession?: number;
  idleTimeoutMs?: number;
  logger?: Logger;
  durableStore?: AgentDurableRunStore;
  commitLog?: AggregateCommitLog;
  pluginRegistryPath?: string;
  pluginHost?: PluginExecutionHost;
  /** Explicit developer/headless opt-in. Managed runtimes use installed IDs only. */
  allowUninstalledPluginPaths?: boolean;
}

export interface SubscribeOptions {
  replay?: boolean;
}

export interface RuntimeAgentLaunchRequest {
  plugin: string;
  agent: string;
  prompt: string;
}

export interface SubscribeEnvelopeOptions {
  replay?: boolean;
}

export interface RestoreDurableSessionsOptions {
  autoResume?: boolean;
}

export interface RuntimeCleanupFailureInfo {
  id: string;
  owner: string;
  message: string;
}

interface RuntimeSkillMounts {
  skillPaths?: string[];
  plugins?: string[];
  pluginResources?: string[];
  pluginPrompts?: PluginPromptResource[];
}

interface RuntimeSessionHostConfiguration {
  model: string;
  reasoningEffort?: string;
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  toolMode: WorkspaceToolMode;
  toolProfile: string;
  approvalMode: RuntimeApprovalMode;
  requestedCapabilities: RuntimeDefaultCapabilities;
  skillPaths?: string[];
  plugins?: string[];
  pluginResources?: string[];
  pluginPrompts?: PluginPromptResource[];
  metadata?: import('./session.js').RuntimeSessionMetadata;
}

interface InFlightRuntimeCommand {
  kind: string;
  payloadHash: string;
  promise: Promise<unknown>;
}

interface RuntimeCommandContext {
  commandId: string;
  kind: string;
  payloadHash: string;
  expectedRuntimeIncarnation?: string;
  retryOnly: boolean;
}

const MAX_IN_FLIGHT_RUNTIME_COMMANDS = 1_024;

function createSessionId(): string {
  return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function commandPayloadHash(kind: string, payload: unknown): string {
  return createHash('sha256').update(stableJson({ kind, payload })).digest('hex');
}

function isTransientAgentEvent(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: 'text_delta' | 'thinking_delta' | 'tool_progress' | 'agent_progress' }> {
  return event.type === 'text_delta' ||
    event.type === 'thinking_delta' ||
    event.type === 'tool_progress' ||
    event.type === 'agent_progress';
}

export class CortxRuntime {
  readonly runtimeIncarnation = crypto.randomUUID();
  readonly commitLog: AggregateCommitLog;
  private readonly sessionRegistry: RuntimeSessionRegistry<ManagedRuntimeSession>;
  private readonly commandQueue = new SessionCommandQueue();
  private readonly inFlightCommands = new Map<string, InFlightRuntimeCommand>();
  private readonly deletedSessionIds = new Set<string>();
  private readonly applicationScope = new CortxHostScope(`runtime:${crypto.randomUUID()}`, 'application');
  private readonly language: LanguageClient;
  private readonly model: string;
  private readonly modelCatalog: unknown[];
  private readonly getModelCatalog?: () => unknown[];
  private readonly system?: string;
  private readonly maxIterations?: number;
  private readonly turnTimeoutMs: number;
  private readonly modelRequestTimeoutMs: number;
  private readonly contextWindowTokens?: number;
  private readonly contextWindowSource?: ContextUsageSource;
  private readonly projectDomain?: ProjectDomain;
  private readonly contributions: CortxContributionConfig[];
  private readonly tools: Tool[];
  private readonly toolMode: WorkspaceToolMode;
  private readonly approvalMode: RuntimeApprovalMode;
  private readonly capabilities: RuntimeDefaultCapabilities;
  private readonly defaultWorkingDirectory: string;
  private readonly allowedWorkspaceRoots: string[];
  private readonly maxSessions: number;
  private readonly maxEventsPerSession: number;
  private readonly idleTimeoutMs: number;
  private readonly logger: Logger;
  private readonly durableStore?: AgentDurableRunStore;
  private readonly hostFactory: RuntimeHostFactory;
  private readonly runCoordinator: RuntimeRunCoordinator;
  private readonly eventJournal: RuntimeEventJournal;
  private readonly creatingSessionIds = new Set<string>();
  private readonly restoringSessionIds = new Set<string>();
  readonly pluginRegistryPath: string;
  readonly allowUninstalledPluginPaths: boolean;
  private accepting = true;
  private closePromise?: Promise<void>;
  private readonly cleanupFailures = new Map<string, { retry: () => Promise<void>; info: RuntimeCleanupFailureInfo }>();

  constructor(options: CortxRuntimeOptions) {
    this.language = options.language;
    this.model = options.model;
    this.modelCatalog = [...(options.models ?? []), ...(options.modelCatalog ?? [])];
    this.getModelCatalog = options.getModelCatalog;
    this.system = options.system;
    this.maxIterations = options.maxIterations;
    this.turnTimeoutMs = parseOptionalPositiveInteger(options.turnTimeoutMs, 'turnTimeoutMs') ?? DEFAULT_TURN_TIMEOUT_MS;
    this.modelRequestTimeoutMs = parseOptionalPositiveInteger(
      options.modelRequestTimeoutMs,
      'modelRequestTimeoutMs',
    ) ?? DEFAULT_MODEL_REQUEST_TIMEOUT_MS;
    this.contextWindowTokens = parseOptionalPositiveInteger(options.contextWindowTokens, 'contextWindowTokens');
    this.contextWindowSource = options.contextWindowSource;
    this.projectDomain = options.projectDomain;
    this.contributions = options.contributions ?? [];
    this.tools = options.tools ?? [];
    this.toolMode = options.toolMode ?? 'none';
    this.approvalMode = options.approvalMode ?? 'deny';
    this.capabilities = options.capabilities ?? DEFAULT_RUNTIME_CAPABILITIES;
    this.defaultWorkingDirectory = options.defaultWorkingDirectory ?? process.cwd();
    this.allowedWorkspaceRoots = options.allowedWorkspaceRoots ?? [this.defaultWorkingDirectory];
    this.maxSessions = options.maxSessions ?? 10;
    this.maxEventsPerSession = options.maxEventsPerSession ?? 2_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.logger = options.logger ?? noopLogger;
    this.durableStore = options.durableStore;
    const runtimeStore = isRuntimeDurableRunStore(this.durableStore) ? this.durableStore : undefined;
    this.commitLog = options.commitLog ?? new AggregateCommitLog(runtimeStore?.aggregateCommitLogRepository?.());
    this.pluginRegistryPath = options.pluginRegistryPath ?? agentPluginRegistryPath(join(this.defaultWorkingDirectory, '.cortx'));
    this.allowUninstalledPluginPaths = options.allowUninstalledPluginPaths === true;
    this.hostFactory = new RuntimeHostFactory({
      language: this.language,
      tools: this.tools,
      projectDomain: this.projectDomain,
      durableStore: this.durableStore,
      logger: this.logger,
      closeScope: (scope, owner) => this.closeScope(scope, owner),
      workspaceProviderRequired: options.workspaceProviderRequired,
      turnTimeoutMs: this.turnTimeoutMs,
      modelRequestTimeoutMs: this.modelRequestTimeoutMs,
      pluginRegistryPath: this.pluginRegistryPath,
      pluginHost: options.pluginHost,
      allowUninstalledPluginPaths: this.allowUninstalledPluginPaths,
    });
    this.sessionRegistry = new RuntimeSessionRegistry({
      project: (session) => projectRuntimeSession(session, this.runtimeIncarnation),
      feed: {
        currentCursor: () => this.commitLog.currentCursor(),
        publish: (change) => this.publishSessionSummaryChange(change),
        changesAfter: (cursor) => this.sessionSummaryChangesAfter(cursor),
        subscribe: (cursor, callback) => this.subscribeCommittedSessionSummaries(cursor, callback),
      },
    });
    this.runCoordinator = new RuntimeRunCoordinator({
      maxSessions: this.maxSessions,
      commandQueue: this.commandQueue,
      hostFactory: this.hostFactory,
      sessionRegistry: this.sessionRegistry,
      effects: {
        isSessionDeleted: (sessionId) => this.deletedSessionIds.has(sessionId),
        assertSessionMutable: (session) => this.assertSessionMutable(session),
        broadcast: (session, event) => this.broadcast(session, event),
        persist: (session) => this.persistRuntimeSession(session),
        publish: (session) => this.sessionRegistry.changed(session),
        resetIdleTimer: (session) => this.resetIdleTimer(session),
        closeScope: (scope, owner) => this.closeScope(scope, owner),
      },
    });
    const runtimeDurableStore = this.runtimeDurableStore();
    runtimeDurableStore?.acquireOwnership?.();
    this.eventJournal = new RuntimeEventJournal(runtimeDurableStore, {
      onFailure: (sessionId, error) => this.markDurabilityFailure(sessionId, error),
      onRetention: (sessionId, retention) => {
        const session = this.sessionRegistry.get(sessionId);
        if (session) session.eventRetention = retention;
      },
    });
  }

  async createSession(
    request: RuntimeSessionCreateRequest = {},
    options: { inheritResourcesFrom?: string } = {},
  ): Promise<RuntimeSessionInfo> {
    if (request.agent !== undefined) {
      if (options.inheritResourcesFrom) throw new RuntimeError('invalid_request', 'agent cannot be combined with inheritResourcesFrom');
      return this.createAgentSession(request);
    }
    if (options.inheritResourcesFrom) {
      const source = this.requireSession(options.inheritResourcesFrom);
      this.assertSessionMutable(source);
      if (source.creatorPrincipalId !== undefined && request.creatorPrincipalId !== undefined && request.creatorPrincipalId !== source.creatorPrincipalId) {
        throw new RuntimeError('permission_denied', 'Inherited resources cannot change their principal');
      }
      const requestedResources = parseOptionalStringArray(request.pluginResources, 'pluginResources');
      if (source.agentBinding && requestedResources !== undefined && !sameOptionalStringSet(requestedResources, source.pluginResources)) {
        throw new RuntimeError('conflict', 'Create a new Session to change a bound Agent resource selection');
      }
      if (source.pluginResources && requestedResources?.some(id => !source.pluginResources!.includes(id))) {
        throw new RuntimeError('permission_denied', 'Inherited resources cannot expand their parent selection');
      }
      const existing = request.id ? this.sessionRegistry.get(request.id) : undefined;
      const resourceIdentity = (session: ManagedRuntimeSession) => stableJson({
        plugins: session.plugins ?? [], pluginResources: session.pluginResources, skillPaths: session.skillPaths ?? [],
        prompts: session.pluginPrompts ?? [], agent: session.agentBinding,
      });
      if (existing && resourceIdentity(existing) !== resourceIdentity(source)) {
        throw new RuntimeError('conflict', 'Existing Session resources no longer match its parent', { resourceConflict: true });
      }
      return this.createSessionWithResources(
        { ...request, creatorPrincipalId: source.creatorPrincipalId ?? request.creatorPrincipalId, plugins: source.plugins?.slice(),
          pluginResources: request.pluginResources ?? source.pluginResources?.slice(), skillPaths: source.skillPaths?.slice() },
        structuredClone(source.pluginPrompts ?? []), structuredClone(source.agentBinding), source.legacySkillPackReferences?.slice(),
      );
    }
    return this.createSessionWithResources(request);
  }

  private async createSessionWithResources(
    request: RuntimeSessionCreateRequest,
    pluginPrompts?: PluginPromptResource[],
    agentBinding?: RuntimeAgentBinding,
    legacySkillPackReferences?: string[],
    initializeHistory?: (session: ManagedRuntimeSession) => Promise<void>,
  ): Promise<RuntimeSessionInfo> {
    if (!this.accepting) throw new RuntimeError('invalid_request', 'Runtime is closing');
    const id = request.id ?? createSessionId();
    if (this.sessionRegistry.has(id) || this.creatingSessionIds.has(id)) {
      throw new RuntimeError('conflict', `Session already exists: ${id}`, { sessionId: id });
    }
    this.creatingSessionIds.add(id);
    try {
      const durableSession = await this.runtimeDurableStore()?.loadRuntimeSession(id);
      if (durableSession && !this.restoringSessionIds.has(id)) {
        throw new RuntimeError('conflict', `Session id is reserved by durable storage: ${id}`, {
          sessionId: id,
          recovery: 'restore_session',
        });
      }
      return await this.createReservedSession({ ...request, id }, pluginPrompts, agentBinding, legacySkillPackReferences, initializeHistory);
    } finally {
      this.creatingSessionIds.delete(id);
    }
  }

  duplicateSession(
    sourceSessionId: string,
    request: RuntimeSessionCopyRequest = {},
  ): Promise<RuntimeSessionInfo> {
    return this.copySession(sourceSessionId, request, false);
  }

  forkSession(
    sourceSessionId: string,
    request: RuntimeSessionCopyRequest = {},
  ): Promise<RuntimeSessionInfo> {
    return this.commandQueue.run(sourceSessionId, () => this.copySession(sourceSessionId, request, true));
  }

  async forkAt(sessionId: string, point: NonNullable<RuntimeSessionCopyRequest['point']>, options: RuntimeCommandOptions): Promise<RuntimeSessionInfo> {
    if (!options.commandId || !point) throw new RuntimeError('invalid_request', 'A fork point and command ID are required');
    const targetId = await this.runSessionCommand(sessionId, 'fork_at', point, options, async () =>
      (await this.copySession(sessionId, { point }, true)).id);
    return this.getSession(targetId);
  }

  private async copySession(
    sourceSessionId: string,
    request: RuntimeSessionCopyRequest,
    copyHistory: boolean,
  ): Promise<RuntimeSessionInfo> {
    const source = this.requireSession(sourceSessionId);
    this.assertSessionMutable(source);
    if (copyHistory) this.assertSessionIdle(source);
    const point = request.point;
    if (point !== undefined && (!copyHistory || !point || point.expectedRuntimeIncarnation !== this.runtimeIncarnation ||
        point.expectedSequence !== source.nextEventSequence || !Number.isSafeInteger(point.throughSequence)))
      throw new RuntimeError('conflict', 'Fork position is invalid or stale');
    const history = copyHistory ? await this.loadEventEnvelopeHistory(source.id) : [];
    const prefix = point ? selectPrefix(history, source.cortx.messages, point) : undefined;
    return this.createSessionWithResources({
      id: request.id,
      creatorPrincipalId: source.creatorPrincipalId,
      workingDirectory: source.workingDirectory,
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      system: source.system,
      maxIterations: source.maxIterations,
      contextWindowTokens: source.contextWindowTokens,
      tools: source.requestTools,
      toolMode: source.toolMode,
      approvalMode: point && source.approvalMode === 'full-access' ? 'deny' : source.approvalMode,
      capabilities: source.requestedCapabilities,
      skillPaths: source.skillPaths,
      plugins: source.plugins,
      pluginResources: source.pluginResources,
      responseFormat: source.responseFormat,
      contributions: source.contributions,
      metadata: {
        ...(point ? { serverProfileId: source.metadata?.serverProfileId } : structuredClone(source.metadata ?? {})),
        ...structuredClone(request.metadata ?? {}),
        ...(prefix ? { forkedFromSessionId: source.id, forkedThroughSequence: point!.throughSequence, forkedRunId: prefix.runId } : {}),
      },
    }, structuredClone(source.pluginPrompts ?? []), structuredClone(source.agentBinding), source.legacySkillPackReferences?.slice(),
    !copyHistory ? undefined : async target => {
      const targetEnvelopes = (prefix?.events ?? history).map(envelope => {
        const copy = { ...snapshotAgentData(envelope), sessionId: target.id };
        if (prefix && copy.event.type === 'done') delete copy.event.usage;
        if (copy.event.type === 'session_lifecycle') copy.event.sessionId = target.id;
        return copy;
      });
      target.cortx.restoreContext({ messages: prefix?.messages ?? source.cortx.messages,
        compaction: prefix ? undefined : source.cortx.compaction });
      target.promptHistory = prefix?.prompts ?? [...source.promptHistory];
      target.usage = !prefix && source.usage ? structuredClone(source.usage) : undefined;
      target.contextUsage = !prefix && source.contextUsage ? structuredClone(source.contextUsage) : undefined;
      target.runId = prefix?.runId ?? source.runId;
      target.events = targetEnvelopes.map((envelope) => envelope.event);
      target.eventEnvelopes = targetEnvelopes;
      target.nextEventSequence = targetEnvelopes.at(-1)?.sequence ?? 0;
      target.eventRetention = {
        oldestAvailableSequence: targetEnvelopes[0]?.sequence ?? null,
        lastAvailableSequence: targetEnvelopes.at(-1)?.sequence ?? 0,
      };
      target.lastActivityAt = Date.now();

      // Publish neither a session nor a recoverable cursor until all events and the terminal checkpoint exist.
      await this.eventJournal.stageHistory(target.id, targetEnvelopes.map(item => this.eventEnvelopeSnapshot(item)));
      const lastEvent = targetEnvelopes.at(-1)?.event;
      if (lastEvent && target.cortx.messages.length) {
        await this.durableStore?.saveCheckpoint({
          schemaVersion: AGENT_RUN_CHECKPOINT_SCHEMA_VERSION,
          sessionId: target.id,
          runId: target.runId,
          iteration: target.runId,
          kind: 'terminal',
          state: {
            phase: 'fork',
            lastEvent,
            terminal: true,
            messages: target.cortx.messages,
            compaction: target.cortx.compaction,
          },
        });
      }
    });
  }

  private async createReservedSession(
    request: RuntimeSessionCreateRequest & { id: string },
    restoredPluginPrompts?: PluginPromptResource[],
    agentBinding?: RuntimeAgentBinding,
    legacySkillPackReferences?: string[],
    initializeHistory?: (session: ManagedRuntimeSession) => Promise<void>,
  ): Promise<RuntimeSessionInfo> {
    const workspace = await resolveWorkspace({
      requested: request.workingDirectory,
      defaultWorkingDirectory: this.defaultWorkingDirectory,
      allowedRoots: this.allowedWorkspaceRoots,
    });
    const id = request.id;
    this.commandQueue.open(id);
    this.deletedSessionIds.delete(id);

    const model = normalizeModelId(request.model, this.model);
    const reasoningEffort = normalizeReasoningEffort(request.reasoningEffort);
    const maxIterations = request.maxIterations ?? this.maxIterations;
    const requestedContextWindowTokens = parseOptionalPositiveInteger(request.contextWindowTokens, 'contextWindowTokens');
    const modelContextWindowTokens = resolveLanguageModelContextWindow(this.language, model, this.getModelCatalog?.() ?? this.modelCatalog);
    const contextWindowTokens = requestedContextWindowTokens ?? this.contextWindowTokens ?? modelContextWindowTokens;
    const contextWindowSource: ContextUsageSource | undefined =
      requestedContextWindowTokens !== undefined
        ? 'configured'
        : this.contextWindowTokens !== undefined
          ? this.contextWindowSource ?? 'configured'
          : modelContextWindowTokens !== undefined
          ? 'model_metadata'
          : undefined;
    const toolMode = parseWorkspaceToolMode(request.toolMode, this.toolMode);
    const toolProfile = (await resolveRuntimeToolProfile(toolMode, this.projectDomain)).use;
    const approvalMode = parseApprovalMode(request.approvalMode, this.approvalMode);
    const requestedCapabilities = request.capabilities ?? this.capabilities;
    const { skillPaths, plugins, pluginResources, pluginPrompts } = await this.resolveRequestedSkillMounts(request, restoredPluginPrompts);
    const responseFormat = normalizeResponseFormat(request.responseFormat);
    const system = request.system ?? this.system;
    const agentSessions = new SubAgentSessionStore();
    const inputSource = new RuntimeInputSource();
    const scope = this.applicationScope.child(`session:${id}`, 'session');
    const contributions = normalizeContributionConfigs(request.contributions ?? this.contributions);
    let session: ManagedRuntimeSession;
    let host: RuntimeHost;
    try {
      host = await this.hostFactory.create({
        hasUI: () => Boolean(session?.interactionHosts?.size),
        id,
        workingDirectory: workspace.workingDirectory,
        model,
        reasoningEffort,
        system,
        maxIterations,
        contextWindowTokens,
        contextWindowSource,
        toolProfile,
        approvalMode,
        requestedCapabilities,
        skillPaths,
        pluginPrompts,
        plugins,
        pluginResources,
        responseFormat,
        creatorPrincipalId: request.creatorPrincipalId,
        agentBinding,
        requestTools: request.tools ?? [],
        contributions,
        scope,
        mountProjectContributions: false,
        getRunScope: () => session?.runScope,
        agentSessions,
        inputSource,
        onAgentEvent: (event) => {
          void this.broadcast(session, event).catch(() => undefined);
        },
      });
    } catch (error) {
      await scope.close(error).catch(() => undefined);
      throw error;
    }

    const now = Date.now();
    session = {
      id,
      observeSessionLifecycle: event => host.cortx.observe(event),
      creatorPrincipalId: request.creatorPrincipalId,
      cortx: host.cortx,
      createdAt: now,
      lastActivityAt: now,
      workingDirectory: workspace.workingDirectory,
      model,
      reasoningEffort,
      system,
      maxIterations,
      contextWindowTokens,
      contextWindowSource,
      toolMode,
      toolProfile,
      pluginGeneration: host.pluginGeneration,
      workspace: host.workspace,
      approvalMode,
      requestedCapabilities,
      capabilities: host.capabilities,
      skillPaths,
      legacySkillPackReferences,
      plugins,
      pluginResources,
      responseFormat,
      pluginPrompts,
      mountedSkills: host.skills,
      agentBinding,
      promptHistory: [],
      requestTools: request.tools ?? [],
      contributions,
      scope: host.scope,
      events: [],
      eventEnvelopes: [],
      usage: undefined,
      subscribers: new Set(),
      envelopeSubscribers: new Set(),
      streamSubscribers: new Set(),
      idleTimer: undefined,
      isRunning: false,
      runPhase: 'idle',
      sessionHealth: 'healthy',
      pendingInteraction: undefined,
      resumable: false,
      inputSource,
      commandLedger: new RuntimeCommandLedger(),
      pendingSummaryCommits: [],
      runPromise: undefined,
      runId: 0,
      nextEventSequence: 0,
      streamOffset: 0,
      eventRetention: { oldestAvailableSequence: null, lastAvailableSequence: 0 },
      agentSessions,
      contextMetadata: host.contextMetadata,
      metadata: request.metadata,
    };

    host.cortx.onAgentEvent = (event: AgentEvent) => {
      void this.broadcast(session, event).catch(() => undefined);
    };

    if (!this.accepting) {
      await this.closeScope(session.scope, `discarded session while runtime closes:${id}`);
      throw new RuntimeError('invalid_request', 'Runtime is closing');
    }
    try {
      await initializeHistory?.(session);
      await this.persistRuntimeSession(session, undefined, undefined, 'added');
    } catch (error) {
      const durableSnapshot = await Promise.resolve(this.runtimeDurableStore()?.loadRuntimeSession(id)).catch(
        () => undefined,
      );
      if (!durableSnapshot?.pendingSummaryCommits.length) {
        this.deletedSessionIds.add(id);
        await this.eventJournal.delete(id).catch(() => undefined);
      }
      await this.closeScope(session.scope, `failed initial session persistence:${id}`);
      throw error;
    }
    if (!this.accepting) {
      this.deletedSessionIds.add(id);
      await this.eventJournal.delete(id).catch(() => undefined);
      await this.closeScope(session.scope, `discarded persisted session while runtime closes:${id}`);
      throw new RuntimeError('invalid_request', 'Runtime is closing');
    }
    this.sessionRegistry.add(session, { publish: !this.restoringSessionIds.has(id) });
    if (!this.restoringSessionIds.has(id)) {
      await this.hostFactory.notifyPlugins(scope, { session_id: id, cwd: session.workingDirectory, transcript_path: null, hook_event_name: 'SessionStart', source: 'startup' });
      if (!initializeHistory) await this.broadcast(session, { type: 'session_lifecycle', phase: 'created', sessionId: id });
    }
    this.resetIdleTimer(session);
    this.logger.info(`[runtime] Session created: ${id}`);
    return projectRuntimeSession(session, this.runtimeIncarnation);
  }

  listSessions(): RuntimeSessionInfo[] {
    return Array.from(this.sessionRegistry.values()).map((session) =>
      projectRuntimeSession(session, this.runtimeIncarnation));
  }
  /** Derived from this Session's actual live connections, never from a tool-profile name. */
  async getPluginConnections(sessionId: string) {
    return this.hostFactory.pluginConnections(this.sessionRegistry.require(sessionId).scope);
  }

  getSessionWorkspaceCapabilities(sessionId: string): WorkspaceCapabilityResource {
    const workspace = this.requireSession(sessionId).workspace;
    if (!workspace) {
      throw new RuntimeError('capability_unavailable', 'Workspace provider is unavailable for this Session', {
        repair: 'install-or-repair-workspace-tools',
      });
    }
    return workspace;
  }

  getSessionSummaryBaseline(): SessionSummaryBaseline {
    return this.sessionRegistry.baseline();
  }

  async drainPendingSessionSummaryCommits(): Promise<void> {
    await Promise.all([...this.sessionRegistry.values()].map((session) =>
      this.commandQueue.runInternal(session.id, () => this.drainManagedSessionSummaryCommits(session))));
  }

  getSessionSummaryChanges(afterCursor: string): SessionSummaryChange[] {
    return this.sessionRegistry.changesAfter(afterCursor);
  }

  subscribeSessionSummaries(
    afterCursor: string,
    callback: (change: SessionSummaryChange) => void,
  ): () => void {
    return this.sessionRegistry.subscribe(afterCursor, callback);
  }

  private publishSessionSummaryChange(change: PendingSessionSummaryChange): SessionSummaryChange {
    const record = this.commitLog.commit(this.sessionSummaryCommitInput(change));
    return { ...change, cursor: record.globalCommitCursor } as SessionSummaryChange;
  }

  private sessionSummaryChange(
    session: ManagedRuntimeSession,
    type: PendingSessionSummaryChange['type'],
  ): PendingSessionSummaryChange {
    return {
      type,
      sessionId: session.id,
      summary: summarizeSessionProjection(projectRuntimeSession(session, this.runtimeIncarnation)),
    } as PendingSessionSummaryChange;
  }

  private sessionSummaryCommitInput(change: PendingSessionSummaryChange): AggregateCommitInput {
    const contentHash = createHash('sha256').update(stableJson(change)).digest('hex');
    return {
      commitId: `session:${change.sessionId}:${change.type}:${change.summary.projectionAsOfSequence}:${contentHash}`,
      aggregateType: 'session',
      aggregateId: change.sessionId,
      sessionSequence: change.summary.projectionAsOfSequence,
      factType: `session.${change.type}`,
      ...(change.summary.creatorPrincipalId ? { principalId: change.summary.creatorPrincipalId } : {}),
      committedAt: change.summary.lastActivityAt,
      payload: change,
    };
  }

  private sessionSummaryChangesAfter(cursor: string): SessionSummaryChange[] {
    return this.commitLog.changesAfter(cursor)
      .map(sessionSummaryChangeFromCommit)
      .filter((change): change is SessionSummaryChange => change !== undefined);
  }

  private subscribeCommittedSessionSummaries(
    cursor: string,
    callback: (change: SessionSummaryChange) => void,
  ): () => void {
    return this.commitLog.subscribe(cursor, (record) => {
      const change = sessionSummaryChangeFromCommit(record);
      if (change) callback(change);
    });
  }

  async restoreDurableSessions(options: RestoreDurableSessionsOptions = {}): Promise<RuntimeSessionInfo[]> {
    const store = this.runtimeDurableStore();
    if (!store) return [];
    await this.eventJournal.drainAll();

    const restored: RuntimeSessionInfo[] = [];
    for (const snapshot of await store.listRuntimeSessions()) {
      if (this.sessionRegistry.has(snapshot.id) || this.creatingSessionIds.has(snapshot.id)) continue;
      if (this.deletedSessionIds.has(snapshot.id)) continue;
      let session: ManagedRuntimeSession | undefined;
      this.restoringSessionIds.add(snapshot.id);
      try {
        if (await this.repairDurableSessionSummaryOutbox(snapshot) === 'removed') continue;
        const checkpoint = await this.durableStore?.loadCheckpoint(snapshot.id);
        const resumableCheckpoint =
          checkpoint && checkpoint.schemaVersion === AGENT_RUN_CHECKPOINT_SCHEMA_VERSION && !checkpoint.state.terminal
            ? checkpoint
            : undefined;

        const info = await this.createSessionWithResources({
          id: snapshot.id,
          workingDirectory: snapshot.workingDirectory,
          model: snapshot.model,
          reasoningEffort: snapshot.reasoningEffort,
          system: snapshot.system,
          maxIterations: snapshot.maxIterations,
          tools: snapshot.requestTools,
          toolMode: snapshot.toolMode,
          approvalMode: snapshot.approvalMode,
          capabilities: snapshot.capabilities,
          skillPaths: snapshot.skillPaths,
          plugins: snapshot.plugins,
          pluginResources: snapshot.pluginResources,
          responseFormat: snapshot.responseFormat,
          contributions: snapshot.contributions,
          creatorPrincipalId: snapshot.creatorPrincipalId,
          metadata: snapshot.metadata,
        }, snapshot.pluginPrompts ?? [], snapshot.agentBinding, snapshot.legacySkillPackReferences?.slice());
        session = this.requireSession(info.id);
        if (checkpoint?.schemaVersion === AGENT_RUN_CHECKPOINT_SCHEMA_VERSION && checkpoint.state.messages?.length) {
          if (checkpoint.sessionId === snapshot.id) {
            session.cortx.restoreContext({ messages: recoveredMessages(checkpoint), compaction: checkpoint.state.compaction });
          }
        }
        session.createdAt = snapshot.createdAt;
        session.lastActivityAt = snapshot.lastActivityAt;
        session.runId = snapshot.runId;
        session.nextEventSequence = snapshot.nextEventSequence;
        session.streamOffset = 0;
        session.eventRetention = snapshot.eventRetention;
        session.promptHistory = snapshot.promptHistory?.slice(-100) ?? [];
        session.inputSource.replace(
          snapshot.queuedInputs.map((input) =>
            input.state === 'queued' ? { ...input, state: 'interrupted' as const, delivery: 'interrupted' as const } : { ...input },
          ),
        );
        session.commandLedger = new RuntimeCommandLedger(snapshot.commandReceipts ?? []);
        session.pendingSummaryCommits = [];
        session.agentSessions.hydrate(await store.listSubAgentSessions(snapshot.id));
        const eventSnapshots = store.listEventEnvelopes ? await store.listEventEnvelopes(snapshot.id) : [];
        const history = restoreRuntimeSessionUsage(session, eventSnapshots, snapshot.usage);
        const unfinished =
          snapshot.runPhase !== 'idle' ||
          snapshot.pendingInteraction !== undefined ||
          snapshot.queuedInputs.some((input) => input.state === 'queued');
        if (resumableCheckpoint) {
          session.recoveryReview = reviewCheckpoint(resumableCheckpoint, session.id, session.runId);
          // tool_use is preparation, not permission or execution. An updated
          // writer must persist tool_intent before crossing the tool boundary.
          if (!session.recoveryReview && resumableCheckpoint.kind === 'turn_start') {
            const current = eventSnapshots.filter(item => item.runId === snapshot.runId);
            const start = current.map(item => item.event.type).lastIndexOf('turn_start');
            const prepared = current.slice(start + 1).flatMap(({ event }) => event.type === 'tool_use'
              ? [{ id: event.toolCall.toolCallId, tool: event.toolCall.toolName, status: 'not_started' as const }] : []);
            if (prepared.length) session.recoveryReview = prepared;
          }
        } else if (unfinished && !checkpoint) {
          session.recoveryReview = [{ id: '?', tool: 'Checkpoint missing or unreadable', status: 'unknown' }];
        }
        const safeToResume = Boolean(resumableCheckpoint?.state.messages?.length && !session.recoveryReview);
        restoreSessionEventHistory(session, history, unfinished || Boolean(resumableCheckpoint), safeToResume, this.maxEventsPerSession);
        session.sessionHealth = snapshot.sessionHealth;
        if (unfinished || resumableCheckpoint) {
          session.isRunning = false;
          session.runPhase = 'interrupted';
          session.resumable = safeToResume;
          session.pendingInteraction = undefined;
        }
        this.restoringSessionIds.delete(snapshot.id);
        const lastDurableSequence = eventSnapshots.at(-1)?.sequence ?? 0;
        const restoredTerminalEnvelope = session.eventEnvelopes.at(-1);
        await this.persistRuntimeSessionSnapshotOnly(
          session,
          restoredTerminalEnvelope && restoredTerminalEnvelope.sequence > lastDurableSequence
            ? restoredTerminalEnvelope
            : undefined,
        );
        restored.push(projectRuntimeSession(session, this.runtimeIncarnation));
        await this.hostFactory.notifyPlugins(session.scope, { session_id: session.id, cwd: session.workingDirectory, transcript_path: null, hook_event_name: 'SessionStart', source: 'resume' });
        await this.broadcast(session, { type: 'session_lifecycle', phase: 'restored', sessionId: session.id });

        if (options.autoResume && safeToResume && session.sessionHealth !== 'durability_failed') {
          await this.resume(session.id);
        }
      } catch (error) {
        if (session && this.sessionRegistry.get(session.id) === session) {
          if (session.idleTimer) clearTimeout(session.idleTimer);
          this.sessionRegistry.remove(session.id, { publish: false });
          await this.closeScope(session.scope, `failed restored session:${session.id}`);
        }
        this.logger.warn(
          `Failed to restore runtime session "${snapshot.id}": ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        this.restoringSessionIds.delete(snapshot.id);
      }
    }
    return restored;
  }

  async launchAgent(request: RuntimeAgentLaunchRequest, options: RuntimeSessionCreateRequest = {}): Promise<RuntimeSessionInfo> {
    for (const key of ['plugin', 'agent', 'prompt'] as const) {
      if (typeof request?.[key] !== 'string' || !request[key].trim()) throw new RuntimeError('invalid_request', `Agent ${key} must be a non-empty string`);
    }
    if (options.agent !== undefined) throw new RuntimeError('invalid_request', 'launchAgent session options cannot override agent');
    const session = await this.createSession({ ...options, agent: { plugin: request.plugin, id: request.agent } });
    try {
      await this.prompt(session.id, request.prompt);
    } catch (error) {
      await this.deleteSession(session.id).catch((cleanupError) => this.logger.warn(`Failed to discard unstarted Agent session: ${String(cleanupError)}`));
      throw error;
    }
    return this.getSession(session.id);
  }

  private async createAgentSession(request: RuntimeSessionCreateRequest): Promise<RuntimeSessionInfo> {
    const { agent: rawAgent, ...options } = request;
    const selection = parseAgentResourceReference(rawAgent);
    const references = [...new Set([selection.plugin, ...(parseOptionalStringArray(options.plugins, 'plugins') ?? [])])];
    const plugins = await resolveAgentPluginReferences(references, { registryPath: this.pluginRegistryPath, requireInstalled: !this.allowUninstalledPluginPaths });
    const plugin = plugins[0];
    const agent = selectPluginAgent(plugin, selection.id);
    if (options.pluginResources && !options.pluginResources.includes(agent.id)) {
      throw new RuntimeError('permission_denied', 'Selected Plugin resources exclude this Agent');
    }
    const selectedPlugin = options.pluginResources === undefined ? plugin : {
      ...plugin, resources: plugin.resources.filter(resource => options.pluginResources!.includes(resource.id)),
    };
    const binding = bindPluginAgent(agent);
    const hostLimit = parseOptionalPositiveInteger(options.maxIterations ?? this.maxIterations, 'maxIterations') ?? DEFAULT_MAX_ITERATIONS;
    return this.createSessionWithResources({
      ...options,
      plugins: references,
      system: agentRoleSystem(selectedPlugin, agent, options.system ?? this.system),
      model: options.model ?? (agent.model === 'inherit' ? undefined : agent.model),
      maxIterations: Math.min(hostLimit, agent.maxTurns ?? hostLimit),
    }, undefined, binding);
  }

  getSession(sessionId: string): RuntimeSessionInfo {
    return projectRuntimeSession(this.requireSession(sessionId), this.runtimeIncarnation);
  }

  async updateSession(
    sessionId: string,
    request: RuntimeSessionUpdateRequest = {},
    options: RuntimeCommandOptions = {},
  ): Promise<RuntimeSessionInfo> {
    return this.runSessionCommand(
      sessionId,
      'update_session',
      request,
      options,
      () => this.updateSessionNow(sessionId, request),
    );
  }

  private async updateSessionNow(
    sessionId: string,
    request: RuntimeSessionUpdateRequest,
  ): Promise<RuntimeSessionInfo> {
    if ('skillPacks' in request) throw new RuntimeError('invalid_request', 'skillPacks was removed; use plugins');
    const session = this.requireSession(sessionId);
    this.assertSessionMutable(session);
    this.assertSessionIdle(session);
    if (session.agentBinding) {
      const nextSelection = parseOptionalStringArray(request.pluginResources, 'pluginResources');
      const nextPlugins = parseOptionalStringArray(request.plugins, 'plugins');
      if ((nextSelection !== undefined && !sameOptionalStringSet(nextSelection, session.pluginResources)) ||
          (session.pluginResources !== undefined && nextPlugins !== undefined && !sameOptionalStringSet(nextPlugins, session.plugins))) {
        throw new RuntimeError('conflict', 'Create a new Session to change a bound Agent resource selection');
      }
    }
    const model = normalizeModelId(request.model, session.model);
    const modelChanged = model !== session.model;
    const reasoningEffort =
      'reasoningEffort' in request ? normalizeReasoningEffort(request.reasoningEffort) : session.reasoningEffort;
    const toolMode = parseWorkspaceToolMode(request.toolMode, session.toolMode);
    const toolProfile = (await resolveRuntimeToolProfile(toolMode, this.projectDomain)).use;
    const approvalMode = parseApprovalMode(request.approvalMode, session.approvalMode);
    const requestedContextWindowTokens = parseOptionalPositiveInteger(request.contextWindowTokens, 'contextWindowTokens');
    const modelContextWindowTokens = resolveLanguageModelContextWindow(this.language, model, this.getModelCatalog?.() ?? this.modelCatalog);
    const shouldRefreshModelWindow =
      modelChanged && (session.contextWindowSource === 'model_metadata' || session.contextWindowSource === undefined);
    const contextWindowTokens =
      requestedContextWindowTokens ??
      (shouldRefreshModelWindow ? modelContextWindowTokens : session.contextWindowTokens);
    const contextWindowSource: ContextUsageSource | undefined =
      requestedContextWindowTokens !== undefined
        ? 'configured'
        : shouldRefreshModelWindow
          ? modelContextWindowTokens !== undefined
            ? 'model_metadata'
            : undefined
          : session.contextWindowSource;
    const requestedCapabilities = request.capabilities ?? session.requestedCapabilities;
    let skillPaths = session.skillPaths;
    let plugins = session.plugins;
    let pluginResources = session.pluginResources;
    let pluginPrompts = session.pluginPrompts;
    if (request.skillPaths !== undefined || request.plugins !== undefined || request.pluginResources !== undefined) {
      const resolved = await this.resolveRequestedSkillMounts({
        skillPaths: request.skillPaths ?? session.skillPaths,
        plugins: request.plugins ?? session.plugins,
        pluginResources: request.pluginResources ?? session.pluginResources,
      }, request.plugins === undefined && request.pluginResources === undefined ? session.pluginPrompts : undefined);
      skillPaths = resolved.skillPaths;
      plugins = resolved.plugins;
      pluginResources = resolved.pluginResources;
      pluginPrompts = resolved.pluginPrompts;
    }

    const configuration: RuntimeSessionHostConfiguration = {
      model,
      reasoningEffort,
      contextWindowTokens,
      contextWindowSource,
      toolMode,
      toolProfile,
      approvalMode,
      requestedCapabilities,
      skillPaths,
      plugins,
      pluginResources,
      pluginPrompts,
      metadata: request.metadata ?? session.metadata,
    };
    const candidate = await this.createSessionCandidate(session, configuration);
    if (session.runPhase !== 'idle') {
      await this.closeScope(candidate.scope, `discarded busy session candidate:${session.id}`);
      this.assertSessionIdle(session);
    }
    session.lastActivityAt = Date.now();
    await this.cutoverSessionHost(session, candidate, configuration);
    this.resetIdleTimer(session);
    await this.persistRuntimeSession(session);
    this.sessionRegistry.changed(session);
    return projectRuntimeSession(session, this.runtimeIncarnation);
  }

  getEventHistory(sessionId: string): AgentEvent[] {
    return [...this.requireSession(sessionId).events];
  }

  getEventEnvelopeHistory(sessionId: string): RuntimeAgentEventEnvelope[] {
    return [...this.requireSession(sessionId).eventEnvelopes];
  }

  async getEventEnvelopeHistoryPage(
    sessionId: string,
    options: RuntimeEventEnvelopeHistoryPageOptions = {},
  ): Promise<RuntimeEventEnvelopeHistoryPage> {
    const all = await this.loadEventEnvelopeHistory(sessionId);
    return pageEventHistory(all, options);
  }

  async listSessionSkills(sessionId: string): Promise<SkillInfo[]> {
    const session = this.requireSession(sessionId);
    if (session.capabilities.skills === false) return [];
    return structuredClone(session.mountedSkills ?? []);
  }

  async listToolProfiles() {
    return listRuntimeToolProfiles(this.projectDomain);
  }

  resolveToolMode(value?: WorkspaceToolMode): WorkspaceToolMode {
    return parseWorkspaceToolMode(value, this.toolMode);
  }

  /** Local trusted UI hosts borrow this authority; they must not close it. */
  getProjectDomain(): ProjectDomain | undefined { return this.projectDomain; }

  getLocalState(sessionId: string): RuntimeSessionLocalState {
    const session = this.requireSession(sessionId);
    return {
      agentSessions: session.agentSessions,
      getMessages: () => session.cortx.messages,
      replaceMessages: (messages: LanguageMessage[]) => session.cortx.replaceMessages(messages),
    };
  }

  listChildSessions(sessionId: string): SubAgentSession[] {
    return [...this.requireSession(sessionId).agentSessions.getAll().values()];
  }

  getChildSession(sessionId: string, toolCallId: string): SubAgentSession {
    const child = this.requireSession(sessionId).agentSessions.get(toolCallId);
    if (!child) throw new RuntimeError('session_not_found', 'Child session not found', { sessionId, toolCallId });
    return child;
  }

  abortChild(sessionId: string, toolCallId: string, reason = 'Child aborted by runtime'): Promise<SubAgentSession> {
    return this.requireSession(sessionId).agentSessions.abort(toolCallId, reason);
  }

  waitForChild(sessionId: string, toolCallId: string, timeoutMs?: number): Promise<SubAgentSession> {
    return this.requireSession(sessionId).agentSessions.wait(toolCallId, timeoutMs);
  }

  listCleanupFailures(): RuntimeCleanupFailureInfo[] {
    return [...this.cleanupFailures.values()].map((entry) => entry.info);
  }

  async retryCleanup(id: string): Promise<void> {
    const failure = this.cleanupFailures.get(id);
    if (!failure) throw new RuntimeError('invalid_request', 'Cleanup operation not found', { id });
    await failure.retry();
    this.cleanupFailures.delete(id);
  }

  private createCommandContext(
    kind: string,
    payload: unknown,
    options: RuntimeCommandOptions,
  ): RuntimeCommandContext | undefined {
    const commandId = normalizeCommandId(options.commandId);
    if (options.retryOnly !== undefined && typeof options.retryOnly !== 'boolean') {
      throw new RuntimeError('invalid_request', 'retryOnly must be a boolean');
    }
    if (options.retryOnly && (!commandId || typeof options.expectedRuntimeIncarnation !== 'string' || !options.expectedRuntimeIncarnation.trim())) {
      throw new RuntimeError('invalid_request', 'retryOnly requires commandId and expectedRuntimeIncarnation');
    }
    this.assertRuntimeIncarnation(options.expectedRuntimeIncarnation);
    if (!commandId) return undefined;
    return {
      commandId,
      kind,
      payloadHash: commandPayloadHash(kind, payload),
      expectedRuntimeIncarnation: options.expectedRuntimeIncarnation,
      retryOnly: options.retryOnly === true,
    };
  }

  private assertRuntimeIncarnation(expectedRuntimeIncarnation: string | undefined): void {
    if (expectedRuntimeIncarnation === undefined || expectedRuntimeIncarnation === this.runtimeIncarnation) return;
    throw new RuntimeError('conflict', 'Runtime incarnation changed; refresh session state before retrying', {
      expectedRuntimeIncarnation,
      currentRuntimeIncarnation: this.runtimeIncarnation,
    });
  }

  private withInFlightCommand<T>(
    sessionId: string,
    context: RuntimeCommandContext | undefined,
    execute: () => Promise<T>,
  ): Promise<T> {
    if (!context) return execute();
    const key = stableJson([sessionId, context.commandId]);
    const existing = this.inFlightCommands.get(key);
    if (existing) {
      if (existing.kind !== context.kind || existing.payloadHash !== context.payloadHash) {
        return Promise.reject(new RuntimeError(
          'conflict',
          'Command id is already in flight with a different command or payload',
          { commandId: context.commandId, existingKind: existing.kind, requestedKind: context.kind },
        ));
      }
      return existing.promise as Promise<T>;
    }
    if (this.inFlightCommands.size >= MAX_IN_FLIGHT_RUNTIME_COMMANDS) {
      return Promise.reject(new RuntimeError('capacity_exceeded', 'Maximum in-flight Runtime commands reached', {
        maxInFlightCommands: MAX_IN_FLIGHT_RUNTIME_COMMANDS,
      }));
    }

    const promise = Promise.resolve().then(execute);
    this.inFlightCommands.set(key, { kind: context.kind, payloadHash: context.payloadHash, promise });
    void promise.then(
      () => this.inFlightCommands.delete(key),
      () => this.inFlightCommands.delete(key),
    );
    return promise;
  }

  private runSessionCommand<T>(
    sessionId: string,
    kind: string,
    payload: unknown,
    options: RuntimeCommandOptions,
    command: () => T | Promise<T>,
  ): Promise<T> {
    let context: RuntimeCommandContext | undefined;
    try {
      context = this.createCommandContext(kind, options.expectedRunId === undefined
        ? payload : { payload, expectedRunId: options.expectedRunId }, options);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.withInFlightCommand(sessionId, context, () => this.commandQueue.run(sessionId, async () => {
      const session = this.requireSession(sessionId);
      this.assertRuntimeIncarnation(context?.expectedRuntimeIncarnation ?? options.expectedRuntimeIncarnation);
      if (context) {
        const receipt = this.readCommandReceipt(session, context);
        if (receipt) return receipt.result as T;
      }

      if (options.expectedRunId !== undefined && options.expectedRunId !== session.runId)
        throw new RuntimeError('conflict', 'The target run has changed; input was not submitted');
      const result = await command();
      if (context) {
        session.commandLedger.record({
          commandId: context.commandId,
          kind: context.kind,
          payloadHash: context.payloadHash,
          acceptedAt: Date.now(),
          ...(result === undefined ? {} : { result }),
        });
        await this.persistRuntimeSessionSnapshotOnly(session);
      }
      return result;
    }));
  }

  private readCommandReceipt(session: ManagedRuntimeSession, context: RuntimeCommandContext) {
    const receipt = session.commandLedger.get(context.commandId, context.kind, context.payloadHash);
    if (!receipt && context.retryOnly) {
      throw new RuntimeError('conflict', 'Command result is unknown or expired; check current state before explicitly starting a new intent', {
        reason: 'command_receipt_unavailable', commandId: context.commandId,
      });
    }
    return receipt;
  }

  async prompt(sessionId: string, message: string, options: RuntimeCommandOptions = {}): Promise<void> {
    return this.runSessionCommand(sessionId, 'prompt', { message }, options, () => this.promptNow(sessionId, message, options.commandId));
  }

  private async promptNow(sessionId: string, message: string, inputId?: string): Promise<void> {
    const session = this.requireSession(sessionId);
    this.assertSessionMutable(session);
    if (!message?.trim()) throw new RuntimeError('invalid_request', 'Message is required');
    await this.runCoordinator.start(session, () => session.cortx.run(message, inputId), async () => {
      session.promptHistory = appendPromptHistory(session.promptHistory, message);
      await this.broadcast(session, { type: 'user_message', message, source: 'prompt' });
    });
  }

  async resume(sessionId: string, options: RuntimeCommandOptions = {}): Promise<void> {
    return this.runSessionCommand(sessionId, 'resume', {}, options, () => this.resumeNow(sessionId));
  }

  private async resumeNow(sessionId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    this.assertSessionMutable(session);
    if (session.runPhase !== 'interrupted' || !session.resumable) {
      throw new RuntimeError('conflict', 'Session is not resumable', {
        sessionId,
        runPhase: session.runPhase,
        resumable: session.resumable,
      });
    }
    await this.runCoordinator.start(session, () => session.cortx.continue());
  }

  steer(sessionId: string, message: string, options: RuntimeCommandOptions = {}): Promise<void> {
    return this.runSessionCommand(sessionId, 'steer', { message }, options, () => this.steerNow(sessionId, message, options.commandId));
  }

  private async steerNow(sessionId: string, message: string, inputId?: string): Promise<void> {
    const session = this.requireSession(sessionId);
    this.assertSessionMutable(session);
    if (!message?.trim()) throw new RuntimeError('invalid_request', 'Message is required');
    session.lastActivityAt = Date.now();
    if (!session.isRunning || !['running', 'waiting_user', 'waiting_approval'].includes(session.runPhase))
      throw new RuntimeError('conflict', 'Steering requires a running session');
    session.inputSource.admit(inputId ?? crypto.randomUUID(), message, session.nextEventSequence + 1, Date.now(), session.runId, 'steer');
    this.resetIdleTimer(session);
    await this.persistRuntimeSession(session);
    this.sessionRegistry.changed(session);
  }

  followUp(
    sessionId: string,
    message: string,
    inputId: string = crypto.randomUUID(),
    options: RuntimeCommandOptions = {},
  ): Promise<RuntimeFollowUpAdmission> {
    return this.runSessionCommand(
      sessionId,
      'follow_up',
      { inputId, message },
      options,
      () => this.followUpNow(sessionId, message, inputId),
    );
  }

  private async followUpNow(
    sessionId: string,
    message: string,
    inputId: string,
  ): Promise<RuntimeFollowUpAdmission> {
    const session = this.requireSession(sessionId);
    this.assertSessionMutable(session);
    if (!message?.trim()) throw new RuntimeError('invalid_request', 'Message is required');
    if (session.runPhase !== 'running' && session.runPhase !== 'waiting_user' && session.runPhase !== 'waiting_approval') {
      throw new RuntimeError('invalid_request', 'Follow-up requires a running session', {
        sessionId,
        runPhase: session.runPhase,
      });
    }
    const acceptedAt = Date.now();
    const existing = session.inputSource.get(inputId);
    const admission = session.inputSource.admit(
      inputId,
      message,
      session.nextEventSequence + 1,
      acceptedAt,
      session.runId,
    );
    if (existing) return admission;
    session.lastActivityAt = acceptedAt;
    await this.persistRuntimeSession(session);
    this.sessionRegistry.changed(session);
    this.resetIdleTimer(session);
    return { ...admission };
  }

  promoteFollowUp(sessionId: string, inputId: string, options: RuntimeCommandOptions = {}): Promise<void> {
    return this.runSessionCommand(sessionId, 'promote_follow_up', { inputId }, options, async () => {
      const session = this.requireSession(sessionId);
      this.assertSessionMutable(session);
      if (!session.isRunning || !['running', 'waiting_user', 'waiting_approval'].includes(session.runPhase))
        throw new RuntimeError('conflict', 'Steering requires a running session');
      session.inputSource.promote(inputId, session.runId);
      await this.persistRuntimeSession(session);
      this.sessionRegistry.changed(session);
    });
  }

  cancelFollowUp(
    sessionId: string,
    inputId: string,
    options: RuntimeCommandOptions = {},
  ): Promise<boolean> {
    return this.runSessionCommand(
      sessionId,
      'cancel_follow_up',
      { inputId },
      options,
      async () => {
        const session = this.requireSession(sessionId);
        this.assertSessionMutable(session);
        const cancelled = session.inputSource.cancel(inputId);
        if (!cancelled || cancelled.state === 'delivered') return false;
        session.lastActivityAt = Date.now();
        await this.persistRuntimeSession(session);
        this.sessionRegistry.changed(session);
        return true;
      },
    );
  }

  answer(
    sessionId: string,
    toolCallId: string,
    response: string,
    options: RuntimeCommandOptions & { expectedRequest?: RuntimePendingInteraction } = {},
  ): Promise<boolean> {
    return this.runSessionCommand(
      sessionId,
      'answer',
      { toolCallId, response, ...(options.expectedRequest === undefined ? {} : { expectedRequest: options.expectedRequest }) },
      options,
      () => this.answerNow(sessionId, toolCallId, response, options.expectedRequest),
    );
  }

  answerInteraction(sessionId: string, requestId: string, answer: import('@cortx-ai/sdk').InteractionAnswer, options: RuntimeCommandOptions = {}): Promise<boolean> {
    return this.runSessionCommand(sessionId, 'answer', { requestId, answer }, options, () => {
      const session = this.requireSession(sessionId);
      this.assertSessionMutable(session);
      return session.cortx.controller.answerInteraction(requestId, answer);
    });
  }

  private async answerNow(sessionId: string, toolCallId: string, response: string, expectedRequest?: RuntimePendingInteraction): Promise<boolean> {
    const session = this.requireSession(sessionId);
    this.assertSessionMutable(session);
    if (expectedRequest !== undefined && (expectedRequest.requestId !== toolCallId
      || stableJson(session.pendingInteraction ?? null) !== stableJson(expectedRequest))) {
      throw new RuntimeError('conflict', 'Pending request changed before the answer could execute');
    }
    const answered = session.cortx.controller.answerUser(toolCallId, response);
    if (!answered) return false;
    if (session.pendingInteraction?.requestId === toolCallId) session.pendingInteraction = undefined;
    if (session.runPhase === 'waiting_user' || session.runPhase === 'waiting_approval') session.runPhase = 'running';
    await this.broadcast(session, { type: 'user_answer', toolCallId, response });
    return true;
  }

  async abort(sessionId: string, options: RuntimeCommandOptions = {}): Promise<void> {
    const context = this.createCommandContext('abort', options.expectedRunId === undefined
      ? {} : { expectedRunId: options.expectedRunId }, options);
    await this.withInFlightCommand(sessionId, context, () =>
      this.runCoordinator.abort(sessionId, {
        abortReason: 'Run stopped by user',
        pendingQuestionReason: 'Session aborted',
        beforeAbort: async (session) => {
          this.assertRuntimeIncarnation(options.expectedRuntimeIncarnation);
          if (context && this.readCommandReceipt(session, context)) return false;
          if (options.expectedRunId !== undefined && session.runId !== options.expectedRunId)
            throw new RuntimeError('conflict', 'The interrupted run has changed');
          if (session.recoveryReview) {
            if (options.expectedRunId === undefined || session.isRunning)
              throw new RuntimeError('conflict', 'Confirm the interrupted run ID after checking external effects');
            const checkpoint = await this.durableStore?.loadCheckpoint(session.id);
            const messages = checkpoint?.sessionId === session.id ? recoveredMessages(checkpoint) : session.cortx.messages;
            const compaction = checkpoint?.sessionId === session.id ? checkpoint.state.compaction : undefined;
            await this.durableStore?.saveCheckpoint({
              schemaVersion: AGENT_RUN_CHECKPOINT_SCHEMA_VERSION, sessionId, runId: session.runId,
              iteration: checkpoint?.iteration ?? 0, kind: 'terminal',
              state: { phase: 'abandoned', terminal: true, messages, compaction,
                lastEvent: { type: 'error', code: 'user_abort', error: new Error('Recovery abandoned after review') } },
            });
            session.cortx.restoreContext({ messages, compaction });
            session.recoveryReview = undefined;
          }
          return true;
        },
        afterAbort: async (session) => {
          // An abort may stop observation before an external write settles.
          // Never turn it into permission to start another run.
          const checkpoint = await this.durableStore?.loadCheckpoint(session.id);
          const calls = checkpoint && !checkpoint.state.terminal ? recoveryCalls(checkpoint) : [];
          if (calls.some(item => item.status !== 'completed')) {
            session.recoveryReview = calls;
            session.runPhase = 'interrupted';
          }
          if (context) {
            session.commandLedger.record({
              commandId: context.commandId,
              kind: context.kind,
              payloadHash: context.payloadHash,
              acceptedAt: Date.now(),
            });
          }
          await this.broadcast(session, {
            type: 'error',
            code: 'user_abort',
            error: new Error('Run stopped by user'),
          });
        },
      }));
    const session = this.sessionRegistry.get(sessionId);
    if (session) this.resetIdleTimer(session);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.commandQueue.seal(sessionId);
    const session = this.requireSession(sessionId);
    await this.destroy(session, { deleteDurable: true });
    this.logger.info(`[runtime] Session deleted: ${sessionId}`);
  }

  attachInteractionHost(sessionId: string): () => void {
    const session = this.requireSession(sessionId);
    const key = Symbol('ui-channel');
    (session.interactionHosts ??= new Set()).add(key);
    return () => {
      if (!session.interactionHosts?.delete(key)) return;
      if (!session.interactionHosts.size) session.cortx.controller.rejectPendingQuestions('UI channel disconnected');
    };
  }

  subscribe(sessionId: string, callback: (event: AgentEvent) => void, options: SubscribeOptions = {}): () => void {
    const session = this.requireSession(sessionId);
    if (options.replay ?? true) {
      for (const event of [...session.events]) this.safeNotify(() => callback(event));
    }
    session.subscribers.add(callback);
    return () => session.subscribers.delete(callback);
  }

  subscribeEnvelopes(
    sessionId: string,
    callback: (event: RuntimeAgentEventEnvelope) => void,
    options: SubscribeEnvelopeOptions = {},
  ): () => void {
    const session = this.requireSession(sessionId);
    if (options.replay ?? true) {
      for (const event of [...session.eventEnvelopes]) this.safeNotify(() => callback(event));
    }
    session.envelopeSubscribers.add(callback);
    return () => session.envelopeSubscribers.delete(callback);
  }

  subscribeStream(
    sessionId: string,
    callback: (event: RuntimeAgentStreamEnvelope) => void,
    options: SubscribeEnvelopeOptions = {},
  ): () => void {
    const session = this.requireSession(sessionId);
    if (options.replay ?? true) {
      for (const event of [...session.eventEnvelopes]) this.safeNotify(() => callback(event));
    }
    session.streamSubscribers.add(callback);
    return () => session.streamSubscribers.delete(callback);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.accepting = false;
    this.closePromise = (async () => {
      const errors: unknown[] = [];
      await this.commandQueue.sealAll();
      for (const session of [...this.sessionRegistry.values()]) {
        try {
          await this.destroy(session);
        } catch (error) {
          errors.push(error);
        }
      }
      await this.eventJournal.drainAll();
      try {
        await this.applicationScope.close(new Error('Runtime closed'));
      } catch (error) {
        errors.push(error);
      }
      try {
        await this.runtimeDurableStore()?.releaseOwnership?.();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length) throw new AggregateError(errors, 'Cortx Runtime close failed');
    })();
    return this.closePromise;
  }

  private async createSessionCandidate(
    session: ManagedRuntimeSession,
    configuration: RuntimeSessionHostConfiguration,
  ): Promise<RuntimeHost> {
    const scope = this.applicationScope.child(`session:${session.id}:candidate:${crypto.randomUUID()}`, 'session');
    try {
      return await this.hostFactory.create({
      hasUI: () => Boolean(session.interactionHosts?.size),
      id: session.id,
      workingDirectory: session.workingDirectory,
      model: configuration.model,
      reasoningEffort: configuration.reasoningEffort,
      system: session.system,
      maxIterations: session.maxIterations,
      contextWindowTokens: configuration.contextWindowTokens,
      contextWindowSource: configuration.contextWindowSource,
      toolProfile: configuration.toolProfile,
      approvalMode: configuration.approvalMode,
      requestedCapabilities: configuration.requestedCapabilities,
      skillPaths: configuration.skillPaths,
      pluginPrompts: configuration.pluginPrompts,
      plugins: configuration.plugins,
      pluginResources: configuration.pluginResources,
      responseFormat: session.responseFormat,
      creatorPrincipalId: session.creatorPrincipalId,
      agentBinding: session.agentBinding,
      requestTools: session.requestTools,
      contributions: session.contributions,
      scope,
      mountProjectContributions: false,
      getRunScope: () => session.runScope,
      agentSessions: session.agentSessions,
      inputSource: session.inputSource,
      onAgentEvent: (event) => {
        void this.broadcast(session, event).catch(() => undefined);
      },
      });
    } catch (error) {
      await scope.close(error).catch(() => undefined);
      throw error;
    }
  }

  private async cutoverSessionHost(
    session: ManagedRuntimeSession,
    host: RuntimeHost,
    configuration: RuntimeSessionHostConfiguration,
  ): Promise<void> {
    host.cortx.restoreContext({ messages: session.cortx.messages, compaction: session.cortx.compaction });
    const previousScope = session.scope;
    session.cortx = host.cortx;
    session.observeSessionLifecycle = event => host.cortx.observe(event);
    session.scope = host.scope;
    session.model = configuration.model;
    session.reasoningEffort = configuration.reasoningEffort;
    session.contextWindowTokens = configuration.contextWindowTokens;
    session.contextWindowSource = configuration.contextWindowSource;
    session.toolMode = configuration.toolMode;
    session.toolProfile = configuration.toolProfile;
    session.approvalMode = configuration.approvalMode;
    session.requestedCapabilities = configuration.requestedCapabilities;
    session.skillPaths = configuration.skillPaths;
    session.plugins = configuration.plugins;
    session.pluginResources = configuration.pluginResources;
    session.pluginPrompts = configuration.pluginPrompts;
    session.mountedSkills = host.skills;
    session.metadata = configuration.metadata;
    session.capabilities = host.capabilities;
    session.contextMetadata = host.contextMetadata;
    session.pluginGeneration = host.pluginGeneration;
    session.workspace = host.workspace;
    await this.closeScope(previousScope, `replaced session host:${session.id}`);
  }

  private async closeScope(scope: CortxHostScope, owner: string): Promise<void> {
    try {
      await scope.close(new Error(owner));
    } catch (error) {
      this.recordCleanupFailure(owner, error, () => scope.retryFailedCleanup());
    }
  }

  private recordCleanupFailure(owner: string, error: unknown, retry: () => Promise<void>): void {
    const id = `cleanup:${crypto.randomUUID()}`;
    this.cleanupFailures.set(id, {
      retry,
      info: { id, owner, message: error instanceof Error ? error.message : String(error) },
    });
  }

  private async broadcast(session: ManagedRuntimeSession, event: AgentEvent): Promise<void> {
    if (!this.sessionRegistry.has(session.id)) return;
    session.lastActivityAt = Date.now();
    if (event.type === 'error' && this.durableStore && session.isRunning) {
      const checkpoint = await this.durableStore.loadCheckpoint(session.id);
      if (checkpoint && !checkpoint.state.terminal)
        session.recoveryReview = reviewCheckpoint(checkpoint, session.id, session.runId);
    }
    const enrichedEvent = enrichRuntimeSessionEvent(session, event.type === 'done' && session.isRunning
      ? { ...event, boundary: completedBoundary(session.cortx.messages) } : event);
    applyRuntimeSessionEventProjection(session, enrichedEvent, this.runtimeIncarnation);
    if (isTransientAgentEvent(enrichedEvent)) {
      const frame: RuntimeAgentStreamFrameEnvelope = {
        kind: 'frame',
        offset: ++session.streamOffset,
        afterSequence: session.nextEventSequence,
        timestamp: session.lastActivityAt,
        sessionId: session.id,
        runId: session.runId,
        runtimeIncarnation: this.runtimeIncarnation,
        event: enrichedEvent,
      };
      for (const subscriber of session.subscribers) {
        this.safeNotify(() => subscriber(enrichedEvent));
      }
      for (const subscriber of session.streamSubscribers) {
        this.safeNotify(() => subscriber(frame));
      }
      if (enrichedEvent.type === 'agent_progress') {
        const subAgent = session.agentSessions.snapshot(enrichedEvent.toolCallId);
        if (subAgent) await this.persistRuntimeSessionSnapshotOnly(session, undefined, subAgent);
      }
      return;
    }
    const envelope: RuntimeAgentEventEnvelope = {
      sequence: ++session.nextEventSequence,
      timestamp: session.lastActivityAt,
      sessionId: session.id,
      runId: session.runId,
      event: enrichedEvent,
      parent: parentAttributionFor(session, enrichedEvent),
    };
    if (enrichedEvent.type === 'done') {
      session.contextUsage = enrichedEvent.context;
      if (enrichedEvent.usage) session.usage = addRuntimeSessionUsage(session.usage, enrichedEvent.usage);
      else if (session.usage) session.usage = { ...session.usage, context: undefined };
    }
    session.events.push(enrichedEvent);
    session.eventEnvelopes.push(envelope);
    if (session.events.length > this.maxEventsPerSession) {
      session.events.splice(0, session.events.length - this.maxEventsPerSession);
    }
    if (session.eventEnvelopes.length > this.maxEventsPerSession) {
      session.eventEnvelopes.splice(0, session.eventEnvelopes.length - this.maxEventsPerSession);
    }
    session.eventRetention = this.runtimeDurableStore()
      ? {
          oldestAvailableSequence: session.eventRetention.oldestAvailableSequence ?? envelope.sequence,
          lastAvailableSequence: envelope.sequence,
        }
      : {
          oldestAvailableSequence: session.eventEnvelopes[0]?.sequence ?? null,
          lastAvailableSequence: session.eventEnvelopes.at(-1)?.sequence ?? 0,
        };
    const subAgentSnapshot =
      enrichedEvent.type === 'agent_started' ||
      enrichedEvent.type === 'agent_completed'
        ? session.agentSessions.snapshot(enrichedEvent.toolCallId)
        : undefined;
    const persistence = this.persistRuntimeSession(session, envelope, subAgentSnapshot);
    await persistence;
    if (enrichedEvent.type === 'session_lifecycle') session.observeSessionLifecycle?.(enrichedEvent);
    this.sessionRegistry.changed(session);
    for (const subscriber of session.subscribers) {
      this.safeNotify(() => subscriber(enrichedEvent));
    }
    for (const subscriber of session.envelopeSubscribers) {
      this.safeNotify(() => subscriber(envelope));
    }
    for (const subscriber of session.streamSubscribers) {
      this.safeNotify(() => subscriber(envelope));
    }
    if (enrichedEvent.type === 'follow_up' && enrichedEvent.inputId) {
      session.promptHistory = appendPromptHistory(session.promptHistory, enrichedEvent.message);
      await this.broadcast(session, {
        type: 'user_message',
        message: enrichedEvent.message,
        source: 'follow_up',
      });
    }
  }

  private resetIdleTimer(session: ManagedRuntimeSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (!this.sessionRegistry.has(session.id)) return;
      if (session.isRunning || !['idle', 'interrupted'].includes(session.runPhase)) {
        this.resetIdleTimer(session);
        return;
      }
      const inactiveFor = Date.now() - session.lastActivityAt;
      if (inactiveFor < this.idleTimeoutMs) {
        this.resetIdleTimer(session);
        return;
      }
      this.logger.info(`[runtime] Session idle timeout: ${session.id}`);
      void this.destroy(session).catch((error) => {
        this.recordCleanupFailure(`idle session destroy:${session.id}`, error, () => this.destroy(session));
      });
    }, this.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  private safeNotify(callback: () => unknown): void {
    try {
      const result = callback();
      if (result instanceof Promise) void result.catch(() => {});
    } catch {
      /* subscriber errors should not break the runtime */
    }
  }

  private async destroy(session: ManagedRuntimeSession, options: { deleteDurable?: boolean } = {}): Promise<void> {
    await this.commandQueue.seal(session.id);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    try {
      await this.runCoordinator.abort(session.id, {
        abortReason: 'Session cleaned up',
        pendingQuestionReason: 'Session destroyed',
        internal: true,
      });
      // Background children can outlive the parent run, so idle Session teardown
      // must still drain them even when the run coordinator has nothing to abort.
      await session.agentSessions.abortRunning('Session destroyed');
    } catch (error) {
      if (!this.eventJournal.failure(session.id)) throw error;
    }
    await this.commandQueue.runInternal(session.id, async () => {
      await this.hostFactory.notifyPlugins(session.scope, { session_id: session.id, cwd: session.workingDirectory, transcript_path: null, hook_event_name: 'SessionEnd', reason: 'closed' });
      if (!this.eventJournal.failure(session.id)) await this.broadcast(session, { type: 'session_lifecycle', phase: 'closed', sessionId: session.id });
      await this.closeScope(session.scope, `destroyed session:${session.id}`);
      session.subscribers.clear();
      session.envelopeSubscribers.clear();
      session.streamSubscribers.clear();
      session.isRunning = false;
      session.runPhase = 'idle';
      session.pendingInteraction = undefined;
      if (this.eventJournal.failure(session.id)) {
        this.sessionRegistry.remove(session.id);
        if (options.deleteDurable) {
          this.deletedSessionIds.add(session.id);
          await this.eventJournal.delete(session.id);
        }
        return;
      }
      if (options.deleteDurable) {
        await this.persistRuntimeSession(session, undefined, undefined, 'removed', true);
        this.sessionRegistry.remove(session.id);
        this.deletedSessionIds.add(session.id);
        await this.eventJournal.delete(session.id);
      } else {
        await this.persistRuntimeSession(session, undefined, undefined, 'removed');
        this.sessionRegistry.remove(session.id);
      }
    });
  }

  private requireSession(sessionId: string): ManagedRuntimeSession {
    return this.sessionRegistry.require(sessionId);
  }

  private assertSessionIdle(session: ManagedRuntimeSession): void {
    if (session.runPhase === 'idle') return;
    throw new RuntimeError('session_busy', 'Session configuration can only change while idle', {
      sessionId: session.id,
      runPhase: session.runPhase,
    });
  }

  private assertSessionMutable(session: ManagedRuntimeSession): void {
    if (session.recoveryReview) throw new RuntimeError('conflict',
      'Check interrupted tool calls and explicitly abandon the interrupted run first');
    if (session.sessionHealth !== 'durability_failed') return;
    throw new RuntimeError('runtime_failure', 'Session durability failed; delete the session before creating new work', {
      sessionId: session.id,
      sessionHealth: session.sessionHealth,
      cause: this.eventJournal.failure(session.id)?.message,
    });
  }

  private runtimeDurableStore(): RuntimeDurableRunStore | undefined {
    return isRuntimeDurableRunStore(this.durableStore) ? this.durableStore : undefined;
  }

  private async loadEventEnvelopeHistory(sessionId: string): Promise<RuntimeAgentEventEnvelope[]> {
    const session = this.requireSession(sessionId);
    const bySequence = new Map<number, RuntimeAgentEventEnvelope>();
    const store = this.runtimeDurableStore();
    const snapshots = store?.listEventEnvelopes ? await store.listEventEnvelopes(sessionId) : [];

    for (const snapshot of snapshots) {
      if (snapshot.sessionId !== sessionId) continue;
      bySequence.set(snapshot.sequence, {
        sequence: snapshot.sequence,
        timestamp: snapshot.timestamp,
        sessionId: snapshot.sessionId,
        runId: snapshot.runId,
        event: snapshot.event,
        parent: parentAttributionFor(session, snapshot.event) ?? snapshot.parent,
      });
    }

    for (const envelope of session.eventEnvelopes) {
      bySequence.set(envelope.sequence, envelope);
    }

    return backfillUserMessageEnvelopes(session, [...bySequence.values()].sort((a, b) => a.sequence - b.sequence));
  }

  private eventEnvelopeSnapshot(envelope: RuntimeAgentEventEnvelope): RuntimeEventEnvelopeSnapshot {
    return {
      schemaVersion: RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION,
      ...envelope,
    };
  }

  private persistRuntimeSession(
    session: ManagedRuntimeSession,
    envelope?: RuntimeAgentEventEnvelope,
    subAgent?: RuntimeSubAgentSessionSnapshot,
    summaryType: PendingSessionSummaryChange['type'] = 'updated',
    retainPendingSummaryCommits = false,
  ): Promise<void> {
    if (!this.runtimeDurableStore()) return Promise.resolve();
    if (this.deletedSessionIds.has(session.id) || this.restoringSessionIds.has(session.id)) return Promise.resolve();
    return this.persistRuntimeSessionWithSummaryOutbox(
      session,
      envelope,
      subAgent,
      summaryType,
      retainPendingSummaryCommits,
    );
  }

  private persistRuntimeSessionSnapshotOnly(
    session: ManagedRuntimeSession,
    envelope?: RuntimeAgentEventEnvelope,
    subAgent?: RuntimeSubAgentSessionSnapshot,
  ): Promise<void> {
    if (!this.runtimeDurableStore()) return Promise.resolve();
    if (this.deletedSessionIds.has(session.id) || this.restoringSessionIds.has(session.id)) return Promise.resolve();
    return this.eventJournal.commit({
      snapshot: snapshotRuntimeSession(session, this.runtimeIncarnation),
      envelope: envelope ? this.eventEnvelopeSnapshot(envelope) : undefined,
      subAgent,
    });
  }

  private async persistRuntimeSessionWithSummaryOutbox(
    session: ManagedRuntimeSession,
    envelope: RuntimeAgentEventEnvelope | undefined,
    subAgent: RuntimeSubAgentSessionSnapshot | undefined,
    summaryType: PendingSessionSummaryChange['type'],
    retainPendingSummaryCommits: boolean,
  ): Promise<void> {
    const pending = this.sessionSummaryCommitInput(this.sessionSummaryChange(session, summaryType));
    if (!session.pendingSummaryCommits.some((commit) => commit.commitId === pending.commitId)) {
      session.pendingSummaryCommits.push(pending);
    }
    await this.eventJournal.commit({
      snapshot: snapshotRuntimeSession(session, this.runtimeIncarnation),
      envelope: envelope ? this.eventEnvelopeSnapshot(envelope) : undefined,
      subAgent,
    });
    await this.drainManagedSessionSummaryCommits(session, retainPendingSummaryCommits);
  }

  private async drainManagedSessionSummaryCommits(
    session: ManagedRuntimeSession,
    retainPendingSummaryCommits = false,
  ): Promise<void> {
    if (session.pendingSummaryCommits.length === 0) return;
    for (const pending of session.pendingSummaryCommits) this.commitLog.commit(pending);
    if (retainPendingSummaryCommits) return;
    const cleared = snapshotRuntimeSession(session, this.runtimeIncarnation);
    cleared.pendingSummaryCommits = [];
    await this.eventJournal.saveSnapshot(cleared);
    session.pendingSummaryCommits = [];
  }

  private async repairDurableSessionSummaryOutbox(
    snapshot: RuntimeSessionSnapshot,
  ): Promise<'active' | 'removed'> {
    if (snapshot.pendingSummaryCommits.length === 0) return 'active';
    for (const pending of snapshot.pendingSummaryCommits) this.commitLog.commit(pending);
    if (snapshot.pendingSummaryCommits.some((pending) => pending.factType === 'session.removed')) {
      this.deletedSessionIds.add(snapshot.id);
      await this.eventJournal.delete(snapshot.id);
      return 'removed';
    }
    await this.eventJournal.saveSnapshot({ ...snapshot, pendingSummaryCommits: [] });
    return 'active';
  }

  private markDurabilityFailure(sessionId: string, error: Error): void {
    const session = this.sessionRegistry.get(sessionId);
    if (session) {
      session.sessionHealth = 'durability_failed';
      this.sessionRegistry.changed(session);
    }
    this.logger.warn(`Durability failed for runtime session "${sessionId}": ${error.message}`);
  }

  private async resolveRequestedSkillMounts(request: {
    skillPaths?: unknown;
    plugins?: unknown;
    pluginResources?: unknown;
  }, restoredPluginPrompts?: PluginPromptResource[]): Promise<RuntimeSkillMounts> {
    if ('skillPacks' in request) throw new RuntimeError('invalid_request', 'skillPacks was removed; use plugins');
    const requestedSkillPaths = parseOptionalStringArray(request.skillPaths, 'skillPaths');
    const plugins = parseOptionalStringArray(request.plugins, 'plugins');
    const selected = parseOptionalStringArray(request.pluginResources, 'pluginResources');
    const pluginResources = selected === undefined ? undefined : [...new Set(selected)];
    let pluginPrompts: PluginPromptResource[];
    if (restoredPluginPrompts === undefined) {
      const resolved = await resolveAgentPluginReferences(plugins, { registryPath: this.pluginRegistryPath, requireInstalled: !this.allowUninstalledPluginPaths });
      const known = new Set(resolved.flatMap(plugin => plugin.resources.map(resource => resource.id)));
      if (pluginResources?.some(id => !known.has(id))) throw new RuntimeError('invalid_request', 'Unknown or excluded Plugin resource');
      pluginPrompts = pluginPromptResources(resolved, pluginResources);
    } else {
      pluginPrompts = structuredClone(restoredPluginPrompts.filter(resource => pluginResources === undefined || pluginResources.includes(resource.id)));
    }
    return {
      skillPaths: requestedSkillPaths?.length ? requestedSkillPaths : undefined,
      plugins,
      pluginResources,
      pluginPrompts,
    };
  }

}
