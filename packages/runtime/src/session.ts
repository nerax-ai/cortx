import type { AgentDoneUsage, AgentEvent, ContextUsageSource, CortxContributionConfig, LanguageMessage, RuntimeAgentStreamEnvelope, Tool } from '@cortx-ai/sdk';
import type { Cortx } from '@cortx-ai/core';
import type { RuntimeDefaultCapabilities } from './default-capabilities.js';
import type { SubAgentSessionStore } from './capabilities/sub-agent/session-store.js';
import type { CortxHostScope } from './host-scope.js';
import type { WorkspaceToolMode } from './workspace-tool-mode.js';
import type { RuntimeInputSource } from './sessions/runtime-input-source.js';
import type { RuntimeCommandLedger } from './sessions/runtime-command-ledger.js';
import type { AggregateCommitInput } from './commit-log/index.js';
import type { WorkspaceCapabilityResource } from './workspaces/index.js';
import type { PluginPromptResource } from './assets/agent-plugin.js';
import type { SkillInfo } from '@cortx-ai/sdk';
import type { RuntimeAgentBinding } from './assets/agent-role.js';

export interface RuntimeSessionMetadata {
  [key: string]: unknown;
}

export type RuntimeApprovalMode = 'deny' | 'interactive' | 'full-access';

export type RuntimeRunPhase =
  | 'idle'
  | 'running'
  | 'waiting_user'
  | 'waiting_approval'
  | 'aborting'
  | 'interrupted';

export type RuntimeSessionHealth = 'healthy' | 'run_failed' | 'durability_failed';

export interface RuntimeFollowUpAdmission {
  inputId: string;
  message: string;
  acceptedAt: number;
  admissionSequence: number;
  state: 'queued' | 'delivered' | 'interrupted' | 'cancelled';
  mode?: 'follow_up' | 'steer';
  runId?: number;
  iteration?: number;
  dismissed?: boolean;
  delivery?: 'rejected' | 'accepted' | 'submitted' | 'included' | 'cancelled' | 'interrupted';
}

export interface RuntimeCommandOptions {
  commandId?: string;
  expectedRunId?: number;
  expectedRuntimeIncarnation?: string;
  /** Only observe an in-flight/retained command; never execute an unknown ID. */
  retryOnly?: boolean;
}

export interface RuntimeCommandReceipt {
  commandId: string;
  kind: string;
  payloadHash: string;
  acceptedAt: number;
  result?: unknown;
}

export interface RuntimeEventRetention {
  oldestAvailableSequence: number | null;
  lastAvailableSequence: number;
}

export interface RuntimePendingInteraction {
  requestId: string;
  kind: 'question' | 'approval';
  prompt: string;
  context?: Record<string, unknown>;
  allowedResponses?: string[];
  runId: number;
  runtimeIncarnation: string;
  createdAt: number;
}

export interface RuntimeSessionInfo {
  id: string;
  creatorPrincipalId?: string;
  createdAt: number;
  lastActivityAt: number;
  workingDirectory: string;
  model: string;
  reasoningEffort?: string;
  system?: string;
  maxIterations?: number;
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  toolMode: WorkspaceToolMode;
  /** Canonical runtime.toolProfile contribution reference used by the Host. */
  toolProfile: string;
  /** Opaque identity of the capability/plugin assembly used by the current Host. */
  pluginGeneration: string;
  approvalMode: RuntimeApprovalMode;
  capabilities: RuntimeDefaultCapabilities;
  skillPaths?: string[];
  plugins?: string[];
  /** Session-local allowlist intersected with the installation policy. Empty means no Plugin resources. */
  pluginResources?: string[];
  responseFormat?: import('@synax-ai/sdk').LanguageResponseFormat;
  /** Selected Markdown Agent resource identity, not its executable declarations. */
  agent?: string;
  /** Original user-submitted prompts for input history; skill expansion does not rewrite these entries. */
  promptHistory?: string[];
  /** Cumulative provider usage across the session; context contains the latest request context facts. */
  usage?: AgentDoneUsage;
  /** Latest context when the run has no complete, billable usage. */
  contextUsage?: AgentDoneUsage['context'];
  runtimeIncarnation: string;
  projectionAsOfSequence: number;
  eventRetention: RuntimeEventRetention;
  runPhase: RuntimeRunPhase;
  /** Start timestamp for the current active run, derived from its durable event envelope. */
  runStartedAt?: number;
  sessionHealth: RuntimeSessionHealth;
  recoveryReview?: import('@cortx-ai/core').RecoveryCall[];
  resumable: boolean;
  acceptsPrompt: boolean;
  pendingInteraction: RuntimePendingInteraction | null;
  pendingRequests?: import('@cortx-ai/sdk').InteractionRequest[];
  runId?: number;
  inputReceipts?: RuntimeFollowUpAdmission[];
  queuedInputs: RuntimeFollowUpAdmission[];
  /** Compatibility view. Prefer runPhase. */
  isRunning: boolean;
  eventCount: number;
  metadata?: RuntimeSessionMetadata;
}

