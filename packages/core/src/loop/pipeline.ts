import { snapshotAgentData } from '@cortx-ai/sdk';
import type { AgentLanguageClient as LanguageClient } from '@cortx-ai/sdk';
import type {
  AgentDurableRunStore,
  AgentCompaction,
  AgentRunCheckpoint,
  AgentEvent,
  AgentRunRecorder,
  AgentTraceSpan,
  AgentTracer,
  AgentRuntimeExtensions,
  Logger,
  LanguageMessage,
  LanguageToolResultContent,
} from '@cortx-ai/sdk';
import { AGENT_RUN_CHECKPOINT_SCHEMA_VERSION as CHECKPOINT_SCHEMA_VERSION } from '@cortx-ai/sdk';
import type { AgentController, CortxConfig } from '../types.js';
import { emit } from './events.js';
import { userAbortError } from './errors.js';

// Only outstanding writes live here. History remains exclusively in the store.
// All Core instances sharing a store/session use one transaction order, so a
// cancelled compaction's compensation cannot cross a newer run's commit.
const checkpointWriters = new WeakMap<AgentDurableRunStore, Map<string, Promise<void>>>();
const checkpointOwners = new WeakMap<AgentDurableRunStore, Map<string, symbol>>();

/** Ephemeral execution ownership, shared by Core instances using one store. */
export function claimCheckpointOwnership(store: AgentDurableRunStore | undefined, sessionId: string) {
  const token = Symbol();
  let owners = store && checkpointOwners.get(store);
  if (store && !owners) {
    owners = new Map();
    checkpointOwners.set(store, owners);
  }
  owners?.set(sessionId, token);
  let released = false;
  return {
    isCurrent: () => !released && (!owners || owners.get(sessionId) === token),
    release: () => {
      released = true;
      if (owners?.get(sessionId) === token) owners.delete(sessionId);
    },
  };
}

async function withCheckpointWrite<T>(
  store: AgentDurableRunStore | undefined,
  sessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (!store) return operation();
  let writers = checkpointWriters.get(store);
  if (!writers) {
    writers = new Map();
    checkpointWriters.set(store, writers);
  }
  const work = (writers.get(sessionId) ?? Promise.resolve()).then(operation);
  const tail = work.then(
    () => undefined,
    () => undefined,
  );
  writers.set(sessionId, tail);
  try {
    return await work;
  } finally {
    if (writers.get(sessionId) === tail) writers.delete(sessionId);
  }
}

export async function loadAgentCheckpoint(
  store: AgentDurableRunStore | undefined,
  sessionId: string,
): Promise<AgentRunCheckpoint | undefined> {
  return withCheckpointWrite(store, sessionId, async () => store?.loadCheckpoint(sessionId));
}

export interface AgentLoopRuntime extends Pick<
  CortxConfig,
  | 'model'
  | 'reasoning'
  | 'maxOutputTokens'
  | 'responseFormat'
  | 'temperature'
  | 'workingDirectory'
  | 'autoContinueLimit'
  | 'toolResultBudget'
  | 'maxConcurrentTools'
  | 'maxConcurrentAgents'
  | 'limits'
  | 'hasUI'
  | 'ui'
> {
  language: LanguageClient;
  extensions: AgentRuntimeExtensions;
  logger: Logger;
  tracer?: AgentTracer;
  recorder?: AgentRunRecorder;
  durableStore?: AgentDurableRunStore;
  sessionId: string;
  runId?: number;
  abortController: AbortController;
  controller?: AgentController;
  askUser?: (question: string) => Promise<string>;
  askUserForTool?: (question: string, toolCallId: string) => Promise<string>;
  turnDeadline?: AgentTurnDeadline;
  checkpointState?: AgentCheckpointStateProvider;
  stopContinuationCount?: number;
  toolIntents?: string[];
  pendingToolResults?: LanguageToolResultContent[];
  checkpointFailed?: boolean;
  savedBatchResults?: Set<string>;
  pendingInputs?: Array<{ id: string; index: number; message: LanguageMessage }>;
  compaction?: AgentCompaction;
  isContextCurrent?: () => boolean;
  onCompaction?: (compaction: AgentCompaction) => void;
  onCheckpointCommitted?: () => void;
}

