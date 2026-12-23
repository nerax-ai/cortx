import type { AgentEvent } from './events.js';
import type { LanguageMessage, LanguageToolResultContent } from '@synax-ai/sdk';
import type { EndpointLanguageClient } from '@synax-ai/sdk';

/** The only language capability needed by the agent; a Synax client satisfies it directly. */
export type AgentLanguageClient = Pick<EndpointLanguageClient, 'stream'>;

export interface AgentCompaction {
  /** Exclusive boundary in the uncompressed message history, not an event sequence. */
  through: number;
  summary: LanguageMessage[];
}

export const AGENT_RUN_CHECKPOINT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MODEL_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_TURN_TIMEOUT_MS = 180_000;
export const DEFAULT_MAX_ITERATIONS = 20;

export interface AgentRunLimits {
  maxIterations?: number;
  maxRetries?: number;
  maxOverflowRecoveries?: number;
  /** Maximum inactivity between Provider stream events before that attempt is aborted. */
  modelRequestTimeoutMs?: number;
  turnTimeoutMs?: number;
  toolTimeoutMs?: number;
  tokenBudget?: number;
}

export interface AgentTraceSpan {
  name: string;
  attributes?: Record<string, unknown>;
  end(error?: unknown): void | Promise<void>;
}

export interface AgentTracer {
  startSpan(name: string, attributes?: Record<string, unknown>): AgentTraceSpan | Promise<AgentTraceSpan>;
}

export interface AgentRunRecorder {
  recordEvent(event: AgentEvent, context: AgentRecorderContext): void | Promise<void>;
  recordCheckpoint?(checkpoint: AgentRunCheckpoint): void | Promise<void>;
}

export interface AgentRecorderContext {
  sessionId: string;
  iteration: number;
  phase?: string;
}

export type AgentRunCheckpointKind = 'turn_start' | 'turn_end' | 'tool_intent' | 'tool_result' | 'compaction' | 'terminal';

export interface AgentRunCheckpoint {
  schemaVersion: typeof AGENT_RUN_CHECKPOINT_SCHEMA_VERSION;
  sessionId: string;
  runId?: number;
  iteration: number;
  kind: AgentRunCheckpointKind;
  state: AgentRunCheckpointState;
}

export interface AgentRunCheckpointState {
  phase: string;
  lastEvent: AgentEvent;
  terminal: boolean;
  messages?: LanguageMessage[];
  compaction?: AgentCompaction;
  /** Absent on old writers: never infer that a missing result means not executed. */
  toolIntents?: string[];
  pendingToolResults?: LanguageToolResultContent[];
}

export interface AgentRunResumeState {
  sessionId: string;
  checkpoint: AgentRunCheckpoint;
}

export interface AgentDurableRunStore {
  saveCheckpoint(checkpoint: AgentRunCheckpoint): void | Promise<void>;
  loadCheckpoint(sessionId: string): AgentRunCheckpoint | undefined | Promise<AgentRunCheckpoint | undefined>;
  listCheckpoints?(): AgentRunCheckpoint[] | Promise<AgentRunCheckpoint[]>;
  deleteCheckpoint?(sessionId: string): void | Promise<void>;
}
