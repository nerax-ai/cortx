import type { AgentDoneUsage } from '@cortx-ai/sdk';
import type { AgentEvent } from '@cortx-ai/sdk';
import type {
  AgentState,
  ContextUsageState,
  AgentSelector,
  SelectorSubscription,
  TokenUsage,
  TurnEntry,
  PendingQuestion,
} from './types.js';
import { reduceAgentEvent } from './reducer.js';

interface SelectorEntry {
  listeners: Set<() => void>;
  lastValue: unknown;
}

export interface AgentStoreEventInput {
  event: AgentEvent;
  timestamp?: number;
  requestOrigin?: PendingQuestion['origin'];
}

function tokenUsageFromAgentUsage(usage: AgentDoneUsage): TokenUsage {
  const result: TokenUsage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
  if (usage.noCacheInputTokens !== undefined) result.noCacheInputTokens = usage.noCacheInputTokens;
  if (usage.cacheReadTokens !== undefined) result.cacheReadTokens = usage.cacheReadTokens;
  if (usage.cacheCreationTokens !== undefined) result.cacheCreationTokens = usage.cacheCreationTokens;
  if (usage.reasoningTokens !== undefined) result.reasoningTokens = usage.reasoningTokens;
  return result;
}

/**
 * UI-agnostic reactive state store for agent events.
 *
 * Ingests AgentEvents via dispatch() and exposes selector-based subscriptions.
 * This is a plain TypeScript class with no framework dependency — consumers use
 * `useSyncExternalStore` or equivalent to subscribe.
 */
export class AgentStore {
  protected state: AgentState;
  protected turnStartTime = 0;
  protected totalStartTime = 0;
  private selectorSubs: Map<AgentSelector<unknown>, SelectorEntry> = new Map();
  private changeListeners = new Set<() => void>();
  private runtimeRunning?: boolean;

  constructor() {
    this.state = this.createInitialState();
  }

