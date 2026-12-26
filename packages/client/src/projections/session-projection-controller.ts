import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorReference,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableProjectSession,
  type PortableQueryEnvelope,
} from '@cortx-ai/sdk/envelopes';
import type { PortableStreamSubscription, PortableTransport, PortableTransportResult } from '../transport/index.js';
import { immutable } from '../shared/immutable.js';
import { parseProjectionCommit, portableProjectSession } from './projection-values.js';

export interface ClientSessionSummary {
  id: string;
  createdAt: number;
  lastActivityAt: number;
  model: string;
  toolProfile: string;
  pluginGeneration: string;
  runtimeIncarnation: string;
  projectionAsOfSequence: number;
  runPhase: 'idle' | 'running' | 'waiting_user' | 'waiting_approval' | 'aborting' | 'interrupted';
  sessionHealth: 'healthy' | 'run_failed' | 'durability_failed';
  resumable: boolean;
  acceptsPrompt: boolean;
  isRunning: boolean;
}

export interface SessionProjectionBaseline {
  cursor: string;
  session: PortableProjectSession;
  runtimeSession?: ClientSessionSummary;
}

export type SessionProjectionPhase = 'idle' | 'loading' | 'live' | 'repairing' | 'failed' | 'closed';

export interface SessionProjectionSnapshot {
  revision: number;
  phase: SessionProjectionPhase;
  cursor: string | null;
  session: PortableProjectSession | null;
  runtimeSession: ClientSessionSummary | null;
  error: PortableErrorEnvelope | null;
}

export interface SessionProjectionControllerOptions {
  transport: PortableTransport;
  actor: PortableActorReference;
  sessionId: string;
  createQueryId?: () => string;
}

/** React-free read model for one Project Session and its Runtime state. */
export class SessionProjectionController {
  readonly #transport: PortableTransport;
  readonly #actor: PortableActorReference;
  readonly #sessionId: string;
  readonly #createQueryId: () => string;
  readonly #listeners = new Set<() => void>();
  #snapshot: SessionProjectionSnapshot;
  #subscription?: PortableStreamSubscription;
  #generation = 0;
  #closed = false;

  constructor(options: SessionProjectionControllerOptions) {
    this.#transport = options.transport;
    this.#actor = immutable(options.actor);
    this.#sessionId = requiredText(options.sessionId, 'sessionId');
    this.#createQueryId = options.createQueryId ?? (() => crypto.randomUUID());
    this.#snapshot = freezeSnapshot({
      revision: 0,
      phase: 'idle',
      cursor: null,
      session: null,
      runtimeSession: null,
      error: null,
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): SessionProjectionSnapshot => this.#snapshot;

