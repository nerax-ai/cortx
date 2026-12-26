import type { LanguageClient } from '@synax-ai/core';
import { createHash } from 'node:crypto';
import { Cortx } from '@cortx-ai/core';
import type {
  AgentDurableRunStore,
  AgentBoundaryContext,
  AgentRuntimeExtensions,
  ContextUsageSource,
  CortxContributionConfig,
  LanguageMessage,
  Logger,
  SkillInfo,
  Tool,
} from '@cortx-ai/sdk';
import {
  DEFAULT_MODEL_REQUEST_TIMEOUT_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  createEmptyAgentRuntimeExtensions,
  mergeAgentRuntimeExtensions,
  parseCortxContributionReference,
} from '@cortx-ai/sdk';
import {
  SubAgentSessionStore,
  createDefaultSafetyExtensions,
  createSkillExtensions,
  createSubAgentTool,
  discoverSkills,
  renderSkillSummary,
} from '../capabilities/index.js';
import type { RuntimeDefaultCapabilities } from '../default-capabilities.js';
import type { PluginPromptResource } from '../assets/agent-plugin.js';
import { pluginPromptSkills } from '../assets/plugin-prompts.js';
import { activateSessionPlugins, type PluginActivation, type PluginExecutionHost } from '../assets/plugin-activation.js';
import type { HookInput } from '../assets/hook-protocol.js';
import { selectAgentTools, type RuntimeAgentBinding } from '../assets/agent-role.js';
import { RuntimeError } from '../errors.js';
import type { CortxHostScope } from '../host-scope.js';
import type { ProjectDomain } from '../project-domain.js';
import type {
  RuntimeApprovalMode,
  RuntimeSessionContextMetadata,
} from '../session.js';
import type { RuntimeInputSource } from '../sessions/runtime-input-source.js';
import { createWorkspaceToolPluginEntries, WORKSPACE_TOOLS_PLUGIN_ID } from '../tool-mount.js';
import {
  WorkspaceCapabilityRuntime,
  createWorkspaceBoundary,
  inspectProjectWorkspaceProvider,
  openProjectWorkspaceProvider,
  WORKSPACE_PROVIDER_REFERENCE,
  type WorkspaceCapabilityResource,
} from '../workspaces/index.js';

const DEFAULT_MODEL_REQUEST_MAX_RETRIES = 2;

export interface RuntimeHostFactoryInput {
  hasUI?: () => boolean;
  id: string;
  workingDirectory: string;
  model: string;
  reasoningEffort?: string;
  system?: string;
  maxIterations?: number;
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  toolProfile: string;
  approvalMode: RuntimeApprovalMode;
  requestedCapabilities: RuntimeDefaultCapabilities;
  skillPaths?: string[];
  pluginPrompts?: PluginPromptResource[];
  plugins?: string[];
  pluginResources?: string[];
  responseFormat?: import('@synax-ai/sdk').LanguageResponseFormat;
  creatorPrincipalId?: string;
  agentBinding?: RuntimeAgentBinding;
  requestTools: Tool[];
  contributions: CortxContributionConfig[];
  scope: CortxHostScope;
  projectScope?: CortxHostScope;
  mountProjectContributions?: boolean;
  runId?: number;
  getRunScope(): CortxHostScope | undefined;
  agentSessions: SubAgentSessionStore;
  inputSource: RuntimeInputSource;
  onAgentEvent: NonNullable<Cortx['onAgentEvent']>;
}

export interface RuntimeHost {
  cortx: Cortx;
  scope: CortxHostScope;
  capabilities: RuntimeDefaultCapabilities;
  contextMetadata: RuntimeSessionContextMetadata;
  pluginGeneration: string;
  workspace?: WorkspaceCapabilityResource;
  skills: SkillInfo[];
}

