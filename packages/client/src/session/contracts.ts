import type {
  AgentCatalogEntry,
  AgentPluginCatalogEntry,
  AgentDoneUsage,
  ContextUsageSource,
  RuntimeAgentEventEnvelope,
} from '@cortx-ai/sdk';
import type { AgentState } from './types.js';

export type WebWorkspaceToolMode = string;
export type WebApprovalMode = 'deny' | 'interactive' | 'full-access';
export type WebRunPhase = 'idle' | 'running' | 'waiting_user' | 'waiting_approval' | 'aborting' | 'interrupted';
export type WebSessionHealth = 'healthy' | 'run_failed' | 'durability_failed';
export type WebEventConnectionPhase =
  | 'connecting'
  | 'replaying'
  | 'live'
  | 'resyncing'
  | 'reconnecting'
  | 'disconnected'
  | 'closed';

export interface WebEventConnectionState {
  phase: WebEventConnectionPhase;
  sessionId?: string;
  lastSequence?: number;
  lastEventAt?: number;
  message?: string;
  updatedAt: number;
}

export interface WebEventHistoryState {
  sessionId?: string;
  hasMoreBefore: boolean;
  loadedEvents: number;
  firstSequence?: number;
  lastSequence?: number;
  loadingOlder: boolean;
  truncated?: boolean;
}

export interface WebRuntimeEventRetention {
  oldestAvailableSequence: number | null;
  lastAvailableSequence: number;
}

export function recoveryLines(session: Pick<WebRuntimeSessionInfo, 'runId' | 'recoveryReview' | 'resumable'>): string[] {
  const review = session.recoveryReview;
  if (!review) return [session.resumable ? 'Interrupted · safe to resume' : 'No recoverable checkpoint'];
  const labels = { completed: 'Result saved', not_started: 'Not executed', interrupted: 'Interrupted', unknown: 'External result unknown' };
  return [
    'Run ' + session.runId + ' · automatic resume blocked',
    'Compare call IDs with tool history, workspace files and external receipts. Abandoning does not undo effects.',
    ...review.map(call => [call.tool, call.id, labels[call.status]].join(' · ')),
  ];
}

