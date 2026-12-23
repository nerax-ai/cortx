import type { PortableAgentPresetSelection, PortableUnavailableAgentPreset } from './envelopes/product.js';
import type { PortableJsonValue } from './envelopes/common.js';
import type { PortableOperationEnvelope, PortableOperationKindDescriptor } from './envelopes/operation.js';

export const ORCHESTRATION_SCHEMA_VERSION = 1 as const;

export type PortableOrchestrationSource = 'web' | 'http' | 'agent-tool' | 'automation';
export type PortableAttentionReason = 'approval' | 'credential' | 'trust' | 'irreversible-confirmation';

export interface PortableResourceRevision {
  revision: number;
  action: string;
  actorId: string;
  changedAt: number;
  state: PortableJsonValue;
}

export interface PortableGoal {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  goalId: string;
  projectId: string;
  sessionId: string;
  ownerPrincipalId: string;
  title: string;
  description: string;
  state: 'active' | 'completed' | 'cleared';
  revision: number;
  createdAt: number;
  updatedAt: number;
  history: PortableResourceRevision[];
}

export type PortablePlanReviewState = 'draft' | 'revision_requested' | 'approved';
export type PortablePlanStepState = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface PortablePlanStep {
  stepId: string;
  title: string;
  status: PortablePlanStepState;
  attempt: number;
  failure?: string;
  completedAt?: number;
}

export interface PortablePlan {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  planId: string;
  projectId: string;
  sessionId: string;
  goalId?: string;
  ownerPrincipalId: string;
  title: string;
  reviewState: PortablePlanReviewState;
  revisionRequest?: string;
  completionState: 'active' | 'completed';
  steps: PortablePlanStep[];
  revision: number;
  createdAt: number;
  updatedAt: number;
  history: PortableResourceRevision[];
}

export interface PortableTodo {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  todoId: string;
  projectId: string;
  sessionId: string;
  ownerPrincipalId: string;
  turnId?: string;
  title: string;
  state: 'pending' | 'completed' | 'cancelled';
  revision: number;
  createdAt: number;
  updatedAt: number;
  history: PortableResourceRevision[];
}

export type PortableTemplateKind = 'session' | 'prompt' | 'command' | 'agent-preset-reference';
export type PortableTemplateScope = { kind: 'global' } | { kind: 'project'; projectId: string };

export interface PortableTemplateBody {
  title?: string;
  prompt?: string;
  command?: string;
  agentPreset?: PortableAgentPresetSelection;
  unavailableAgentPreset?: PortableUnavailableAgentPreset;
  overrides?: Record<string, PortableJsonValue>;
}

export interface PortableTemplate {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  templateId: string;
  profileId: string;
  ownerPrincipalId: string;
  scope: PortableTemplateScope;
  kind: PortableTemplateKind;
  name: string;
  description: string;
  body: PortableTemplateBody;
  state: 'active' | 'archived';
  revision: number;
  createdAt: number;
  updatedAt: number;
  history: PortableResourceRevision[];
}

export interface PortableTemplateListItem extends PortableTemplate {
  inheritance: 'global' | 'project';
}

export interface PortableTemplateList {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  projectId?: string;
  query?: string;
  templates: PortableTemplateListItem[];
}

export interface PortableWorkflowStageDefinition {
  stageId: string;
  title: string;
  operationKind: string;
  input?: PortableJsonValue;
  stopFor?: PortableAttentionReason;
}

export interface PortableWorkflowDefinition {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  workflowId: string;
  profileId: string;
  ownerPrincipalId: string;
  scope: PortableTemplateScope;
  name: string;
  description: string;
  stages: PortableWorkflowStageDefinition[];
  state: 'active' | 'archived';
  revision: number;
  createdAt: number;
  updatedAt: number;
  history: PortableResourceRevision[];
}

export interface PortableWorkflowStageRun {
  stageId: string;
  title: string;
  state: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  attempt: number;
  input?: PortableJsonValue;
  output?: PortableJsonValue;
  failure?: string;
}

export interface PortableWorkflowStopReason {
  code: PortableAttentionReason | 'stage-failed' | 'cancelled' | 'paused';
  message: string;
  stageId?: string;
  recovery: 'human-resume' | 'retry-stage' | 'resume' | 'none';
}

export interface PortableWorkflowRun {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  workflowRunId: string;
  workflowId: string;
  workflowRevision: number;
  projectId: string;
  sessionId: string;
  ownerPrincipalId: string;
  operation: PortableOperationEnvelope;
  operationDescriptor: PortableOperationKindDescriptor;
  stages: PortableWorkflowStageRun[];
  currentStageIndex: number;
  inputs?: PortableJsonValue;
  outputs?: PortableJsonValue;
  stopReason?: PortableWorkflowStopReason;
  revision: number;
  createdAt: number;
  updatedAt: number;
  history: PortableResourceRevision[];
}

export interface PortableAutomationSchedule {
  kind: 'interval';
  everyMs: number;
}

export interface PortableAutomationRun {
  automationRunId: string;
  trigger: 'scheduled' | 'run-now' | 'human-resume';
  scheduledFor: number;
  state: 'attention_required' | 'session_created' | 'failed';
  sessionId?: string;
  stopReason?: PortableWorkflowStopReason;
  resumeState?: 'draft' | 'active' | 'paused';
  resumeNextRunAt?: number;
  error?: string;
  createdAt: number;
  completedAt?: number;
}

export interface PortableAutomation {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  automationId: string;
  projectId: string;
  ownerPrincipalId: string;
  name: string;
  templateId: string;
  workflowId?: string;
  schedule: PortableAutomationSchedule;
  delegatedCapabilities: string[];
  stopFor?: PortableAttentionReason;
  state: 'draft' | 'active' | 'paused' | 'attention_required';
  nextRunAt?: number;
  runs: PortableAutomationRun[];
  revision: number;
  createdAt: number;
  updatedAt: number;
  history: PortableResourceRevision[];
}

export interface PortableSessionOrchestrationProgress {
  total: number;
  completed: number;
  failed: number;
}

export interface PortableSessionOrchestrationContext {
  schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
  projectId: string;
  sessionId: string;
  goal?: PortableGoal;
  plan?: PortablePlan;
  todos: PortableTodo[];
  workflowRuns: PortableWorkflowRun[];
  progress: PortableSessionOrchestrationProgress;
}
