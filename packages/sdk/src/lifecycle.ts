import type { LanguageMessage, LanguageToolCallContent } from '@synax-ai/sdk';
import type { AgentEvent, ErrorCode } from './events.js';
import type { Tool, ToolContext, ToolResult } from './tools.js';

export interface AgentBoundaryContext {
  sessionId: string;
  runId?: number;
  signal: AbortSignal;
  /** Existing owner deadline; nested work must not reset the turn budget. */
  deadline?: number;
}
export type AgentAllowDecision = { action?: 'allow' };
export type AgentDenyDecision = { action: 'deny'; reason?: string; code?: ErrorCode };
export interface AgentInput extends AgentBoundaryContext {
  source: 'prompt' | 'follow_up' | 'steer';
  inputId?: string;
  message: LanguageMessage;
}
export type AgentInputDecision =
  AgentAllowDecision | AgentDenyDecision | { action: 'rewrite'; message: LanguageMessage };
export interface AgentModelRequestInput extends AgentBoundaryContext {
  iteration: number;
  messages: LanguageMessage[];
  tools: Tool[];
}
export type AgentModelRequestDecision =
  | AgentAllowDecision
  | AgentDenyDecision
  | { action: 'rewriteMessages'; messages: LanguageMessage[] }
  | { action: 'rewriteTools'; tools: Tool[] };
export interface AgentToolInput extends AgentBoundaryContext {
  toolCall: LanguageToolCallContent;
  tool?: Tool;
  input: Record<string, unknown>;
  toolContext: ToolContext;
}
export type AgentToolDecision =
  | AgentAllowDecision
  | { action: 'deny'; reason?: string; result?: ToolResult | string }
  | { action: 'rewrite'; input: string | Record<string, unknown> }
  | { action: 'shortCircuit'; result: ToolResult | string; isError?: boolean };
export type AgentToolOutcome = 'success' | 'error' | 'timeout' | 'aborted';
export interface AgentToolResultInput extends AgentBoundaryContext {
  toolCall: LanguageToolCallContent;
  tool: Tool;
  result: ToolResult;
  outcome: AgentToolOutcome;
}
export interface AgentSubAgentInput extends AgentBoundaryContext {
  parentToolCallId: string;
  prompt: string;
  description: string;
  isBackground: boolean;
}
type MaybePromise<T> = T | Promise<T>;

/** One ordered decision contribution. Observations belong to eventObserver, never here. */
export interface AgentLifecycleContribution {
  beforeCompaction?(input: AgentBoundaryContext): MaybePromise<void>;
  /** Called only after the compaction checkpoint has committed (when a durable store is configured). */
  afterCompaction?(input: AgentBoundaryContext): MaybePromise<void>;
  beforeInput?(input: AgentInput): MaybePromise<AgentInputDecision>;
  beforeModelRequest?(input: AgentModelRequestInput): MaybePromise<AgentModelRequestDecision>;
  beforeToolCall?(input: AgentToolInput): MaybePromise<AgentToolDecision>;
  /** All transforms and schema validation precede every authorization. Any deny is final. */
  authorizeToolCall?(input: AgentToolInput): MaybePromise<AgentAllowDecision | AgentDenyDecision>;
  afterToolExecute?(input: AgentToolResultInput): MaybePromise<{ result: ToolResult }>;
  recoverError?(
    input: AgentBoundaryContext & { event: AgentEvent & { type: 'error' }; error: Error; code?: ErrorCode },
  ): MaybePromise<{ action: 'retry'; delayMs?: number; reason?: string } | { action: 'decline'; reason?: string }>;
  handleContextOverflow?(
    input: AgentBoundaryContext & {
      /** Active request context, including the previous summary. */
      messages: LanguageMessage[];
      history: LanguageMessage[];
      compaction?: import('./runtime.js').AgentCompaction;
    },
  ): MaybePromise<({ action: 'recover' } & import('./runtime.js').AgentCompaction) | { action: 'decline'; reason?: string }>;
  beforeStop?(
    input: AgentBoundaryContext & { iteration: number; continuationCount: number },
  ): MaybePromise<{ action: 'stop' } | { action: 'continue'; message: string }>;
  beforeSubAgent?(
    input: AgentSubAgentInput,
  ): MaybePromise<AgentAllowDecision | (AgentDenyDecision & { result?: ToolResult | string })>;
}
