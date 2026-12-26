import type { AgentCatalogEntry, AgentPluginCatalogEntry, AgentPluginChange, LanguageMessage } from '@cortx-ai/sdk';
import { realpath } from 'node:fs/promises';
import type {
  RuntimeDefaultCapabilities,
  WorkspaceToolMode,
} from '@cortx-ai/runtime';
import {
  CortxRuntime,
  awaitHostOperation,
  SubAgentSessionStore,
  listPluginAgents,
  projectAgentPlugin,
  installAgentPlugin,
  manageAgentPlugin,
  updateAgentPlugin,
  uninstallAgentPlugin,
  listInstalledAgentPlugins,
  resolveWorkspace,
  type RuntimeSessionCreateRequest,
  type RuntimeSessionInfo,
} from '@cortx-ai/runtime';
import { RemoteRuntimeClient } from './remote-client.js';
import { forkPreviews, type ForkPreview } from '@cortx-ai/client';
import type { ClientCommandIntent, PendingQuestion, WebPendingInteraction } from '@cortx-ai/client';

export type TuiRuntimeMode = 'local' | 'remote';
export type TuiAgentInfo = AgentCatalogEntry;
export type TuiAgentPluginInfo = AgentPluginCatalogEntry;

export interface TuiEventSubscription {
  close(): Promise<void>;
  ready?: Promise<void>;
}
export interface TuiProjectionCallbacks {
  onReset?(session: RuntimeSessionInfo): void;
  onReplayComplete?(session: RuntimeSessionInfo): void;
}

export interface TuiSessionAdapter {
  readonly projectDomain?: import('@cortx-ai/runtime').ProjectDomain;
  readonly mode: TuiRuntimeMode;
  readonly agentSessions: SubAgentSessionStore;
  readonly supportsMessageRestore: boolean;
  getInfo(): RuntimeSessionInfo;
  inspectInputs?(change?: { action: 'steer' | 'cancel'; inputId: string }): Promise<RuntimeSessionInfo>;
  subscribe(listener: (event: import('@cortx-ai/sdk').AgentEvent, requestOrigin?: PendingQuestion['origin']) => void, callbacks?: TuiProjectionCallbacks): TuiEventSubscription;
  prompt(message: string, intent?: ClientCommandIntent): Promise<void>;
  forkPreviews?(): Promise<ForkPreview[]>;
  forkAt?(preview: ForkPreview): Promise<string>;
  changeHistory?: import('@cortx-ai/client').ChangeReader;
  listSessions(): Promise<RuntimeSessionInfo[]>;
  switchSession(sessionId: string): Promise<TuiSessionAdapter>;
  createSessionForWorkspace(workingDirectory: string): Promise<TuiSessionAdapter>;
  listAgents(): Promise<TuiAgentInfo[]>;
  createAgentSession(identifier: string): Promise<TuiSessionAdapter>;
  awaitInteractionHost(required?: boolean): Promise<void>;
  listAgentPlugins(): Promise<TuiAgentPluginInfo[]>;
  installAgentPlugin(path: string, id?: string): Promise<TuiAgentPluginInfo>;
  manageAgentPlugin(id: string, change: AgentPluginChange): Promise<TuiAgentPluginInfo>;
  updateAgentPlugin(id: string): Promise<TuiAgentPluginInfo>;
  uninstallAgentPlugin(id: string): Promise<{ id: string; cleanupPending: boolean }>;
  createSession(request?: RuntimeSessionCreateRequest): Promise<TuiSessionAdapter>;
  steer(message: string, intent?: ClientCommandIntent): void | Promise<void>;
  followUp(message: string, intent?: ClientCommandIntent): void | Promise<void>;
  resume(intent?: ClientCommandIntent): Promise<void>;
  answerUser(toolCallId: string, response: string, expectedRequest: WebPendingInteraction, intent?: ClientCommandIntent): void | Promise<void>;
  answerInteraction?(requestId: string, answer: import('@cortx-ai/sdk').InteractionAnswer): Promise<void>;
  abort(reason?: string, intent?: ClientCommandIntent): void | Promise<void>;
  getAgentMessages(): LanguageMessage[];
  replaceAgentMessages(messages: LanguageMessage[]): void;
  close(): Promise<void>;
}