  protected createInitialState(): AgentState {
    return {
      sessionId: `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      messages: { turns: [], currentText: '', currentThinking: '' },
      iteration: 0,
      toolCalls: new Map(),
      tokenUsage: { inputTokens: 0, outputTokens: 0 },
      contextUsage: undefined,
      totalElapsed: 0,
      elapsed: 0,
      status: 'idle',
      error: undefined,
      agentSessions: new Map(),
      activity: [],
      pendingQuestion: null,
      pendingRequests: [],
    };
  }

  /** Read-only snapshot of the current state. */
  getState(): Readonly<AgentState> {
    return this.state;
  }

  /**
   * Create a selector-based subscription.
   *
   * Returns { get(), subscribe(listener) } where listener is called only
   * when the selector result changes (shallow equality).
   */
  select<T>(selector: AgentSelector<T>): SelectorSubscription<T> {
    const existing = this.selectorSubs.get(selector as AgentSelector<unknown>);
    if (existing) {
      return {
        get: () => selector(this.state),
        subscribe: (listener: () => void) => {
          existing.listeners.add(listener);
          return () => {
            existing.listeners.delete(listener);
            if (existing.listeners.size === 0) {
              this.selectorSubs.delete(selector as AgentSelector<unknown>);
            }
          };
        },
      };
    }

    const entry: SelectorEntry = {
      listeners: new Set<() => void>(),
      lastValue: selector(this.state),
    };
    this.selectorSubs.set(selector as AgentSelector<unknown>, entry);

    return {
      get: () => selector(this.state),
      subscribe: (listener: () => void) => {
        entry.listeners.add(listener);
        return () => {
          entry.listeners.delete(listener);
          if (entry.listeners.size === 0) {
            this.selectorSubs.delete(selector as AgentSelector<unknown>);
          }
        };
      },
    };
  }

  /**
   * Ingest an AgentEvent and update the relevant state slice.
   * Synchronous and lightweight.
   */
  dispatch(event: AgentEvent, timestamp?: number, requestOrigin?: PendingQuestion['origin']): void {
    this.reduceEvent(event, timestamp, requestOrigin);
    this.notifySelectors();
  }

  /**
   * Ingest multiple AgentEvents and notify subscribers once.
   * Used by replay surfaces to avoid forcing a UI render per historical event.
   */
  dispatchMany(events: AgentStoreEventInput[]): void {
    if (events.length === 0) return;
    for (const item of events) {
      this.reduceEvent(item.event, item.timestamp, item.requestOrigin);
    }
    this.notifySelectors();
  }

  /**
   * Add a user message to the turns list (called before prompting).
   */
  addUserMessage(text: string): void {
    const prev = this.state.messages;
    this.state = {
      ...this.state,
      messages: {
        ...prev,
        turns: [...prev.turns, { role: 'user', content: text, timestamp: Date.now() } satisfies TurnEntry],
      },
    };
    this.notifySelectors();
  }

  /**
   * Set the session ID (used during session restore).
   */
  setSessionId(sessionId: string): void {
    if (sessionId !== this.state.sessionId) this.runtimeRunning = undefined;
    this.state = { ...this.state, sessionId };
    this.notifySelectors();
  }

  /**
   * Reconcile UI-derived state with runtime session metadata after event replay.
   * Event history can end mid-run when a process was restarted or a stream was
   * truncated; the runtime session is the source of truth for whether it is
   * still busy.
   */
  syncRuntimeStatus(input: { sessionId?: string; isRunning: boolean }): void {
    this.syncRuntimeSession(input);
  }

  syncRuntimeSession(input: {
    sessionId?: string;
    isRunning: boolean;
    tokenUsage?: AgentDoneUsage;
    contextUsage?: ContextUsageState;
    pendingRequests?: import('@cortx-ai/sdk').InteractionRequest[];
    pendingQuestion?: PendingQuestion | null;
  }): void {
    if (input.sessionId && input.sessionId !== this.state.sessionId) return;
    this.runtimeRunning = input.isRunning;
    const pendingChanged = input.pendingQuestion !== undefined || input.pendingRequests !== undefined;
    if (input.pendingQuestion !== undefined) {
      const pendingQuestion = structuredClone(input.pendingQuestion);
      this.state = { ...this.state, pendingQuestion,
        status: pendingQuestion || this.state.pendingRequests?.length ? 'awaiting_user' : input.isRunning ? 'running' : 'idle' };
    }
    if (input.pendingRequests !== undefined) {
      const pendingRequests = structuredClone(input.pendingRequests);
      this.state = { ...this.state, pendingRequests,
        status: pendingRequests.length ? 'awaiting_user' : this.state.status === 'awaiting_user' && !this.state.pendingQuestion ? (input.isRunning ? 'running' : 'idle') : this.state.status };
    }

    const contextUsage = input.contextUsage ?? input.tokenUsage?.context;
    const usagePatch =
      input.tokenUsage || contextUsage
        ? {
            ...(input.tokenUsage ? { tokenUsage: tokenUsageFromAgentUsage(input.tokenUsage) } : {}),
            ...(contextUsage ? { contextUsage } : {}),
          }
        : undefined;

    if (input.isRunning) {
      if (this.state.status === 'idle' || this.state.status === 'error') {
        this.state = { ...this.state, ...usagePatch, status: 'running', error: undefined };
        this.notifySelectors();
      } else if (usagePatch || pendingChanged) {
        if (usagePatch) this.state = { ...this.state, ...usagePatch };
        this.notifySelectors();
      }
      return;
    }

    if (this.state.status === 'running') {
      if (usagePatch) this.state = { ...this.state, ...usagePatch };
      this.dispatch({ type: 'done' });
      return;
    }

    if (this.state.status === 'awaiting_user') {
      this.state = { ...this.state, ...usagePatch, status: 'idle', pendingQuestion: null, pendingRequests: [] };
      this.turnStartTime = 0;
      this.notifySelectors();
      return;
    }

    if (usagePatch || pendingChanged) {
      if (usagePatch) this.state = { ...this.state, ...usagePatch };
      this.notifySelectors();
    }
  }

  /**
   * Reset the store to initial state.
   * Generates a new session ID unless one is provided.
   */
  reset(sessionId?: string): void {
    this.runtimeRunning = undefined;
    this.turnStartTime = 0;
    this.totalStartTime = 0;
    this.state = {
      sessionId: sessionId ?? `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      messages: { turns: [], currentText: '', currentThinking: '' },
      iteration: 0,
      toolCalls: new Map(),
      tokenUsage: { inputTokens: 0, outputTokens: 0 },
      contextUsage: undefined,
      totalElapsed: 0,
      elapsed: 0,
      status: 'idle',
      error: undefined,
      agentSessions: new Map(),
      activity: [],
      pendingQuestion: null,
    };
    this.notifySelectors();
  }