export interface RuntimeHostFactoryOptions {
  language: LanguageClient;
  tools: Tool[];
  projectDomain?: ProjectDomain;
  durableStore?: AgentDurableRunStore;
  logger: Logger;
  closeScope(scope: CortxHostScope, owner: string): Promise<void>;
  workspaceProviderRequired?: boolean;
  turnTimeoutMs?: number;
  modelRequestTimeoutMs?: number;
  pluginRegistryPath?: string;
  pluginHost?: PluginExecutionHost;
  allowUninstalledPluginPaths?: boolean;
}

interface RuntimeOfficialExtensions {
  extensions: AgentRuntimeExtensions;
  skillCount: number;
  skillSummaryTokens: number;
  skills: SkillInfo[];
}

/**
 * Owns capability/profile/plugin assembly and constructs Core Hosts.
 * Session and run state stay outside this class.
 */
export class RuntimeHostFactory {
  readonly #language: LanguageClient;
  readonly #tools: Tool[];
  readonly #projectDomain?: ProjectDomain;
  readonly #durableStore?: AgentDurableRunStore;
  readonly #logger: Logger;
  readonly #closeScope: RuntimeHostFactoryOptions['closeScope'];
  readonly #workspaceProviderRequired: boolean;
  readonly #turnTimeoutMs: number;
  readonly #modelRequestTimeoutMs: number;
  readonly #workspaces = new WeakMap<CortxHostScope, Promise<WorkspaceCapabilityResource>>();
  readonly #pluginActivations = new WeakMap<CortxHostScope, Promise<PluginActivation>>();
  readonly #pluginOptions: Pick<RuntimeHostFactoryOptions, 'pluginRegistryPath' | 'pluginHost' | 'allowUninstalledPluginPaths'>;

  constructor(options: RuntimeHostFactoryOptions) {
    this.#pluginOptions = options;
    this.#language = options.language;
    this.#tools = options.tools;
    this.#projectDomain = options.projectDomain;
    this.#durableStore = options.durableStore;
    this.#logger = options.logger;
    this.#closeScope = options.closeScope;
    this.#workspaceProviderRequired = options.workspaceProviderRequired ?? false;
    this.#turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.#modelRequestTimeoutMs = options.modelRequestTimeoutMs ?? DEFAULT_MODEL_REQUEST_TIMEOUT_MS;
  }