export interface LocalRuntimeSessionOptions {
  runtime: CortxRuntime;
  sessionId?: string;
  create?: RuntimeSessionCreateRequest;
}

export interface RemoteRuntimeSessionOptions {
  client: RemoteRuntimeClient;
  sessionId?: string;
  create?: RuntimeSessionCreateRequest;
}

class LocalRuntimeSessionAdapter implements TuiSessionAdapter {
  get projectDomain() { return this.runtime.getProjectDomain(); }
  readonly mode = 'local' as const;
  readonly agentSessions: SubAgentSessionStore;
  readonly supportsMessageRestore = true;
  private readonly localState: ReturnType<CortxRuntime['getLocalState']>;
  private readonly subscriptions = new Set<TuiEventSubscription>();
  private closed = false;

  constructor(
    private readonly runtime: CortxRuntime,
    private readonly sessionId: string,
    private readonly pluginRegistryPath: string,
  ) {
    this.localState = runtime.getLocalState(sessionId);
    this.agentSessions = this.localState.agentSessions;
  }

  getInfo(): RuntimeSessionInfo {
    return this.runtime.getSession(this.sessionId);
  }

  subscribe(listener: Parameters<TuiSessionAdapter['subscribe']>[0], callbacks: TuiProjectionCallbacks = {}): TuiEventSubscription {
    if (this.closed) throw new Error('Local TUI session adapter is closed');
    callbacks.onReset?.(this.getInfo());
    const unsubscribe = this.runtime.subscribeStream(this.sessionId, envelope => {
      listener(envelope.event, { runId: envelope.runId, runtimeIncarnation: this.runtime.runtimeIncarnation, createdAt: envelope.timestamp });
    });
    const detachUi = this.runtime.attachInteractionHost(this.sessionId);
    callbacks.onReplayComplete?.(this.getInfo());
    const subscription = onceSubscription(async () => {
      unsubscribe();
      detachUi();
      this.subscriptions.delete(subscription);
    });
    this.subscriptions.add(subscription);
    return subscription;
  }

  forkPreviews = () => forkPreviews(this.getInfo(), this.changeHistory);
  async forkAt(preview: ForkPreview) {
    return (await this.runtime.forkAt(this.sessionId, preview.point, { commandId: preview.commandId })).id;
  }
  changeHistory = (before?: number, limit = 500) =>
    this.runtime.getEventEnvelopeHistoryPage(this.sessionId, { beforeSequence: before, limit });

  async listAgents(): Promise<TuiAgentInfo[]> {
    return listPluginAgents(await listInstalledAgentPlugins(this.pluginRegistryPath));
  }

  async listSessions(): Promise<RuntimeSessionInfo[]> {
    return this.runtime.listSessions();
  }

  async switchSession(sessionId: string): Promise<TuiSessionAdapter> {
    const info = this.runtime.getSession(sessionId);
    return new LocalRuntimeSessionAdapter(this.runtime, info.id, this.pluginRegistryPath);
  }

  createSessionForWorkspace(workingDirectory: string): Promise<TuiSessionAdapter> {
    return this.createSession({ workingDirectory });
  }

  async createAgentSession(identifier: string): Promise<TuiSessionAdapter> {
    const agent = resolveAgentIdentifier(await this.listAgents(), identifier);
    const info = await this.runtime.createSession({ ...agentHostOptions(this.getInfo()), agent: { plugin: agent.plugin, id: agent.id } });
    return new LocalRuntimeSessionAdapter(this.runtime, info.id, this.pluginRegistryPath);
  }

  async awaitInteractionHost(required = false): Promise<void> {
    if (this.closed || (required && this.subscriptions.size === 0)) throw new Error('TUI interaction host is not attached');
  }

  async listAgentPlugins(): Promise<TuiAgentPluginInfo[]> {
    return (await listInstalledAgentPlugins(this.pluginRegistryPath)).map(projectAgentPlugin);
  }

  async installAgentPlugin(path: string, id?: string): Promise<TuiAgentPluginInfo> {
    if (path.startsWith('https://')) return projectAgentPlugin(await installAgentPlugin({ registryPath: this.pluginRegistryPath, source: { kind: 'git', url: path }, id }));
    const workspace = await this.authorizePluginPath(path);
    return projectAgentPlugin(await installAgentPlugin({
      registryPath: this.pluginRegistryPath,
      sourcePath: workspace.realWorkingDirectory,
      id,
    }));
  }