export interface AgentLoopPhaseInput {
  runtime: AgentLoopRuntime;
}

export type AgentLoopPhaseName =
  'control' | 'policy' | 'turn' | 'model' | 'completion' | 'tool.prepare' | 'tool.execute';

export interface AgentCheckpointStateSnapshot {
  messages?: LanguageMessage[];
  compaction?: AgentCompaction;
  pendingToolResults?: LanguageToolResultContent[];
}

export interface AgentCheckpointStateProvider {
  snapshot(): AgentCheckpointStateSnapshot;
}

export interface AgentLoopLimits {
  maxIterations: number;
  maxRetries: number;
  maxOverflowRecoveries: number;
}

export interface AgentTurnDeadline {
  iteration: number;
  timeoutMs: number;
  expiresAt: number;
  controller: AbortController;
}

export function createTurnDeadline(
  iteration: number,
  timeoutMs: number | undefined,
  controller: AbortController,
): AgentTurnDeadline | undefined {
  if (timeoutMs === undefined) return undefined;
  return { iteration, timeoutMs, expiresAt: Date.now() + timeoutMs, controller };
}

export function createTurnTimeoutError(deadline: AgentTurnDeadline): Error & { code: 'timeout' } {
  return Object.assign(new Error(`Turn ${deadline.iteration} timed out after ${deadline.timeoutMs}ms`), {
    code: 'timeout' as const,
  });
}

export function assertTurnDeadline(deadline?: AgentTurnDeadline): void {
  if (!deadline || deadline.expiresAt > Date.now()) return;
  const error = createTurnTimeoutError(deadline);
  deadline.controller.abort(error);
  throw error;
}