  /**
   * Dispose of the store — clear all subscriptions.
   */
  dispose(): void {
    this.selectorSubs.clear();
    this.changeListeners.clear();
  }

  /**
   * Subscribe to any state change. Fires on every dispatch that modifies state.
   * Returns an unsubscribe function.
   */
  onChange(callback: () => void): () => void {
    this.changeListeners.add(callback);
    return () => { this.changeListeners.delete(callback); };
  }

  /**
   * Notify all selector subscriptions whose value has changed.
   */
  protected notifySelectors(): void {
    for (const [selector, entry] of this.selectorSubs) {
      const newValue = selector(this.state);
      if (!shallowEqual(newValue, entry.lastValue)) {
        entry.lastValue = newValue;
        const listeners = [...entry.listeners];
        for (const listener of listeners) {
          listener();
        }
      }
    }
    const changeListeners = [...this.changeListeners];
    for (const cb of changeListeners) {
      cb();
    }
  }

  private reduceEvent(event: AgentEvent, timestamp?: number, requestOrigin?: PendingQuestion['origin']): void {
    const previous = this.state;
    const result = reduceAgentEvent(this.state, event, {
      turnStartTime: this.turnStartTime,
      totalStartTime: this.totalStartTime,
      now: timestamp === undefined ? undefined : () => timestamp,
    });
    this.state = result.state;
    if (requestOrigin && this.state.pendingQuestion
      && (event.type === 'user_request' && event.request.kind !== 'interaction'
        || event.type === 'user_question' && !this.state.pendingQuestion.origin)) {
      this.state = { ...this.state, pendingQuestion: { ...this.state.pendingQuestion, origin: requestOrigin } };
    }
    // done/error commit terminal content, not Runtime cleanup settlement.
    // Unhosted Core consumers retain the event-only behavior.
    if (this.runtimeRunning && (event.type === 'done' || event.type === 'error')) {
      this.state = { ...this.state, status: 'running' };
    }
    const pendingOrigin = previous.pendingQuestion?.origin;
    if ((event.type === 'done' || event.type === 'error') && requestOrigin && pendingOrigin
      && pendingOrigin.runtimeIncarnation === requestOrigin.runtimeIncarnation && pendingOrigin.runId > requestOrigin.runId) {
      // A delayed terminal still commits the old run's transcript/usage. It
      // cannot clear a newer request already supplied by the Runtime snapshot.
      this.state = { ...this.state, status: previous.status, pendingQuestion: previous.pendingQuestion,
        pendingRequests: previous.pendingRequests, error: previous.error };
    }
    this.turnStartTime = result.turnStartTime;
    this.totalStartTime = result.totalStartTime;
  }
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;

  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [key, val] of a) {
      if (!b.has(key) || b.get(key) !== val) return false;
    }
    return true;
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      (a as Record<string, unknown>)[key] !== (b as Record<string, unknown>)[key]
    ) {
      return false;
    }
  }
  return true;
}
