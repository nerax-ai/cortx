import type { PortableActorEnvelope } from './envelopes/actor.js';
import type { PortableActionDescriptor } from './envelopes/action.js';
import type { PortableJsonValue } from './envelopes/common.js';
import type { PortableProjectSession } from './envelopes/product.js';

export const CHILD_AGENT_DOMAIN_SCHEMA_VERSION = 1 as const;

export type PortableChildSessionStatus =
  | 'queued'
  | 'running'
  | 'attention_required'
  | 'completed'
  | 'failed'
  | 'interrupted';

export type PortableChildSessionStopCode =
  | 'recursion_limit'
  | 'child_count_limit'
  | 'concurrency_limit'
  | 'token_budget'
  | 'time_budget'
  | 'delegation_denied'
  | 'session_allocation_failed'
  | 'parent_interrupted';

export interface PortableChildSessionStopReason {
  code: PortableChildSessionStopCode;
  message: string;
  retryable: boolean;
}

export interface PortableChildSessionBudget {
  maxDepth: number;
  maxChildren: number;
  maxConcurrentChildren: number;
  maxTokens: number;
  maxTimeMs: number;
  consumedTokens: number;
  elapsedMs: number;
}

export interface PortableChildDelegation {
  workspaceRoot: string;
  capabilities: string[];
  models: string[];
  tools: string[];
  skills: string[];
  egressDestinations: string[];
  permissionProfile: 'standard' | 'full-access';
}

export interface PortableChildSessionMessage {
  messageId: string;
  senderActorId: string;
  senderKind: PortableActorEnvelope['kind'];
  text: string;
  createdAt: number;
}

export interface PortableChildSessionWork {
  schemaVersion: typeof CHILD_AGENT_DOMAIN_SCHEMA_VERSION;
  parentSessionId: string;
  rootSessionId: string;
  depth: number;
  actorId: string;
  delegatedByActorId: string;
  delegationChain: string[];
  prompt: string;
  status: PortableChildSessionStatus;
  attention: boolean;
  progress: { completed: number; total?: number; label?: string };
  budget: PortableChildSessionBudget;
  delegation: PortableChildDelegation;
  messages: PortableChildSessionMessage[];
  stopReason?: PortableChildSessionStopReason;
}

export interface PortableSessionContextInventoryItem {
  id: string;
  source: 'runtime' | 'server' | 'project' | 'workspace' | 'plugin' | 'mcp';
  trust: 'trusted' | 'untrusted';
  label?: string;
  reference?: string;
}

export interface PortableSessionContextSnapshot {
  schemaVersion: typeof CHILD_AGENT_DOMAIN_SCHEMA_VERSION;
  project: {
    projectId: string;
    profileId: string;
    runtimeDomainId: string;
    workspaceRoot: string;
  };
  productSession: {
    sessionId: string;
    parentSessionId?: string;
    rootSessionId: string;
    title: string;
    revision: number;
  };
  session: {
    sessionId: string;
    model: string;
    runPhase: string;
  };
  branch?: string;
  goal?: Record<string, PortableJsonValue>;
  plan?: Record<string, PortableJsonValue>;
  tools: PortableSessionContextInventoryItem[];
  skills: PortableSessionContextInventoryItem[];
  agents: PortableSessionContextInventoryItem[];
  files: PortableSessionContextInventoryItem[];
  commands: PortableSessionContextInventoryItem[];
  prompts: PortableSessionContextInventoryItem[];
  plugins: PortableSessionContextInventoryItem[];
  mcp: PortableSessionContextInventoryItem[];
  policy: {
    approval: 'authenticated-human-only';
    permissionProfile: 'standard' | 'full-access';
    capabilities: string[];
    egressDestinations: string[];
  };
  budget: PortableChildSessionBudget;
  recovery: { resumable: boolean; reason?: string };
  provenance: { source: 'runtime-server'; trust: 'trusted'; untrustedContextPresent: boolean };
}

export interface PortableSafeToolResult {
  ok: boolean;
  kind: string;
  message: string;
  refs: Record<string, string>;
  data?: Record<string, PortableJsonValue>;
  reason?: PortableChildSessionStopReason;
}

export interface PortableChildSessionCreationResult {
  productSession: PortableProjectSession;
  runtimeSession: {
    id: string;
    model: string;
    workingDirectory: string;
    runPhase: string;
    resumable: boolean;
  };
  context: PortableSessionContextSnapshot;
  toolResult: PortableSafeToolResult;
}

export interface PortableAgentActionCatalog {
  revision: string;
  actions: PortableActionDescriptor[];
}