  private async authorizePluginPath(path: string) {
    const cwd = this.getInfo().workingDirectory;
    return resolveWorkspace({ requested: path, defaultWorkingDirectory: cwd, allowedRoots: [cwd, await realpath(cwd)] });
  }

  async createSession(request: RuntimeSessionCreateRequest = {}): Promise<TuiSessionAdapter> {
    const current = this.getInfo();
    const info = await this.runtime.createSession({
      workingDirectory: current.workingDirectory,
      model: current.model,
      system: current.system,
      maxIterations: current.maxIterations,
      toolMode: current.toolMode,
      approvalMode: current.approvalMode,
      capabilities: current.capabilities,
      ...request,
      metadata: { ...request.metadata, tuiMode: 'local' },
    });
    return new LocalRuntimeSessionAdapter(this.runtime, info.id, this.pluginRegistryPath);
  }

  async manageAgentPlugin(id: string, change: AgentPluginChange): Promise<TuiAgentPluginInfo> {
    return projectAgentPlugin(await manageAgentPlugin({ registryPath: this.pluginRegistryPath, id, change }));
  }
  async updateAgentPlugin(id: string): Promise<TuiAgentPluginInfo> {
    const record = (await listInstalledAgentPlugins(this.pluginRegistryPath)).find((entry) => entry.id === id);
    if (!record) throw new Error('Plugin is not installed');
    let source = record.source ?? { kind: 'local' as const, path: record.sourcePath };
    if (source.kind === 'local') {
      const authorized = await this.authorizePluginPath(source.path);
      source = { kind: 'local', path: authorized.realWorkingDirectory };
    }
    return projectAgentPlugin(await updateAgentPlugin({ registryPath: this.pluginRegistryPath, id, source, expectedContentKey: record.contentKey ?? null }));
  }
  uninstallAgentPlugin(id: string): Promise<{ id: string; cleanupPending: boolean }> {
    return uninstallAgentPlugin({ registryPath: this.pluginRegistryPath, id });
  }

  async inspectInputs(change?: { action: 'steer' | 'cancel'; inputId: string }): Promise<RuntimeSessionInfo> {
    if (change?.action === 'steer') await this.runtime.promoteFollowUp(this.sessionId, change.inputId);
    if (change?.action === 'cancel' && !await this.runtime.cancelFollowUp(this.sessionId, change.inputId))
      throw new Error('Input already consumed');
    return this.getInfo();
  }

  prompt(message: string, intent?: ClientCommandIntent): Promise<void> {
    return this.runtime.prompt(this.sessionId, message, { expectedRunId: intent?.expectedRunId });
  }

  async steer(message: string, intent?: ClientCommandIntent): Promise<void> {
    await Promise.resolve(this.runtime.steer(this.sessionId, message, { expectedRunId: intent?.expectedRunId }));
  }

  async followUp(message: string, intent?: ClientCommandIntent): Promise<void> {
    await this.runtime.followUp(this.sessionId, message, undefined, { expectedRunId: intent?.expectedRunId });
  }

  resume(): Promise<void> {
    return this.runtime.resume(this.sessionId);
  }

  async answerUser(toolCallId: string, response: string, expectedRequest: WebPendingInteraction): Promise<void> {
    await this.runtime.answer(this.sessionId, toolCallId, response, { expectedRequest });
  }

  async answerInteraction(requestId: string, answer: import('@cortx-ai/sdk').InteractionAnswer): Promise<void> {
    await this.runtime.answerInteraction(this.sessionId, requestId, answer);
  }

  abort(_reason?: string, intent?: ClientCommandIntent): Promise<void> {
    return Promise.resolve(this.runtime.abort(this.sessionId, { expectedRunId: intent?.expectedRunId }));
  }

  getAgentMessages(): LanguageMessage[] {
    return this.localState.getMessages();
  }

  replaceAgentMessages(messages: LanguageMessage[]): void {
    this.localState.replaceMessages(messages);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await closeSubscriptions('Local TUI session adapter', this.subscriptions);
  }
}