  async create(input: RuntimeHostFactoryInput): Promise<RuntimeHost> {
    const workspace = await this.#workspace(input.scope, input.workingDirectory);
    const capabilities =
      input.approvalMode === 'full-access'
        ? { ...input.requestedCapabilities, approval: false }
        : input.requestedCapabilities;
    const toolApprovalRequirements = new WeakMap<Tool, boolean>();
    const runtimeTools = this.#tools.map((tool) => {
      const wrapped = requireApprovalForExternalTool(tool);
      toolApprovalRequirements.set(wrapped, true);
      return wrapped;
    });
    const requestTools = input.requestTools.map((tool) => {
      const wrapped = requireApprovalForExternalTool(tool);
      toolApprovalRequirements.set(wrapped, true);
      return wrapped;
    });
    const mountedTools = selectAgentTools([...runtimeTools, ...requestTools], input.agentBinding);
    const mountProjectContributions = input.mountProjectContributions ?? true;
    const desiredToolProfileEntries = await createWorkspaceToolPluginEntries(
      input.workingDirectory,
      input.toolProfile,
      this.#projectDomain,
    );
    const toolProfilePluginEntries = mountProjectContributions ? desiredToolProfileEntries : [];
    const contributionEntries = [...toolProfilePluginEntries, ...input.contributions];
    const pluginGeneration = await this.#resolvePluginGeneration(input, [
      ...desiredToolProfileEntries,
      ...input.contributions,
    ]);
    const officialExtensions = await this.#createOfficialExtensions({
      workingDirectory: input.workingDirectory,
      capabilities,
      skillPaths: input.skillPaths,
      pluginPrompts: input.pluginPrompts,
      needsToolApproval: (tool) => (tool ? toolApprovalRequirements.get(tool) ?? workspaceToolNeedsApproval(tool) : true),
    });
    const projectScope = input.projectScope ?? input.scope;
    let cortx: Cortx | undefined;
    const observedContributions = !mountProjectContributions && this.#projectDomain
      ? new Set((await this.#projectDomain.listContributionDescriptors()).filter(item => item.type === 'agent.eventObserver').map(item => item.canonicalId))
      : undefined;
    const projectExtensions = this.#projectDomain
      ? await this.#projectDomain.createAgentExtensions(observedContributions ? contributionEntries.filter(item => observedContributions.has(item.use)) : contributionEntries, projectScope, {
          instanceId: input.id,
          sessionId: input.id,
          runId: input.runId,
          workingDirectory: input.workingDirectory,
          workspace: workspace?.boundary,
          interaction: { create: (owner, generation, signal) => ({ get hasUI() { return input.hasUI?.() ?? false; }, interact: (request, options) => createInteractionPort({
            controller: cortx?.controller, hasUI: input.hasUI ?? false, sessionId: input.id, runId: input.runId,
            owner, generation, signal, publish: event => input.onAgentEvent(event),
          }).interact(request, options) }) },
        })
      : createEmptyAgentRuntimeExtensions();
    if (mountProjectContributions && !this.#projectDomain && contributionEntries.length > 0) {
      throw new RuntimeError('invalid_request', 'Project contributions require a ProjectDomain');
    }
    const activation = await this.#activatePlugins(input);
    const extensions = mergeAgentRuntimeExtensions(officialExtensions.extensions, projectExtensions, activation.extensions);
    observePluginNotifications(extensions, activation, projectScope, input.workingDirectory);
    extensions.tools = selectAgentTools(extensions.tools, input.agentBinding);
    extensions.lifecycle.push({
      beforeModelRequest: request => ({ action: 'rewriteTools', tools: selectAgentTools(request.tools, input.agentBinding) }),
      authorizeToolCall: request => request.tool && selectAgentTools([request.tool], input.agentBinding).length === 0
        ? { action: 'deny', reason: 'Agent role excludes this tool' } : { action: 'allow' },
    });

    if (capabilities.subAgents !== false) {
      const subAgentTool = createSubAgentTool({
        language: this.#language,
        model: input.model,
        reasoning: input.reasoningEffort ? { enabled: true, effort: input.reasoningEffort } : undefined,
        limits: {
          turnTimeoutMs: this.#turnTimeoutMs,
          modelRequestTimeoutMs: this.#modelRequestTimeoutMs,
          maxRetries: DEFAULT_MODEL_REQUEST_MAX_RETRIES,
        },
        agentSessions: input.agentSessions,
        getTools: () => mountedTools,
        getExtensions: () => extensions,
        createChildHost: async ({ toolCallId, runId, isBackground }) => {
          const parentScope = isBackground ? input.scope : input.getRunScope();
          if (!parentScope) throw new RuntimeError('invalid_request', 'Foreground child requires an active run scope');
          const scope = parentScope.child(
            `${isBackground ? 'background' : 'foreground'}-child:${toolCallId}`,
            isBackground ? 'background-child' : 'foreground-child',
          );
          try {
            const childProjectExtensions = this.#projectDomain
              ? await this.#projectDomain.createAgentExtensions(contributionEntries, scope, {
                  instanceId: `${input.id}:${toolCallId}`,
                  sessionId: input.id,
                  runId,
                  workingDirectory: input.workingDirectory,
                  workspace: workspace?.boundary,
                })
              : createEmptyAgentRuntimeExtensions();
            const childExtensions = mergeAgentRuntimeExtensions(officialExtensions.extensions, childProjectExtensions, activation.extensions);
            observePluginNotifications(childExtensions, activation, scope, input.workingDirectory);
            childExtensions.tools = selectAgentTools(childExtensions.tools, input.agentBinding);
            childExtensions.lifecycle.push({
              beforeModelRequest: request => ({ action: 'rewriteTools', tools: selectAgentTools(request.tools, input.agentBinding) }),
              authorizeToolCall: request => request.tool && selectAgentTools([request.tool], input.agentBinding).length === 0
                ? { action: 'deny', reason: 'Agent role excludes this tool' } : { action: 'allow' },
            });
            return {
              extensions: childExtensions,
              signal: scope.signal,
              close: (reason?: unknown) => this.#closeScope(
                scope,
                `settled child:${input.id}:${toolCallId}:${String(reason ?? '')}`,
              ),
            };
          } catch (error) {
            await scope.close(error).catch(() => undefined);
            throw error;
          }
        },
        onAgentEvent: input.onAgentEvent,
        onLifecycle: (event, signal, deadline) => activation.notify({ session_id: input.id, run_id: event.runId,
          cwd: input.workingDirectory, transcript_path: null,
          hook_event_name: event.type === 'agent_started' ? 'SubagentStart' : 'SubagentStop',
          agent_id: event.toolCallId, agent_type: 'sub-agent' }, signal, deadline),
      });
      toolApprovalRequirements.set(subAgentTool, true);
      mountedTools.push(...selectAgentTools([subAgentTool], input.agentBinding));
    }
    const allModelTools = [...mountedTools, ...extensions.tools];
    const contextMetadata: RuntimeSessionContextMetadata = {
      contextWindowTokens: input.contextWindowTokens,
      contextWindowSource: input.contextWindowSource,
      systemPromptTokens: estimateTextTokens(input.system),
      toolDefinitionTokens: estimateToolDefinitionTokens(allModelTools),
      toolCount: allModelTools.length,
      skillSummaryTokens: officialExtensions.skillSummaryTokens,
      skillCount: officialExtensions.skillCount,
    };

    cortx = new Cortx(this.#language, {
      model: input.model,
      reasoning: input.reasoningEffort ? { enabled: true, effort: input.reasoningEffort } : undefined,
      responseFormat: input.responseFormat,
      system: input.system,
      maxIterations: input.maxIterations,
      tools: mountedTools,
      extensions,
      workingDirectory: input.workingDirectory,
      sessionId: input.id,
      durableStore: this.#durableStore,
      followUpSource: input.inputSource,
      askUser: input.approvalMode === 'deny' ? async () => 'no' : undefined,
      hasUI: input.hasUI ?? false,
      logger: this.#logger,
      limits: {
        turnTimeoutMs: this.#turnTimeoutMs,
        modelRequestTimeoutMs: this.#modelRequestTimeoutMs,
        maxRetries: DEFAULT_MODEL_REQUEST_MAX_RETRIES,
      },
    });
    cortx.onAgentEvent = input.onAgentEvent;
    const abortCortx = () => cortx!.abort('Cortx Host scope was revoked');
    if (projectScope.signal.aborted) abortCortx();
    else {
      projectScope.signal.addEventListener('abort', abortCortx, { once: true });
      projectScope.defer(() => projectScope.signal.removeEventListener('abort', abortCortx), 'cortx-controller-abort');
    }
    return {
      cortx,
      scope: input.scope,
      capabilities,
      contextMetadata,
      pluginGeneration,
      workspace,
      skills: officialExtensions.skills,
    };
  }

  async notifyPlugins(scope: CortxHostScope, event: HookInput, signal?: AbortSignal): Promise<void> {
    const activation = this.#pluginActivations.get(scope);
    if (activation) await (await activation).notify(event, signal);
  }
  async pluginConnections(scope: CortxHostScope) {
    return (await this.#pluginActivations.get(scope))?.connections() ?? [];
  }

  #activatePlugins(input: RuntimeHostFactoryInput): Promise<PluginActivation> {
    let activation = this.#pluginActivations.get(input.scope);
    if (!activation) {
      activation = this.#pluginOptions.pluginRegistryPath
        ? activateSessionPlugins({ sessionId: input.id, workingDirectory: input.workingDirectory,
            registryPath: this.#pluginOptions.pluginRegistryPath, plugins: input.plugins, pluginResources: input.pluginResources, scope: input.scope,
            principalId: input.creatorPrincipalId,
            host: this.#pluginOptions.pluginHost, allowUninstalledPluginPaths: this.#pluginOptions.allowUninstalledPluginPaths })
        : Promise.resolve({ extensions: createEmptyAgentRuntimeExtensions(), notify: async () => undefined, connections: () => [] });
      this.#pluginActivations.set(input.scope, activation);
    }
    return activation;
  }

  async #workspace(scope: CortxHostScope, workingDirectory: string): Promise<WorkspaceCapabilityResource | undefined> {
    if (!this.#projectDomain) return undefined;
    let opening = this.#workspaces.get(scope);
    if (opening) {
      const workspace = await opening;
      if (workspace.boundary.root !== workingDirectory && workspace.boundary.realRoot !== workingDirectory) {
        throw new RuntimeError('conflict', 'A Session Host scope cannot change its workspace boundary');
      }
      return workspace;
    }
    const descriptors = await this.#projectDomain.listContributionDescriptors();
    const hasWorkspaceTools = descriptors.some((descriptor) => descriptor.pluginId === WORKSPACE_TOOLS_PLUGIN_ID);
    if (!hasWorkspaceTools && !this.#workspaceProviderRequired) return undefined;
    if (!descriptors.some((descriptor) => descriptor.canonicalId === WORKSPACE_PROVIDER_REFERENCE)) {
      const boundary = await createWorkspaceBoundary({ root: workingDirectory });
      const diagnostic = await inspectProjectWorkspaceProvider(this.#projectDomain, boundary, scope);
      throw new RuntimeError('capability_unavailable', diagnostic.repair.message, { handshake: diagnostic });
    }
    opening = (async () => {
      const boundary = await createWorkspaceBoundary({ root: workingDirectory });
      const capabilities = new WorkspaceCapabilityRuntime({
        openProvider: (requestedBoundary, ownerScope) =>
          openProjectWorkspaceProvider(this.#projectDomain!, requestedBoundary, ownerScope),
      });
      const handshake = await capabilities.open(boundary, scope);
      scope.defer(() => { this.#workspaces.delete(scope); }, `workspace-runtime:${boundary.realRoot}`);
      return { boundary, capabilities, handshake };
    })();
    this.#workspaces.set(scope, opening);
    void opening.catch(() => {
      if (this.#workspaces.get(scope) === opening) this.#workspaces.delete(scope);
    });
    const workspace = await opening;
    if (workspace.boundary.root !== workingDirectory && workspace.boundary.realRoot !== workingDirectory) {
      throw new RuntimeError('conflict', 'A Session Host scope cannot change its workspace boundary');
    }
    return workspace;
  }

  async #resolvePluginGeneration(
    input: RuntimeHostFactoryInput,
    contributions: CortxContributionConfig[],
  ): Promise<string> {
    const pluginIds = new Set<string>();
    pluginIds.add(parseCortxContributionReference(input.toolProfile).pluginId);
    for (const contribution of contributions) {
      pluginIds.add(parseCortxContributionReference(contribution.use).pluginId);
    }
    const snapshot = this.#projectDomain ? await this.#projectDomain.registry.snapshot() : undefined;
    const pluginFacts = [...pluginIds].sort().map((pluginId) => {
      const plugin = snapshot?.plugins[pluginId];
      return {
        pluginId,
        state: plugin?.state ?? 'builtin',
        version: plugin?.version,
        generation: plugin?.generation ?? 0,
      };
    });
    const subAgentModel = input.requestedCapabilities.subAgents === false
      ? undefined
      : { model: input.model, reasoningEffort: input.reasoningEffort };
    const assembly = {
      runtimeDomainId: this.#projectDomain?.runtimeDomainId ?? 'builtin',
      toolProfile: input.toolProfile,
      approvalMode: input.approvalMode,
      capabilities: input.requestedCapabilities,
      skillPaths: input.skillPaths ?? [],
      pluginPrompts: input.pluginPrompts ?? [],
      agentBinding: input.agentBinding,
      contributions,
      tools: [...this.#tools, ...input.requestTools].map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        sideEffects: tool.sideEffects,
      })),
      subAgentModel,
      pluginFacts,
    };
    return `assembly:${createHash('sha256').update(stableJson(assembly)).digest('hex').slice(0, 24)}`;
  }

  async #createOfficialExtensions(input: {
    workingDirectory: string;
    capabilities: RuntimeDefaultCapabilities;
    skillPaths?: string[];
    pluginPrompts?: PluginPromptResource[];
    needsToolApproval?: (tool: Tool | undefined, input: Record<string, unknown>) => boolean;
  }): Promise<RuntimeOfficialExtensions> {
    const sets: AgentRuntimeExtensions[] = [createEmptyAgentRuntimeExtensions()];
    let skillCount = 0;
    let skillSummaryTokens = 0;
    let skills: SkillInfo[] = [];
    if (input.capabilities.skills !== false) {
      skills = [
        ...await discoverSkills(input.workingDirectory, { skillPaths: input.skillPaths }, this.#logger),
        ...pluginPromptSkills(input.pluginPrompts ?? []),
      ];
      if (skills.length) {
        skillCount = skills.length;
        skillSummaryTokens = estimateTextTokens(renderSkillSummary(skills));
        sets.push(createSkillExtensions(skills));
      }
    }
    if (input.capabilities.approval !== false) {
      sets.push(createDefaultSafetyExtensions({ needsApproval: input.needsToolApproval }));
    }
    return {
      extensions: mergeAgentRuntimeExtensions(...sets),
      skillCount,
      skillSummaryTokens,
      skills,
    };
  }
}

/** Observe only actual waits; keep each loop's existing signal and absolute budget. */
function observePluginNotifications(extensions: AgentRuntimeExtensions, activation: PluginActivation,
  scope: CortxHostScope, cwd: string): void {
  let owner: AgentBoundaryContext | undefined;
  extensions.lifecycle.push({ beforeModelRequest(context) { owner = context; return { action: 'allow' }; } });
  extensions.eventObservers.push({ signal: scope.signal, onAgentEvent(event) {
    if (event.type !== 'user_request' || !owner || owner.signal.aborted) return;
    return activation.notify({ session_id: owner.sessionId, run_id: owner.runId, cwd, transcript_path: null,
      hook_event_name: 'Notification', notification_type: event.request.kind, message: event.request.prompt },
      AbortSignal.any([scope.signal, owner.signal]), owner.deadline);
  } });
}

const CHARS_PER_ESTIMATED_TOKEN = 4;

function workspaceToolNeedsApproval(tool: Tool): boolean {
  return tool.sideEffects === 'write' || tool.sideEffects === 'destructive';
}

function requireApprovalForExternalTool(tool: Tool): Tool {
  return {
    ...tool,
    sideEffects: tool.sideEffects === 'destructive' ? 'destructive' : 'write',
  };
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, current: unknown) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return current;
    return Object.fromEntries(
      Object.entries(current as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)),
    );
  });
}

function safeJson(value: unknown): string {
  try {
    const result = JSON.stringify(value);
    return result === undefined ? String(value) : result;
  } catch {
    return String(value);
  }
}

export function estimateTextTokens(value: string | undefined): number {
  const normalized = value?.replace(/\s+/g, ' ').trim() ?? '';
  return normalized ? Math.ceil(normalized.length / CHARS_PER_ESTIMATED_TOKEN) : 0;
}

function estimateJsonTokens(value: unknown): number {
  return estimateTextTokens(safeJson(value));
}

function estimateToolDefinitionTokens(tools: Tool[]): number {
  return tools.reduce(
    (total, tool) =>
      total +
      estimateJsonTokens({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        sideEffects: tool.sideEffects,
      }),
    0,
  );
}

export function estimateMessageTokens(messages: LanguageMessage[]): number {
  return estimateJsonTokens(messages);
}
import { createInteractionPort } from '@cortx-ai/core';
