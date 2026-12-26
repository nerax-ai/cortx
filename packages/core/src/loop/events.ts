import { snapshotAgentData } from '@cortx-ai/sdk';
import type { AgentEvent, AgentRuntimeExtensions, Logger } from '@cortx-ai/sdk';
import { emitPhaseEvent, type AgentLoopPhaseName, type AgentLoopRuntime } from './pipeline.js';

export class AgentEventQueue {
  private readonly events: AgentEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<AgentEvent>) => void> = [];
  private closed = false;

  push(event: AgentEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ done: false, value: event });
      return;
    }
    this.events.push(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length) {
      this.waiters.shift()!({ done: true, value: undefined });
    }
  }

  next(): Promise<IteratorResult<AgentEvent>> {
    const event = this.events.shift();
    if (event) return Promise.resolve({ done: false, value: event });
    if (this.closed) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

const pendingObservers = new WeakMap<object, number>();

export function immutableSnapshot<T>(value: T): T {
  const snapshot = snapshotAgentData(value);
  const seen = new WeakSet<object>();
  function freeze(value: unknown): void {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const child of Object.values(value)) freeze(child);
    if (!ArrayBuffer.isView(value)) Object.freeze(value);
  }
  freeze(snapshot);
  return snapshot;
}

export async function emit(extensions: AgentRuntimeExtensions, event: AgentEvent, logger: Logger, signal?: AbortSignal): Promise<void> {
  const observerLogger = logger.scope('agent.eventObserver');
  for (const observer of extensions.eventObservers) {
    if (signal?.aborted || observer.signal?.aborted) continue;
    const pending = pendingObservers.get(observer) ?? 0;
    if (pending >= 32) {
      observerLogger.warn(`agent.eventObserver overflow; observation dropped for ${event.type}`);
      continue;
    }
    try {
      const result = observer.onAgentEvent(immutableSnapshot(event));
      if (result && typeof result.then === 'function') {
        pendingObservers.set(observer, pending + 1);
        void Promise.resolve(result).catch(error => observerLogger.warn(`agent.eventObserver failed for ${event.type}`, error))
          .finally(() => pendingObservers.set(observer, (pendingObservers.get(observer) ?? 1) - 1));
      }
    } catch (error) {
      observerLogger.warn(`agent.eventObserver failed for ${event.type}`, error);
    }
  }
}

export async function* drainQueuedEvents<T>(
  operation: Promise<T>,
  queue: AgentEventQueue,
  extensions: AgentRuntimeExtensions,
  logger: Logger,
  runtime?: AgentLoopRuntime,
  phase?: AgentLoopPhaseName,
  iteration = 0,
): AsyncGenerator<AgentEvent, T> {
  let settled: { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown } | undefined;
  operation.then(
    (value) => {
      settled = { status: 'fulfilled', value };
      queue.close();
    },
    (reason) => {
      settled = { status: 'rejected', reason };
      queue.close();
    },
  );

  while (true) {
    const next = await queue.next();
    if (next.done) break;
    yield runtime && phase
      ? await emitPhaseEvent(runtime, phase, iteration, next.value)
      : await emitQueuedEvent(extensions, logger, next.value);
  }

  if (!settled) {
    settled = await operation.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason) => ({ status: 'rejected' as const, reason }),
    );
  }
  if (settled.status === 'rejected') throw settled.reason;
  return settled.value;
}

async function emitQueuedEvent(
  extensions: AgentRuntimeExtensions,
  logger: Logger,
  event: AgentEvent,
): Promise<AgentEvent> {
  await emit(extensions, event, logger);
  return event;
}