class RemoteRuntimeSessionAdapter implements TuiSessionAdapter {
  readonly mode = 'remote' as const;
  readonly agentSessions = new SubAgentSessionStore();
  readonly supportsMessageRestore = false;
  private readonly subscriptions = new Set<TuiEventSubscription>();
  private closed = false;

  constructor(
    private readonly client: RemoteRuntimeClient,
    private info: RuntimeSessionInfo,
  ) {}

  forkPreviews = () => this.client.forkPreviews(this.info.id);
  forkAt = (preview: ForkPreview) => this.client.forkAt(this.info.id, preview);
  changeHistory = (before?: number, limit = 500) => this.client.changeHistory(this.info.id, before, limit);

  getInfo(): RuntimeSessionInfo {
    return this.info;
  }

  subscribe(listener: Parameters<TuiSessionAdapter['subscribe']>[0], callbacks: TuiProjectionCallbacks = {}): TuiEventSubscription {
    if (this.closed) throw new Error('Remote TUI session adapter is closed');
    let source: Awaited<ReturnType<RemoteRuntimeClient['connectEvents']>> | undefined;
    const lifetime = new AbortController();
    let pendingWatermark = 0;
    const connecting = this.client.connectEvents(this.info.id, (event, envelope) => {
      if (lifetime.signal.aborted) return;
      const pendingEvent = event.type === 'interaction_result' || event.type === 'user_request'
        || event.type === 'user_question' || event.type === 'user_answer';
      // Only pending UI projection is fenced; all ordinary history stays visible.
      if (pendingEvent && envelope && 'sequence' in envelope && envelope.sequence <= pendingWatermark) return;
      if (envelope && ['user_message', 'turn_start', 'error', 'done'].includes(event.type)
        && envelope.runId >= (this.info.runId ?? 0)) {
        this.info = { ...this.info, runId: envelope.runId, isRunning: event.type !== 'done' && event.type !== 'error' };
      }
      listener(event, envelope ? { runId: envelope.runId, runtimeIncarnation: this.info.runtimeIncarnation, createdAt: envelope.timestamp } : undefined);
    }, {
      interaction: 'finite-v1', signal: lifetime.signal,
      onReset: session => {
        pendingWatermark = session.projectionAsOfSequence;
        this.info = toRuntimeSessionInfo(session);
        callbacks.onReset?.(this.info);
      },
      onReplayComplete: session => {
        this.info = toRuntimeSessionInfo(session);
        pendingWatermark = session.projectionAsOfSequence;
        callbacks.onReplayComplete?.(this.info);
      },
    }).then(async (subscription) => {
      source = subscription;
      if (this.closed || lifetime.signal.aborted) await source.close();
    });
    const pending = awaitHostOperation(connecting, lifetime.signal).catch(error => {
      if (!this.closed && !lifetime.signal.aborted) listener({ type: 'error', error: error instanceof Error ? error : new Error(String(error)) });
      lifetime.abort(error);
      throw error;
    });
    void pending.catch(() => undefined);
    const subscription = onceSubscription(async () => {
      lifetime.abort(new Error('TUI session detached'));
      await pending.catch(() => undefined);
      await source?.close();
      this.subscriptions.delete(subscription);
    });
    subscription.ready = pending;
    this.subscriptions.add(subscription);
    return subscription;
  }

  async prompt(message: string, intent?: ClientCommandIntent): Promise<void> {
    await this.awaitInteractionHost();
    if (this.closed) throw new Error('TUI session detached before command');
    await this.client.prompt(this.info.id, message, intent);
    await this.refresh();
  }

  async awaitInteractionHost(required = false): Promise<void> {
    const subscription = [...this.subscriptions].at(-1);
    // Headless adapter use remains valid; only an explicitly subscribed TUI is
    // a UI producer and must wait for its own already-requested attachment.
    if (this.closed || (required && !subscription)) throw new Error('TUI interaction host is not attached');
    if (!subscription) return;
    await subscription.ready;
    if (this.closed || !this.subscriptions.has(subscription)) throw new Error('TUI interaction host was detached before command');
  }

  async listSessions(): Promise<RuntimeSessionInfo[]> {
    return (await this.client.listSessions()).map(toRuntimeSessionInfo);
  }

  async switchSession(sessionId: string): Promise<TuiSessionAdapter> {
    const info = toRuntimeSessionInfo(await this.client.getSession(sessionId));
    return new RemoteRuntimeSessionAdapter(this.client, info);
  }