export interface WebFollowUpAdmission {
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

export function inputReceiptLabel(item: WebFollowUpAdmission): string {
  const status = {
    accepted: 'Queued', submitted: 'In history · request unconfirmed',
    included: 'In model request ' + (item.iteration ?? '?') + ' · compliance unknown',
    rejected: 'Rejected by policy', interrupted: 'Interrupted · not carried forward',
    cancelled: 'Withdrawn', unknown: 'Delivery unknown',
  }[item.delivery ?? 'unknown'];
  return 'Run ' + (item.runId ?? '?') + ' · ' + (item.mode === 'steer' ? 'Steer' : 'Follow-up') + ' · ' + status;
}

export interface WebPendingInteraction {
  requestId: string;
  kind: 'question' | 'approval';
  prompt: string;
  allowedResponses?: string[];
  context?: Record<string, unknown>;
  runId: number;
  runtimeIncarnation: string;
  createdAt: number;
}

export interface WebRuntimeSessionInfo {
  id: string;
  createdAt: number;
  lastActivityAt: number;
  workingDirectory: string;
  model: string;
  reasoningEffort?: string;
  system?: string;
  maxIterations?: number;
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  toolMode: WebWorkspaceToolMode;
  toolProfile?: string;
  pluginGeneration?: string;
  approvalMode: WebApprovalMode;
  capabilities?: Record<string, unknown>;
  skillPaths?: string[];
  plugins?: string[];
  agent?: string;
  promptHistory?: string[];
  usage?: AgentDoneUsage;
  /** Latest context when the run has no complete, billable usage. */
  contextUsage?: AgentDoneUsage['context'];
  runtimeIncarnation: string;
  projectionAsOfSequence: number;
  eventRetention: WebRuntimeEventRetention;
  runPhase: WebRunPhase;
  /** Start timestamp for the current active run, preserved across reconnects and Session switches. */
  runStartedAt?: number;
  sessionHealth: WebSessionHealth;
  recoveryReview?: { id: string; tool: string; status: 'unknown' | 'not_started' | 'completed' | 'interrupted' }[];
  resumable: boolean;
  acceptsPrompt: boolean;
  pendingInteraction: WebPendingInteraction | null;
  pendingRequests?: import('@cortx-ai/sdk').InteractionRequest[];
  runId?: number;
  inputReceipts?: WebFollowUpAdmission[];
  queuedInputs: WebFollowUpAdmission[];
  isRunning: boolean;
  eventCount: number;
  metadata?: Record<string, unknown>;
}

export interface WebSessionSummary {
  id: string;
  createdAt: number;
  lastActivityAt: number;
  model: string;
  toolProfile: string;
  pluginGeneration: string;
  runtimeIncarnation: string;
  projectionAsOfSequence: number;
  runPhase: WebRunPhase;
  sessionHealth: WebSessionHealth;
  resumable: boolean;
  acceptsPrompt: boolean;
  isRunning: boolean;
}

export interface WebSessionBaseline {
  runtimeIncarnation: string;
  cursor: string;
  sessions: WebSessionSummary[];
}

export interface WebCreateSessionRequest {
  agent?: Pick<AgentCatalogEntry, 'plugin' | 'id'>;
  id?: string;
  workingDirectory?: string;
  model?: string;
  reasoningEffort?: string;
  system?: string;
  maxIterations?: number;
  contextWindowTokens?: number;
  /** Must be a canonical runtime.toolProfile `use`; aliases are display-only. */
  toolMode?: WebWorkspaceToolMode;
  approvalMode?: WebApprovalMode;
  capabilities?: Record<string, unknown>;
  skillPaths?: string[];
  plugins?: string[];
  metadata?: Record<string, unknown>;
}

export interface WebUpdateSessionRequest {
  model?: string;
  reasoningEffort?: string | null;
  toolMode?: WebWorkspaceToolMode;
  approvalMode?: WebApprovalMode;
  contextWindowTokens?: number;
  plugins?: string[];
  metadata?: Record<string, unknown>;
}

export interface WebCommandMetadata {
  commandId: string;
  expectedRunId?: number;
  expectedRuntimeIncarnation: string;
  retryOnly?: boolean;
}

export interface WebAgentLaunchRequest {
  plugin: string;
  agent: string;
  prompt: string;
  session?: WebCreateSessionRequest;
}

export type WebAgentInfo = AgentCatalogEntry;
export type WebAgentPluginInfo = AgentPluginCatalogEntry;

export type WebAgentPluginInstallRequest = import('@cortx-ai/sdk').AgentPluginInstallRequest;
export type WebAgentPluginUpdateRequest = import('@cortx-ai/sdk').AgentPluginUpdateRequest;

export interface WebToolProfileInfo {
  id: string;
  use: string;
  name?: string;
  description?: string;
  pluginId?: string;
  packageName?: string;
  tools: Array<{ use: string; options?: Record<string, unknown> }>;
}

export interface WebWorkspaceDirectoryEntry {
  name: string;
  path: string;
}

export interface WebWorkspaceDirectoryListing {
  roots: string[];
  current: string;
  parent?: string;
  entries: WebWorkspaceDirectoryEntry[];
}

export interface WebSkillInfo {
  name: string;
  description: string;
  arguments?: string[];
  dirPath: string;
}

export interface WebReasoningEffortOption {
  value: string;
  label: string;
}

export interface WebModelInfo {
  id: string;
  name: string;
  contextWindowTokens?: number;
  reasoningEfforts?: WebReasoningEffortOption[];
}

export interface WebEventHistoryResponse {
  events: RuntimeAgentEventEnvelope[];
  runtimeIncarnation?: string;
  retention?: WebRuntimeEventRetention;
  resetRequired?: boolean;
  replayComplete?: boolean;
  page?: {
    hasMoreBefore?: boolean;
    hasMoreAfter?: boolean;
    firstSequence?: number;
    lastSequence?: number;
  };
}

export interface SessionControllerSnapshot {
  commandRecovery?: import('./command-recovery.js').SessionCommandRecovery;
  phase: 'connecting' | 'ready' | 'failed' | 'closed';
  error: string | null;
  runtimeIncarnation?: string;
  activeSessionId: string | null;
  session: WebRuntimeSessionInfo | null;
  sessions: WebRuntimeSessionInfo[];
  models: WebModelInfo[];
  toolProfiles: WebToolProfileInfo[];
  agents: WebAgentInfo[];
  plugins: WebAgentPluginInfo[];
  connection: WebEventConnectionState;
  history: WebEventHistoryState;
  agent: AgentState;
}
