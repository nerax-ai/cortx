import type { AggregateCommitRecord } from '../commit-log/index.js';
import { RuntimeError } from '../errors.js';
import type { RuntimeRunPhase, RuntimeSessionHealth, SessionProjection } from '../session.js';

export interface SessionSummaryProjection {
  id: string;
  /** Used by trusted adapters for authorization and intentionally omitted from public feed DTOs. */
  creatorPrincipalId?: string;
  /** Trusted-adapter ACL input; public transports must omit it. */
  workingDirectory: string;
  createdAt: number;
  lastActivityAt: number;
  model: string;
  toolProfile: string;
  pluginGeneration: string;
  runtimeIncarnation: string;
  projectionAsOfSequence: number;
  runPhase: RuntimeRunPhase;
  sessionHealth: RuntimeSessionHealth;
  resumable: boolean;
  acceptsPrompt: boolean;
  isRunning: boolean;
}

export interface SessionSummaryBaseline {
  sessions: SessionSummaryProjection[];
  cursor: string;
}

export type SessionSummaryChange =
  | { cursor: string; type: 'added' | 'updated'; sessionId: string; summary: SessionSummaryProjection }
  | { cursor: string; type: 'removed'; sessionId: string; summary: SessionSummaryProjection };

export type PendingSessionSummaryChange =
  | { type: 'added' | 'updated'; sessionId: string; summary: SessionSummaryProjection }
  | { type: 'removed'; sessionId: string; summary: SessionSummaryProjection };

export interface RuntimeSessionRegistryOptions<TSession extends { id: string }> {
  project(session: TSession): SessionProjection;
  /** The shared AggregateCommitLog-backed feed owns retention and cursor/reset semantics. */
  feed: RuntimeSessionSummaryFeed;
}

type ChangeSubscriber = (change: SessionSummaryChange) => void;

export interface RuntimeSessionSummaryFeed {
  currentCursor(): string;
  publish(change: PendingSessionSummaryChange): SessionSummaryChange;
  changesAfter(cursor: string): SessionSummaryChange[];
  subscribe(cursor: string, callback: ChangeSubscriber): () => void;
}

export class RuntimeSessionRegistry<TSession extends { id: string }> {
  readonly #sessions = new Map<string, TSession>();
  readonly #project: (session: TSession) => SessionProjection;
  readonly #feed: RuntimeSessionSummaryFeed;

  constructor(options: RuntimeSessionRegistryOptions<TSession>) {
    this.#project = options.project;
    this.#feed = options.feed;
  }

  get size(): number {
    return this.#sessions.size;
  }

  has(sessionId: string): boolean {
    return this.#sessions.has(sessionId);
  }

  get(sessionId: string): TSession | undefined {
    return this.#sessions.get(sessionId);
  }

  require(sessionId: string): TSession {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new RuntimeError('session_not_found', 'Session not found', { sessionId });
    return session;
  }

  values(): IterableIterator<TSession> {
    return this.#sessions.values();
  }

  add(session: TSession, options: { publish?: boolean } = {}): void {
    if (this.#sessions.has(session.id)) {
      throw new RuntimeError('invalid_request', `Session already exists: ${session.id}`);
    }
    this.#sessions.set(session.id, session);
    if (options.publish ?? true) {
      try {
        this.#publish({ type: 'added', sessionId: session.id, summary: this.#summary(session) });
      } catch (error) {
        this.#sessions.delete(session.id);
        throw error;
      }
    }
  }