  createSessionForWorkspace(workingDirectory: string): Promise<TuiSessionAdapter> {
    return this.createSession({ workingDirectory });
  }

  async listAgents(): Promise<TuiAgentInfo[]> {
    return this.client.listAgents();
  }

  async createAgentSession(identifier: string): Promise<TuiSessionAdapter> {
    const agent = resolveAgentIdentifier(await this.listAgents(), identifier);
    const info = toRuntimeSessionInfo(await this.client.createSession(toRemoteSessionCreateRequest({ ...agentHostOptions(this.getInfo()), agent: { plugin: agent.plugin, id: agent.id } })));
    return new RemoteRuntimeSessionAdapter(this.client, info);
  }

  async listAgentPlugins(): Promise<TuiAgentPluginInfo[]> {
    return this.client.listAgentPlugins();
  }

  async installAgentPlugin(path: string, id?: string): Promise<TuiAgentPluginInfo> {
    return this.client.installAgentPlugin(path.startsWith('https://') ? { git: { url: path }, id } : { path, id });
  }
  manageAgentPlugin(id: string, change: AgentPluginChange): Promise<TuiAgentPluginInfo> { return this.client.manageAgentPlugin(id, change); }
  updateAgentPlugin(id: string): Promise<TuiAgentPluginInfo> { return this.client.updateAgentPlugin(id); }
  uninstallAgentPlugin(id: string): Promise<{ id: string; cleanupPending: boolean }> { return this.client.uninstallAgentPlugin(id); }

  async createSession(request: RuntimeSessionCreateRequest = {}): Promise<TuiSessionAdapter> {
    const current = this.getInfo();
    const info = toRuntimeSessionInfo(await this.client.createSession(toRemoteSessionCreateRequest({
      workingDirectory: current.workingDirectory,
      model: current.model,
      system: current.system,
      maxIterations: current.maxIterations,
      toolMode: current.toolMode,
      approvalMode: current.approvalMode,
      capabilities: current.capabilities,
      ...request,
      metadata: { ...request.metadata, tuiMode: 'remote' },
    })));
    return new RemoteRuntimeSessionAdapter(this.client, info);
  }

  async inspectInputs(change?: { action: 'steer' | 'cancel'; inputId: string }): Promise<RuntimeSessionInfo> {
    if (change) await this.client.changeInput(this.info.id, change.inputId, change.action, this.info.runId);
    return toRuntimeSessionInfo(await this.client.getSession(this.info.id));
  }

  async steer(message: string, intent?: ClientCommandIntent): Promise<void> {
    await this.client.steer(this.info.id, message, intent);
  }

  async followUp(message: string, intent?: ClientCommandIntent): Promise<void> {
    await this.client.followUp(this.info.id, message, intent);
  }

  async resume(intent?: ClientCommandIntent): Promise<void> {
    await this.awaitInteractionHost();
    if (this.closed) throw new Error('TUI session detached before command');
    await this.client.resume(this.info.id, intent);
    await this.refresh();
  }

  async answerUser(toolCallId: string, response: string, expectedRequest: WebPendingInteraction, intent?: ClientCommandIntent): Promise<void> {
    await this.client.answer(this.info.id, toolCallId, response, expectedRequest, intent);
  }

  answerInteraction(requestId: string, answer: import('@cortx-ai/sdk').InteractionAnswer): Promise<void> {
    return this.client.answerInteraction(this.info.id, requestId, answer);
  }

  async abort(_reason?: string, intent?: ClientCommandIntent): Promise<void> {
    await this.client.abort(this.info.id, intent);
    await this.refresh();
  }

  getAgentMessages(): LanguageMessage[] {
    return [];
  }

  replaceAgentMessages(): void {
    // Remote sessions own their model history on the server side.
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await closeSubscriptions('Remote TUI session adapter', this.subscriptions);
  }

  private async refresh(): Promise<void> {
    try {
      this.info = toRuntimeSessionInfo(await this.client.getSession(this.info.id));
    } catch {
      // Rendering remains event-driven; stale metadata is better than hiding the session.
    }
  }
}