export async function withTurnDeadline<T>(deadline: AgentTurnDeadline | undefined, operation: Promise<T>): Promise<T> {
  if (!deadline) return operation;
  const remainingMs = deadline.expiresAt - Date.now();
  if (remainingMs <= 0) {
    void operation.catch(() => undefined);
    assertTurnDeadline(deadline);
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => {
          const error = createTurnTimeoutError(deadline);
          deadline.controller.abort(error);
          reject(error);
        }, remainingMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function withAbortSignal<T>(signal: AbortSignal | undefined, operation: Promise<T>): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) {
    // The caller may have started an operation before cancellation won the race.
    void operation.catch(() => undefined);
    throw signal.reason instanceof Error ? signal.reason : userAbortError(String(signal.reason ?? 'aborted'));
  }

  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        onAbort = () =>
          reject(signal.reason instanceof Error ? signal.reason : userAbortError(String(signal.reason ?? 'aborted')));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function startPhaseSpan(
  runtime: AgentLoopRuntime,
  phase: AgentLoopPhaseName,
  attributes?: Record<string, unknown>,
): Promise<AgentTraceSpan | undefined> {
  return runtime.tracer?.startSpan(`agent.${phase}`, { sessionId: runtime.sessionId, phase, ...attributes });
}

export async function runLoopPhase<T>(
  runtime: AgentLoopRuntime,
  phase: AgentLoopPhaseName,
  attributes: Record<string, unknown>,
  operation: () => T | Promise<T>,
  errorOf: (outcome: T) => unknown = () => undefined,
): Promise<T> {
  const span = await startPhaseSpan(runtime, phase, attributes);
  try {
    const outcome = await operation();
    await span?.end(errorOf(outcome));
    return outcome;
  } catch (error) {
    await span?.end(error);
    throw error;
  }
}

export async function* runLoopPhaseGenerator<T>(
  runtime: AgentLoopRuntime,
  phase: AgentLoopPhaseName,
  attributes: Record<string, unknown>,
  generator: AsyncGenerator<AgentEvent, T>,
  errorOf: (outcome: T) => unknown = () => undefined,
): AsyncGenerator<AgentEvent, T> {
  const span = await startPhaseSpan(runtime, phase, attributes);
  try {
    const outcome = yield* generator;
    await span?.end(errorOf(outcome));
    return outcome;
  } catch (error) {
    await span?.end(error);
    throw error;
  }
}

export async function recordPhaseEvent(
  runtime: AgentLoopRuntime,
  phase: AgentLoopPhaseName,
  iteration: number,
  event: AgentEvent,
): Promise<void> {
  await runtime.recorder?.recordEvent(event, { sessionId: runtime.sessionId, iteration, phase });
}

export async function emitPhaseEvent(
  runtime: AgentLoopRuntime,
  phase: AgentLoopPhaseName,
  iteration: number,
  event: AgentEvent,
): Promise<AgentEvent> {
  await recordPhaseEvent(runtime, phase, iteration, event);
  if (event.type === 'error' && runtime.toolIntents?.some(id =>
    !runtime.pendingToolResults?.some(result => result.toolCallId === id))) runtime.checkpointFailed = true;
  const alreadySaved = event.type === 'tool_result' && runtime.savedBatchResults?.delete(event.toolCallId);
  if (!alreadySaved && !runtime.checkpointFailed && event.type !== 'tool_use')
    await recordEventCheckpoint(runtime, phase, iteration, event);
  await emit(runtime.extensions, event, runtime.logger);
  return event;
}

export async function recordEventCheckpoint(
  runtime: AgentLoopRuntime,
  phase: AgentLoopPhaseName,
  iteration: number,
  event: AgentEvent,
): Promise<void> {
  if (runtime.isContextCurrent?.() === false) return;
  const kind = event.type === 'tool_use' ? 'tool_intent' :
    event.type === 'turn_start'
      ? 'turn_start'
      : event.type === 'turn_end'
        ? 'turn_end'
        : event.type === 'tool_result'
          ? 'tool_result'
          : event.type === 'done' || event.type === 'error'
            ? 'terminal'
            : undefined;
  if (!kind) return;

  const checkpoint = {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    sessionId: runtime.sessionId,
    runId: runtime.runId,
    iteration,
    kind,
    state: {
      phase,
      lastEvent: event,
      terminal: kind === 'terminal',
      ...runtime.checkpointState?.snapshot(),
    },
  } as const;
  await withCheckpointWrite(runtime.durableStore, runtime.sessionId, async () => {
    if (runtime.isContextCurrent?.() === false) return;
    try {
      await runtime.durableStore?.saveCheckpoint(checkpoint);
    } catch (error) {
      runtime.checkpointFailed = true;
      throw error;
    }
    if (runtime.durableStore && runtime.isContextCurrent?.() !== false) runtime.onCheckpointCommitted?.();
    await runtime.recorder?.recordCheckpoint?.(snapshotAgentData(checkpoint));
  });
}

/** Persistence is the commit point; observers never see an uncommitted projection. */
export async function commitCompaction(
  runtime: AgentLoopRuntime,
  iteration: number,
  compaction: AgentCompaction,
  event: AgentEvent,
): Promise<void> {
  return withCheckpointWrite(runtime.durableStore, runtime.sessionId, async () => {
    const assertCurrent = () => {
      if (runtime.abortController.signal.aborted) throw runtime.abortController.signal.reason;
      if (runtime.isContextCurrent?.() === false) throw userAbortError('History replaced');
    };
    assertCurrent();
    const previous = await runtime.durableStore?.loadCheckpoint(runtime.sessionId);
    assertCurrent();
    const checkpoint: AgentRunCheckpoint = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      sessionId: runtime.sessionId,
      runId: runtime.runId,
      iteration,
      kind: 'compaction',
      state: {
        phase: 'model',
        lastEvent: snapshotAgentData(event),
        terminal: false,
        ...runtime.checkpointState?.snapshot(),
        compaction: snapshotAgentData(compaction),
      },
    };
    await runtime.durableStore?.saveCheckpoint(checkpoint);
    try {
      assertCurrent();
    } catch (error) {
      if (previous) await runtime.durableStore?.saveCheckpoint(previous);
      else await runtime.durableStore?.deleteCheckpoint?.(runtime.sessionId);
      throw error;
    }
    runtime.compaction = snapshotAgentData(compaction);
    if (runtime.durableStore) runtime.onCheckpointCommitted?.();
    runtime.onCompaction?.(compaction);
    await runtime.recorder?.recordCheckpoint?.(snapshotAgentData(checkpoint));
  });
}