export interface RuntimeSessionCreateRequest {
  /** Bind an installed Agent resource without starting a run. Never an execution or trust declaration. */
  agent?: Pick<import('@cortx-ai/sdk').AgentCatalogEntry, 'plugin' | 'id'>;
  id?: string;
  creatorPrincipalId?: string;
  workingDirectory?: string;
  model?: string;
  reasoningEffort?: string;
  system?: string;
  maxIterations?: number;
  contextWindowTokens?: number;
  tools?: Tool[];
  toolMode?: WorkspaceToolMode;
  approvalMode?: RuntimeApprovalMode;
  capabilities?: RuntimeDefaultCapabilities;
  skillPaths?: string[];
  plugins?: string[];
  pluginResources?: string[];
  responseFormat?: import('@synax-ai/sdk').LanguageResponseFormat;
  contributions?: CortxContributionConfig[];
  metadata?: RuntimeSessionMetadata;
}

export interface RuntimeSessionCopyRequest {
  point?: { throughSequence: number; expectedSequence: number; expectedRuntimeIncarnation: string };
  id?: string;
  metadata?: RuntimeSessionMetadata;
}

export interface RuntimeSessionUpdateRequest {
  model?: string;
  reasoningEffort?: string | null;
  toolMode?: WorkspaceToolMode;
  approvalMode?: RuntimeApprovalMode;
  contextWindowTokens?: number;
  capabilities?: RuntimeDefaultCapabilities;
  skillPaths?: string[];
  plugins?: string[];
  /** Replace the Session allowlist; cannot grant resources excluded by the installation. */
  pluginResources?: string[];
  metadata?: RuntimeSessionMetadata;
}

export interface RuntimeSessionContextMetadata {
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  systemPromptTokens: number;
  toolDefinitionTokens: number;
  toolCount: number;
  skillSummaryTokens: number;
  skillCount: number;
}

export interface ManagedRuntimeSession {
  id: string;
  observeSessionLifecycle?: (event: AgentEvent) => void;
  cortx: Cortx;
  createdAt: number;
  lastActivityAt: number;
  workingDirectory: string;
  model: string;
  reasoningEffort?: string;
  system?: string;
  maxIterations?: number;
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  toolMode: WorkspaceToolMode;
  toolProfile: string;
  pluginGeneration: string;
  workspace?: WorkspaceCapabilityResource;
  approvalMode: RuntimeApprovalMode;
  requestedCapabilities: RuntimeDefaultCapabilities;
  capabilities: RuntimeDefaultCapabilities;
  skillPaths?: string[];
  legacySkillPackReferences?: string[];
  plugins?: string[];
  pluginResources?: string[];
  responseFormat?: import('@synax-ai/sdk').LanguageResponseFormat;
  pluginPrompts?: PluginPromptResource[];
  mountedSkills?: SkillInfo[];
  agentBinding?: RuntimeAgentBinding;
  promptHistory: string[];
  requestTools: Tool[];
  contributions: CortxContributionConfig[];
  scope: CortxHostScope;
  runScope?: CortxHostScope;
  creatorPrincipalId?: string;
  events: AgentEvent[];
  eventEnvelopes: import('@cortx-ai/sdk').RuntimeAgentEventEnvelope[];
  usage?: AgentDoneUsage;
  /** Latest context when the run has no complete, billable usage. */
  contextUsage?: AgentDoneUsage['context'];
  subscribers: Set<(event: AgentEvent) => void>;
  envelopeSubscribers: Set<(event: import('@cortx-ai/sdk').RuntimeAgentEventEnvelope) => void>;
  streamSubscribers: Set<(event: RuntimeAgentStreamEnvelope) => void>;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  isRunning: boolean;
  runPhase: RuntimeRunPhase;
  sessionHealth: RuntimeSessionHealth;
  pendingInteraction?: RuntimePendingInteraction;
  /** Live human UI channels; never persisted or inferred from observers. */
  interactionHosts?: Set<symbol>;
  recoveryReview?: import('@cortx-ai/core').RecoveryCall[];
  resumable: boolean;
  inputSource: RuntimeInputSource;
  commandLedger: RuntimeCommandLedger;
  pendingSummaryCommits: AggregateCommitInput[];
  runPromise?: Promise<void>;
  runId: number;
  nextEventSequence: number;
  streamOffset: number;
  eventRetention: RuntimeEventRetention;
  agentSessions: SubAgentSessionStore;
  contextMetadata: RuntimeSessionContextMetadata;
  metadata?: RuntimeSessionMetadata;
}

export type SessionProjection = RuntimeSessionInfo;

export interface RuntimeSessionLocalState {
  agentSessions: SubAgentSessionStore;
  getMessages(): LanguageMessage[];
  replaceMessages(messages: LanguageMessage[]): void;
}