export async function createLocalRuntimeSession(options: LocalRuntimeSessionOptions): Promise<TuiSessionAdapter> {
  const info = options.sessionId
    ? options.runtime.getSession(options.sessionId)
    : await options.runtime.createSession({
        ...options.create,
        metadata: { ...options.create?.metadata, tuiMode: 'local' },
      });
  return new LocalRuntimeSessionAdapter(options.runtime, info.id, options.runtime.pluginRegistryPath);
}

export async function createRemoteRuntimeSession(options: RemoteRuntimeSessionOptions): Promise<TuiSessionAdapter> {
  const remoteInfo = options.sessionId
    ? await options.client.getSession(options.sessionId)
    : await options.client.createSession(toRemoteSessionCreateRequest({
        ...options.create,
        metadata: { ...options.create?.metadata, tuiMode: 'remote' },
      }));
  return new RemoteRuntimeSessionAdapter(options.client, toRuntimeSessionInfo(remoteInfo));
}

export function resolveAgentIdentifier(
  specs: TuiAgentInfo[],
  identifier: string,
): TuiAgentInfo {
  const needle = identifier.trim();
  if (!needle) throw new Error('Agent resource ID or name is required.');
  const qualified = specs.filter((agent) => `${agent.plugin}/${agent.id}` === needle);
  const exact = specs.filter((agent) => agent.id === needle);
  const matches = qualified.length ? qualified : exact.length ? exact : specs.filter((agent) => agent.name === needle);
  if (matches.length === 0) throw new Error(`No Agent found for "${needle}". Run /agents to list available agents.`);
  if (matches.length > 1) {
    throw new Error(`Agent "${needle}" is ambiguous. Use <installation-id>/<resource-id> from /agents.`);
  }
  return matches[0];
}

function onceSubscription(close: () => void | Promise<void>): TuiEventSubscription {
  let result: Promise<void> | undefined;
  return {
    close() {
      result ??= Promise.resolve().then(close);
      return result;
    },
  };
}

function toRuntimeSessionInfo(info: Awaited<ReturnType<RemoteRuntimeClient['getSession']>>): RuntimeSessionInfo {
  return {
    ...info,
    toolMode: info.toolMode as WorkspaceToolMode,
    toolProfile: info.toolProfile ?? info.toolMode,
    pluginGeneration: info.pluginGeneration ?? '',
    capabilities: runtimeCapabilities(info.capabilities),
  };
}

function agentHostOptions(current: RuntimeSessionInfo): RuntimeSessionCreateRequest {
  return {
    workingDirectory: current.workingDirectory,
    model: current.model,
    reasoningEffort: current.reasoningEffort,
    maxIterations: current.maxIterations,
    contextWindowTokens: current.contextWindowTokens,
    toolMode: current.toolMode,
    approvalMode: current.approvalMode,
    capabilities: current.capabilities,
    skillPaths: current.skillPaths,
    plugins: current.plugins,
  };
}

function runtimeCapabilities(value: Record<string, unknown> | undefined): RuntimeDefaultCapabilities {
  if (!value) return {};
  return {
    ...(typeof value.skills === 'boolean' ? { skills: value.skills } : {}),
    ...(typeof value.subAgents === 'boolean' ? { subAgents: value.subAgents } : {}),
    ...(typeof value.approval === 'boolean' ? { approval: value.approval } : {}),
  };
}

function toRemoteSessionCreateRequest(request: RuntimeSessionCreateRequest) {
  return {
    id: request.id,
    agent: request.agent,
    workingDirectory: request.workingDirectory,
    model: request.model,
    reasoningEffort: request.reasoningEffort,
    system: request.system,
    maxIterations: request.maxIterations,
    contextWindowTokens: request.contextWindowTokens,
    toolMode: request.toolMode,
    approvalMode: request.approvalMode,
    capabilities: request.capabilities ? { ...request.capabilities } : undefined,
    skillPaths: request.skillPaths,
    plugins: request.plugins,
    metadata: request.metadata,
  };
}

async function closeSubscriptions(label: string, subscriptions: Set<TuiEventSubscription>): Promise<void> {
  const failures: unknown[] = [];
  for (const subscription of [...subscriptions]) {
    try { await subscription.close(); }
    catch (error) { failures.push(error); }
  }
  subscriptions.clear();
  if (failures.length > 0) throw new AggregateError(failures, `${label} close failed`);
}
