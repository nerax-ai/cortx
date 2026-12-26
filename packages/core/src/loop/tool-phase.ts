import type {
  AgentEvent,
  AgentRuntimeExtensions,
  LanguageToolCallContent,
  LanguageToolResultContent,
  Logger,
  Tool,
  ToolContext,
  ToolResult,
} from '@cortx-ai/sdk';
import { AgentEventQueue, drainQueuedEvents } from './events.js';
import { assertTurnDeadline, emitPhaseEvent, recordEventCheckpoint, withAbortSignal, withTurnDeadline, type AgentLoopRuntime } from './pipeline.js';
import { userAbortError } from './errors.js';
import { createInteractionPort } from '../interaction.js';
import type { AgentController } from '../types.js';

export interface ToolExecOutput {
  progressMessages: string[];
  finalOutput: string;
  isError: boolean;
  details?: unknown;
  disposition?: 'executed' | 'denied' | 'short_circuit' | 'invalid_input';
  uncertain?: boolean;
  outcome?: import('@cortx-ai/sdk').AgentToolOutcome;
}

export interface PendingToolExecution {
  tc: LanguageToolCallContent;
  tool?: Tool;
  beforeProgress: string[];
  readyOutput?: ToolExecOutput;
}

export interface ToolPhaseBaseContext {
  sessionId: string;
  runId?: number;
  workingDirectory: string;
  logger: Logger;
  signal?: AbortSignal;
  toolTimeoutMs?: number;
  askUser?: (question: string, toolCallId: string) => Promise<string>;
  hasUI?: boolean | (() => boolean);
  ui?: import('@cortx-ai/sdk').InteractionPort;
  controller?: AgentController;
}

export function isReadOnlyTool(tool: Tool): boolean {
  const sideEffects = tool.sideEffects ?? 'write';
  return sideEffects === 'none' || sideEffects === 'read';
}

export function formatToolResultOutput(result: ToolResult): string {
  const value = !result.success && result.output === undefined && result.error ? result.error : result.output;
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}

export function parseToolInput(input: LanguageToolCallContent['input']): Record<string, unknown> {
  const parsed = typeof input === 'string' ? JSON.parse(input) : input;
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : (() => { throw new Error('Tool input must be a JSON object'); })();
}