  announceAdded(session: TSession): void {
    if (this.#sessions.get(session.id) !== session) return;
    this.#publish({ type: 'added', sessionId: session.id, summary: this.#summary(session) });
  }

  changed(session: TSession): void {
    if (this.#sessions.get(session.id) !== session) return;
    this.#publish({ type: 'updated', sessionId: session.id, summary: this.#summary(session) });
  }

  remove(sessionId: string, options: { publish?: boolean } = {}): TSession | undefined {
    const session = this.#sessions.get(sessionId);
    if (!session) return undefined;
    this.#sessions.delete(sessionId);
    if (options.publish ?? true) {
      try {
        this.#publish({ type: 'removed', sessionId, summary: this.#summary(session) });
      } catch (error) {
        this.#sessions.set(sessionId, session);
        throw error;
      }
    }
    return session;
  }

  baseline(): SessionSummaryBaseline {
    return {
      sessions: [...this.#sessions.values()].map((session) => this.#summary(session)),
      cursor: this.#feed.currentCursor(),
    };
  }

  changesAfter(cursor: string): SessionSummaryChange[] {
    return this.#feed.changesAfter(cursor).map(cloneChange);
  }

  subscribe(cursor: string, callback: ChangeSubscriber): () => void {
    return this.#feed.subscribe(cursor, change => safeNotify(callback, change));
  }

  #summary(session: TSession): SessionSummaryProjection {
    return summarizeSessionProjection(this.#project(session));
  }

  #publish(change: PendingSessionSummaryChange): void {
    this.#feed.publish(change);
  }
}

export function summarizeSessionProjection(projection: SessionProjection): SessionSummaryProjection {
  return {
    id: projection.id,
    creatorPrincipalId: projection.creatorPrincipalId,
    workingDirectory: projection.workingDirectory,
    createdAt: projection.createdAt,
    lastActivityAt: projection.lastActivityAt,
    model: projection.model,
    toolProfile: projection.toolProfile,
    pluginGeneration: projection.pluginGeneration,
    runtimeIncarnation: projection.runtimeIncarnation,
    projectionAsOfSequence: projection.projectionAsOfSequence,
    runPhase: projection.runPhase,
    sessionHealth: projection.sessionHealth,
    resumable: projection.resumable,
    acceptsPrompt: projection.acceptsPrompt,
    isRunning: projection.isRunning,
  };
}

function cloneChange(change: SessionSummaryChange): SessionSummaryChange {
  return { ...change, summary: { ...change.summary } };
}

function safeNotify(callback: ChangeSubscriber, change: SessionSummaryChange): void {
  try {
    callback(cloneChange(change));
  } catch {
    // One feed consumer must not break registry mutation or other consumers.
  }
}

export function sessionSummaryChangeFromCommit(record: AggregateCommitRecord): SessionSummaryChange | undefined {
  if (record.aggregateType !== 'session' || !record.factType.startsWith('session.')) return undefined;
  if (!record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) return undefined;
  const payload = record.payload as Partial<PendingSessionSummaryChange>;
  if (
    (payload.type !== 'added' && payload.type !== 'updated' && payload.type !== 'removed') ||
    typeof payload.sessionId !== 'string' ||
    !isSessionSummaryProjection(payload.summary)
  ) return undefined;
  return {
    type: payload.type,
    sessionId: payload.sessionId,
    summary: { ...payload.summary },
    cursor: record.globalCommitCursor,
  } as SessionSummaryChange;
}

function isSessionSummaryProjection(value: unknown): value is SessionSummaryProjection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const summary = value as Partial<SessionSummaryProjection>;
  return typeof summary.id === 'string' &&
    typeof summary.workingDirectory === 'string' &&
    typeof summary.createdAt === 'number' &&
    typeof summary.lastActivityAt === 'number' &&
    typeof summary.model === 'string' &&
    typeof summary.toolProfile === 'string' &&
    typeof summary.pluginGeneration === 'string' &&
    typeof summary.runtimeIncarnation === 'string' &&
    typeof summary.projectionAsOfSequence === 'number' &&
    typeof summary.runPhase === 'string' &&
    typeof summary.sessionHealth === 'string' &&
    typeof summary.resumable === 'boolean' &&
    typeof summary.acceptsPrompt === 'boolean' &&
    typeof summary.isRunning === 'boolean';
}