  async start(): Promise<void> {
    this.#assertOpen();
    const generation = ++this.#generation;
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#patch({ phase: 'loading', error: null });
    try {
      const baseline = await this.#loadBaseline();
      if (!this.#isCurrent(generation)) return;
      this.#acceptBaseline(baseline, 'live');
      this.#openFeed(generation, baseline.cursor);
    } catch (error) {
      if (!this.#isCurrent(generation)) return;
      const typed = typedError(error);
      this.#patch({ phase: 'failed', error: typed });
      throw new SessionProjectionControllerError(typed);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#generation += 1;
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#patch({ phase: 'closed' });
    this.#listeners.clear();
  }

  #openFeed(generation: number, cursor: string): void {
    const subscription = this.#transport.subscribe({
      subscriptionId: `session:${this.#sessionId}:${crypto.randomUUID()}`,
      useCaseId: 'uc.session.feed',
      scopes: [{ type: 'session', id: this.#sessionId, revision: String(this.#snapshot.session?.revision ?? '') }],
      cursor,
    }, {
      onEvent: (event) => this.#receive(generation, event),
      onError: (error) => {
        if (this.#isCurrent(generation)) this.#patch({ phase: 'failed', error });
      },
      onReset: () => {
        if (this.#isCurrent(generation)) void this.#repair(++this.#generation);
      },
    });
    if (!this.#isCurrent(generation)) subscription.close();
    else this.#subscription = subscription;
  }

  #receive(generation: number, event: PortableJsonValue): void {
    if (!this.#isCurrent(generation)) return;
    const frame = parseProjectionCommit(event);
    if (!frame) return;
    if (frame.commit.aggregateId !== this.#sessionId) return;
    if (frame.commit.aggregateType === 'project-session') {
      if (frame.commit.factType === 'uc.session.remove') {
        this.#patch({ session: null, cursor: frame.cursor, error: null });
        return;
      }
      const session = portableProjectSession(frame.commit.payload);
      if (!session || (this.#snapshot.session && session.revision <= this.#snapshot.session.revision)) return;
      this.#patch({ session, cursor: frame.cursor, phase: 'live', error: null });
      return;
    }
    if (frame.commit.aggregateType !== 'session') return;
    const change = sessionSummaryChange(frame.commit.payload);
    if (!change || change.sessionId !== this.#sessionId) return;
    const previous = this.#snapshot.runtimeSession;
    if (change.summary && (change.summary.id !== this.#sessionId ||
      (previous && previous.runtimeIncarnation === change.summary.runtimeIncarnation &&
       change.summary.projectionAsOfSequence < previous.projectionAsOfSequence))) return;
    this.#patch({
      runtimeSession: change.type === 'removed' ? null : change.summary ?? this.#snapshot.runtimeSession,
      cursor: frame.cursor,
      phase: 'live',
      error: null,
    });
  }

  async #repair(generation: number): Promise<void> {
    this.#subscription?.close();
    this.#subscription = undefined;
    this.#patch({ phase: 'repairing', error: null });
    try {
      const baseline = await this.#loadBaseline();
      if (!this.#isCurrent(generation)) return;
      this.#acceptBaseline(baseline, 'live');
      this.#openFeed(generation, baseline.cursor);
    } catch (error) {
      if (this.#isCurrent(generation)) this.#patch({ phase: 'failed', error: typedError(error) });
    }
  }

  async #loadBaseline(): Promise<SessionProjectionBaseline> {
    const envelope: PortableQueryEnvelope = {
      kind: 'query',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      queryId: this.#createQueryId(),
      useCaseId: 'uc.session.projection',
      actor: this.#actor,
      scopes: [{ type: 'session', id: this.#sessionId }],
      input: { sessionId: this.#sessionId },
    };
    let result: PortableTransportResult<SessionProjectionBaseline>;
    try {
      result = await this.#transport.query<SessionProjectionBaseline>(envelope);
    } catch (error) {
      throw new SessionProjectionControllerError(typedError(error));
    }
    if (!result.ok) throw new SessionProjectionControllerError(result.error);
    return normalizeBaseline(result.value, this.#sessionId);
  }

  #acceptBaseline(baseline: SessionProjectionBaseline, phase: SessionProjectionPhase): void {
    const previous = this.#snapshot.runtimeSession;
    const next = baseline.runtimeSession;
    if ((this.#snapshot.session && baseline.session.revision < this.#snapshot.session.revision) ||
      (next && (next.id !== this.#sessionId || (previous && previous.runtimeIncarnation === next.runtimeIncarnation &&
       next.projectionAsOfSequence < previous.projectionAsOfSequence)))) {
      throw new Error('Session projection baseline is stale or belongs to a different session');
    }
    this.#patch({
      phase,
      cursor: baseline.cursor,
      session: baseline.session,
      runtimeSession: baseline.runtimeSession ?? null,
      error: null,
    });
  }

  #patch(patch: Partial<SessionProjectionSnapshot>): void {
    this.#snapshot = freezeSnapshot({ ...this.#snapshot, ...patch, revision: this.#snapshot.revision + 1 });
    for (const listener of this.#listeners) listener();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('SessionProjectionController is closed');
  }

  #isCurrent(generation: number): boolean {
    return !this.#closed && generation === this.#generation;
  }
}

export class SessionProjectionControllerError extends Error {
  readonly error: PortableErrorEnvelope;

  constructor(error: PortableErrorEnvelope) {
    super(error.message);
    this.name = 'SessionProjectionControllerError';
    this.error = immutable(error);
  }
}

function normalizeBaseline(value: SessionProjectionBaseline, sessionId: string): SessionProjectionBaseline {
  if (!value || typeof value !== 'object' || typeof value.cursor !== 'string') {
    throw new Error('Session projection baseline is invalid');
  }
  const session = portableProjectSession(value.session);
  if (!session || session.sessionId !== sessionId) {
    throw new Error('Session projection baseline does not match the requested Session');
  }
  return {
    cursor: requiredText(value.cursor, 'projection cursor'),
    session,
    ...(value.runtimeSession ? { runtimeSession: sessionSummary(value.runtimeSession) } : {}),
  };
}

function sessionSummaryChange(value: unknown): {
  type: 'added' | 'updated' | 'removed';
  sessionId: string;
  summary?: ClientSessionSummary;
} | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const change = value as { type?: unknown; sessionId?: unknown; summary?: unknown };
  if ((change.type !== 'added' && change.type !== 'updated' && change.type !== 'removed') || typeof change.sessionId !== 'string') {
    return undefined;
  }
  if (change.type === 'removed') return { type: change.type, sessionId: change.sessionId };
  return { type: change.type, sessionId: change.sessionId, summary: sessionSummary(change.summary) };
}

function sessionSummary(value: unknown): ClientSessionSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Session summary is invalid');
  const summary = value as ClientSessionSummary;
  if (typeof summary.id !== 'string' || !Number.isSafeInteger(summary.projectionAsOfSequence) || typeof summary.runtimeIncarnation !== 'string') {
    throw new Error('Session summary is invalid');
  }
  return structuredClone(summary);
}

function freezeSnapshot(value: SessionProjectionSnapshot): SessionProjectionSnapshot {
  return immutable(value);
}

function typedError(error: unknown): PortableErrorEnvelope {
  if (error instanceof SessionProjectionControllerError) return error.error;
  return {
    kind: 'error',
    protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
    code: 'client_projection_error',
    message: error instanceof Error ? error.message : String(error),
    retryable: true,
  };
}

function requiredText(value: string, field: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${field} must be non-empty`);
  return normalized;
}