export function parseToolInputError(input: LanguageToolCallContent['input']): string | undefined {
  try {
    parseToolInput(input);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function withBeforeProgress(item: PendingToolExecution, output: ToolExecOutput): ToolExecOutput {
  return {
    ...output,
    progressMessages: [...item.beforeProgress, ...output.progressMessages],
  };
}

export function makeToolResult(tc: LanguageToolCallContent, output: ToolExecOutput): LanguageToolResultContent {
  return {
    type: 'tool-result',
    toolCallId: tc.toolCallId,
    toolName: tc.toolName,
    output: output.isError
      ? { type: 'error-text', value: output.finalOutput }
      : { type: 'text', value: output.finalOutput },
    isError: output.isError,
  };
}

export async function* emitToolPhaseOutput(
  runtime: AgentLoopRuntime,
  iteration: number,
  tc: LanguageToolCallContent,
  output: ToolExecOutput,
): AsyncGenerator<AgentEvent> {
  for (const text of output.progressMessages) {
    const event: AgentEvent = { type: 'tool_progress', toolCallId: tc.toolCallId, text };
    yield await emitPhaseEvent(runtime, 'tool.execute', iteration, event);
  }
  const event: AgentEvent = {
    type: 'tool_result',
    toolCallId: tc.toolCallId,
    result: output.finalOutput,
    isError: output.isError,
  };
  if (output.details !== undefined) event.details = output.details;
  yield await emitPhaseEvent(runtime, 'tool.execute', iteration, event);
}

export async function* executePendingOutput(
  item: PendingToolExecution,
  output: ToolExecOutput,
  runtime: AgentLoopRuntime,
  iteration: number,
  toolResults: LanguageToolResultContent[],
  checkpointToolResults?: LanguageToolResultContent[],
): AsyncGenerator<AgentEvent> {
  yield await emitPhaseEvent(runtime, 'tool.execute', iteration, { type: 'tool_completed', sessionId: runtime.sessionId, runId: runtime.runId, toolCallId: item.tc.toolCallId, toolName: item.tc.toolName, disposition: output.disposition ?? 'executed', outcome: output.outcome ?? (output.isError ? 'error' : 'success') });
  const toolResult = makeToolResult(item.tc, output);
  toolResults.push(toolResult);
  if (!checkpointToolResults?.some(result => result.toolCallId === toolResult.toolCallId))
    checkpointToolResults?.push(toolResult);
  yield* emitToolPhaseOutput(runtime, iteration, item.tc, output);
}

export async function runToolCall(
  tc: LanguageToolCallContent,
  tool: Tool,
  extensions: AgentRuntimeExtensions,
  baseCtx: ToolPhaseBaseContext & { emitEvent?: (event: AgentEvent) => void },
  budget: number,
): Promise<ToolExecOutput> {
  const progressMessages: string[] = [];
  const toolAbort = createChildAbortController(baseCtx.signal);
  const ctx: ToolContext = {
    sessionId: baseCtx.sessionId,
    runId: baseCtx.runId,
    toolCallId: tc.toolCallId,
    workingDirectory: baseCtx.workingDirectory,
    logger: baseCtx.logger.scope(tc.toolName),
    signal: toolAbort.signal,
    ui: createInteractionPort({ controller: baseCtx.controller, hasUI: baseCtx.hasUI ?? false,
      sessionId: baseCtx.sessionId, runId: baseCtx.runId, toolCallId: tc.toolCallId,
      // A background child may retain this port after the parent tool returns.
      // Keep the original run boundary even when tool cleanup unlinks its signal.
      signal: baseCtx.signal ? AbortSignal.any([baseCtx.signal, toolAbort.signal]) : toolAbort.signal,
      owner: tool.contribution?.owner, generation: tool.contribution?.generation, parent: baseCtx.ui,
      deadline: (baseCtx as { turnDeadline?: AgentLoopRuntime['turnDeadline'] }).turnDeadline?.expiresAt,
      publish: event => baseCtx.emitEvent?.(event),
    }),
    deadline: (baseCtx as { turnDeadline?: AgentLoopRuntime['turnDeadline'] }).turnDeadline?.expiresAt,
    reportProgress: (text) => progressMessages.push(text),
    askUser: baseCtx.askUser
      ? (question: string) => {
          const pending = baseCtx.askUser!(question, tc.toolCallId);
          if (typeof baseCtx.hasUI === 'function' ? baseCtx.hasUI() : baseCtx.hasUI) baseCtx.emitEvent?.({ type: 'user_question', question, toolCallId: tc.toolCallId });
          return withAbortSignal(toolAbort.signal, pending);
        }
      : undefined,
  };

  let uncertain = false;
  let result: ToolResult;
  let outcome: import('@cortx-ai/sdk').AgentToolOutcome;
  try {
    throwIfAborted(toolAbort.signal);
    assertTurnDeadline((baseCtx as { turnDeadline?: AgentLoopRuntime['turnDeadline'] }).turnDeadline);
    result = await withTurnDeadline(
      (baseCtx as { turnDeadline?: AgentLoopRuntime['turnDeadline'] }).turnDeadline,
      withAbortSignal(toolAbort.signal, withToolTimeout(Promise.resolve().then(() => {
        throwIfAborted(toolAbort.signal);
        return tool.execute(parseToolInput(tc.input), ctx);
      }), baseCtx.toolTimeoutMs, tc.toolName, toolAbort)),
    );
    outcome = result.success ? 'success' : 'error';
  } catch (error) {
    uncertain = !isReadOnlyTool(tool);
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    outcome = code === 'timeout' ? 'timeout' : toolAbort.signal.aborted ? 'aborted' : 'error';
    result = { success: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const initialOutput = formatToolResultOutput(result);
    if (initialOutput.length > budget) result = { ...result, output: budgetOutput(initialOutput, budget) };
    for (const contribution of extensions.lifecycle) {
      if (!contribution.afterToolExecute) continue;
      try {
        // A timed-out tool's signal is dead, but its owning turn may still be
        // alive. Post-execution notification uses that owner and its unchanged deadline.
        const notificationSignal = baseCtx.signal ?? toolAbort.signal;
        const operation = Promise.resolve().then(() => contribution.afterToolExecute!({
          sessionId: ctx.sessionId, runId: ctx.runId, signal: notificationSignal,
          deadline: (baseCtx as { turnDeadline?: AgentLoopRuntime['turnDeadline'] }).turnDeadline?.expiresAt,
          toolCall: structuredClone(tc), tool, result: structuredClone(result), outcome,
        }));
        const transformed = await withTurnDeadline(
          (baseCtx as { turnDeadline?: AgentLoopRuntime['turnDeadline'] }).turnDeadline,
          withAbortSignal(notificationSignal, operation),
        );
        if (outcome !== 'aborted' && outcome !== 'timeout') result = structuredClone(transformed.result);
      } catch (error) {
        if (outcome !== 'aborted' && outcome !== 'timeout') result = { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    let finalOutput = formatToolResultOutput(result);
    if (finalOutput.length > budget) finalOutput = budgetOutput(finalOutput, budget);
    return { progressMessages, finalOutput, isError: !result.success, details: result.details, disposition: 'executed', outcome, uncertain };
  } finally {
    toolAbort.cleanup();
  }
}

function budgetOutput(output: string, budget: number): string {
  const marker = `\n\n... (truncated, ${output.length} chars total) ...\n\n`;
  const window = Math.max(0, Math.floor((budget - marker.length) / 2));
  return window === 0 ? output.slice(0, Math.max(0, budget)) : `${output.slice(0, window)}${marker}${output.slice(-window)}`;
}

async function withToolTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  toolName: string,
  abortController: { abort(reason?: unknown): void },
): Promise<T> {
  if (timeoutMs === undefined) return promise;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => {
          const error = Object.assign(new Error(`Tool "${toolName}" timed out after ${timeoutMs}ms`), {
            code: 'timeout' as const,
          });
          abortController.abort(error);
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : userAbortError(String(signal.reason ?? 'aborted'));
}

function createChildAbortController(parent: AbortSignal | undefined): {
  signal: AbortSignal;
  abort(reason?: unknown): void;
  cleanup(): void;
} {
  const controller = new AbortController();
  if (!parent) {
    return {
      signal: controller.signal,
      abort: (reason?: unknown) => controller.abort(reason),
      cleanup: () => {},
    };
  }

  const abortFromParent = () => controller.abort(parent.reason);
  if (parent.aborted) {
    abortFromParent();
    return {
      signal: controller.signal,
      abort: (reason?: unknown) => controller.abort(reason),
      cleanup: () => {},
    };
  }

  parent.addEventListener('abort', abortFromParent, { once: true });
  return {
    signal: controller.signal,
    abort: (reason?: unknown) => controller.abort(reason),
    cleanup: () => parent.removeEventListener('abort', abortFromParent),
  };
}

export async function* runToolBatch(
  items: PendingToolExecution[],
  extensions: AgentRuntimeExtensions,
  baseCtx: ToolPhaseBaseContext,
  budget: number,
  logger: Logger,
  runtime?: AgentLoopRuntime,
): AsyncGenerator<AgentEvent, ToolExecOutput[]> {
  const iteration = (baseCtx as { iteration?: number }).iteration ?? 0;
  const durable = runtime?.durableStore ? runtime : undefined;
  const order = durable && items.length > 1 ? new Map(items.map((entry, i) => [entry.tc.toolCallId, i])) : undefined;
  if (durable && items.length) {
    durable.toolIntents?.push(...items.map(item => item.tc.toolCallId));
    await recordEventCheckpoint(durable, 'tool.execute', iteration, { type: 'tool_use', toolCall: items[0]!.tc });
    if (durable.isContextCurrent?.() === false || durable.checkpointFailed)
      throw new Error('Tool intent is no longer current');
  }
  const queue = new AgentEventQueue();
  const settled = yield* drainQueuedEvents(
    Promise.allSettled(
      items.map(async item => {
        const output = await runToolCall(item.tc, item.tool!, extensions, { ...baseCtx, emitEvent: event => queue.push(event) }, budget);
        if (durable && output.uncertain)
          throw new Error('External result unknown; inspect the tool call before starting another run');
        if (durable && order) {
          // A sibling can still be executing at crash time. Save each returned
          // result in call order without waiting for the whole batch to settle.
          const pending = durable.pendingToolResults!;
          pending.push(makeToolResult(item.tc, output));
          pending.sort((a, b) => (order.get(a.toolCallId) ?? -1) - (order.get(b.toolCallId) ?? -1));
          await recordEventCheckpoint(durable, 'tool.execute', iteration, {
            type: 'tool_result', toolCallId: item.tc.toolCallId, result: output.finalOutput, isError: output.isError,
          });
          (durable.savedBatchResults ??= new Set()).add(item.tc.toolCallId);
        }
        return output;
      }),
    ),
    queue,
    extensions,
    logger,
    runtime,
    'tool.execute',
    (baseCtx as { iteration?: number }).iteration ?? 0,
  );

  if (durable) {
    const failed = settled.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') {
      durable.checkpointFailed = true;
      throw failed.reason;
    }
  }
  return settled.map((output) =>
    output.status === 'fulfilled'
      ? output.value
      : {
          progressMessages: [],
          finalOutput: output.reason instanceof Error ? output.reason.message : String(output.reason),
          isError: true,
        },
  );
}

export function toolDecisionOutput(
  action: 'deny' | 'shortCircuit',
  rawResult: ToolResult | string | undefined,
  reason: string | undefined,
  isError: boolean | undefined,
): ToolExecOutput {
  const result =
    typeof rawResult === 'object' && rawResult !== null
      ? rawResult
      : {
          success: action === 'shortCircuit' && isError !== true,
          output: rawResult ?? (action === 'deny' ? (reason ?? 'Denied') : 'short-circuited'),
        };
  const output: ToolExecOutput = {
    progressMessages: [],
    finalOutput: formatToolResultOutput(result),
    isError: action === 'deny' || !result.success,
  };
  if (result.details !== undefined) output.details = result.details;
  return output;
}
