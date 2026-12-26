import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorReference,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableQueryEnvelope,
  type PortableResourceReference,
  type PortableProjectSession,
} from '@cortx-ai/sdk/envelopes';
import type {
  PortableAgentActionCatalog,
  PortableChildDelegation,
  PortableChildSessionBudget,
  PortableChildSessionCreationResult,
  PortableSessionContextSnapshot,
} from '@cortx-ai/sdk/agents';
import type { PortableTransport } from '../transport/index.js';
import { immutable } from '../shared/immutable.js';
import { stableJson } from '../shared/stable-json.js';
import { ClientCommandReceipts } from '../profile/runtime.js';
import { newerRevision, reconcileResources } from '../shared/reconcile-resources.js';

export type AgentsControllerPhase = 'idle' | 'loading' | 'ready' | 'failed' | 'closed';

export interface AgentsControllerSnapshot {
  revision: number;
  phase: AgentsControllerPhase;
  error: PortableErrorEnvelope | null;
  parentSessionId: string | null;
  children: readonly PortableProjectSession[];
  selectedChildSessionId: string | null;
  context: PortableSessionContextSnapshot | null;
  catalog: PortableAgentActionCatalog | null;
}

export interface AgentsControllerOptions {
  transport: PortableTransport;
  actor: PortableActorReference;
  createCommandId?: () => string;
  createQueryId?: () => string;
}

export interface CreateChildSessionCommand {
  projectId: string;
  parentSessionId: string;
  expectedParentRevision: number;
  title: string;
  prompt: string;
  delegation: Omit<PortableChildDelegation, 'workspaceRoot'>;
  budget?: Partial<Omit<PortableChildSessionBudget, 'consumedTokens' | 'elapsedMs'>>;
}

export class AgentsControllerError extends Error {
  readonly error: PortableErrorEnvelope;

  constructor(error: PortableErrorEnvelope) {
    super(error.message);
    this.name = 'AgentsControllerError';
    this.error = immutable(error);
  }
}

export class AgentsController {
  readonly #transport: PortableTransport;
  readonly #actor: PortableActorReference;
  readonly #commands: ClientCommandReceipts;
  readonly #createQueryId: () => string;
  readonly #listeners = new Set<() => void>();
  #snapshot: AgentsControllerSnapshot;
  #childrenGeneration = 0;
  #parentKey: string | undefined;
  #parentGeneration = 0;
  #contextGeneration = 0;
  #closed = false;

  constructor(options: AgentsControllerOptions) {
    this.#transport = options.transport;
    this.#actor = immutable(options.actor);
    this.#commands = new ClientCommandReceipts(options.createCommandId);
    this.#createQueryId = options.createQueryId ?? (() => crypto.randomUUID());
    this.#snapshot = snapshot({
      revision: 0,
      phase: 'idle',
      error: null,
      parentSessionId: null,
      children: [],
      selectedChildSessionId: null,
      context: null,
      catalog: null,
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): AgentsControllerSnapshot => this.#snapshot;

  async loadChildren(input: { projectId: string; parentSessionId: string }): Promise<readonly PortableProjectSession[]> {
    this.#selectParent(input);
    const generation = ++this.#childrenGeneration;
    const baseline = this.#snapshot.children;
    this.#patch({
      phase: 'loading',
      error: null,
      parentSessionId: input.parentSessionId,
    });
    try {
      const children = await this.#query<PortableProjectSession[]>(
        'uc.child-session.list',
        [resource('project', input.projectId), resource('session', input.parentSessionId)],
        { parentSessionId: input.parentSessionId },
      );
      if (generation !== this.#childrenGeneration || this.#snapshot.parentSessionId !== input.parentSessionId) {
        return immutable(children);
      }
      this.#patch({ phase: 'ready', children: reconcileResources(children, this.#snapshot.children, baseline, child => child.sessionId, newerRevision), error: null });
      return immutable(children);
    } catch (error) {
      if (generation === this.#childrenGeneration && this.#snapshot.parentSessionId === input.parentSessionId) this.#fail(error);
      throw error;
    }
  }

  async loadContext(input: { sessionId: string }): Promise<PortableSessionContextSnapshot> {
    this.#assertOpen();
    const parentGeneration = this.#parentGeneration;
    const request = ++this.#contextGeneration;
    this.#patch({ selectedChildSessionId: input.sessionId, context: null });
    const context = await this.#query<PortableSessionContextSnapshot>(
      'uc.child-session.context',
      [resource('session', input.sessionId)],
      { sessionId: input.sessionId },
    );
    if (!this.#closed && parentGeneration === this.#parentGeneration && request === this.#contextGeneration)
      this.#patch({ phase: 'ready', context, selectedChildSessionId: input.sessionId, error: null });
    return immutable(context);
  }

  async loadActionCatalog(): Promise<PortableAgentActionCatalog> {
    const catalog = await this.#query<PortableAgentActionCatalog>('uc.agent.action-catalog', [], {});
    this.#patch({ catalog, error: null });
    return immutable(catalog);
  }

  async createChildSession(input: CreateChildSessionCommand): Promise<PortableChildSessionCreationResult> {
    if (this.#parentKey === undefined) this.#selectParent(input);
    const current = this.#parentFence(input);
    const result = await this.#command<PortableChildSessionCreationResult>(
      'uc.child-session.create',
      [resource('project', input.projectId), resource('session', input.parentSessionId, input.expectedParentRevision)],
      { kind: 'resource-revision', value: String(input.expectedParentRevision) },
      compact({ title: input.title, prompt: input.prompt, delegation: input.delegation, budget: input.budget }),
    );
    if (current()) {
      this.#contextGeneration++;
      this.#upsert(result.productSession);
      this.#patch({ parentSessionId: input.parentSessionId, selectedChildSessionId: result.productSession.sessionId, context: result.context });
    }
    return immutable(result);
  }

  async messageChild(input: { projectId: string; parentSessionId: string; childSessionId: string; expectedRevision: number; message: string }): Promise<PortableProjectSession> {
    const current = this.#parentFence(input);
    const session = await this.#command<PortableProjectSession>(
      'uc.child-session.message',
      [resource('project', input.projectId), resource('session', input.childSessionId, input.expectedRevision)],
      { kind: 'resource-revision', value: String(input.expectedRevision) },
      { parentSessionId: input.parentSessionId, childSessionId: input.childSessionId, message: input.message },
    );
    if (current()) this.#upsert(session);
    return immutable(session);
  }

  async interruptChild(input: { projectId: string; parentSessionId: string; childSessionId: string; expectedRevision: number; reason?: string }): Promise<PortableProjectSession> {
    const current = this.#parentFence(input);
    const session = await this.#command<PortableProjectSession>(
      'uc.child-session.interrupt',
      [resource('project', input.projectId), resource('session', input.childSessionId, input.expectedRevision)],
      { kind: 'resource-revision', value: String(input.expectedRevision) },
      compact({ parentSessionId: input.parentSessionId, childSessionId: input.childSessionId, reason: input.reason }),
    );
    if (current()) this.#upsert(session);
    return immutable(session);
  }

  selectChild(sessionId: string | null): void {
    if (sessionId && !this.#snapshot.children.some((child) => child.sessionId === sessionId)) {
      throw new Error(`Child Session is not loaded: ${sessionId}`);
    }
    this.#contextGeneration++;
    this.#patch({ selectedChildSessionId: sessionId, context: sessionId === this.#snapshot.context?.productSession.sessionId ? this.#snapshot.context : null });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#childrenGeneration += 1;
    this.#commands.clear();
    this.#patch({ phase: 'closed' });
    this.#listeners.clear();
  }

  async #query<T>(useCaseId: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> {
    this.#assertOpen();
    const envelope: PortableQueryEnvelope = {
      kind: 'query', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, queryId: this.#createQueryId(),
      useCaseId, actor: this.#actor, scopes, input,
    };
    const result = await this.#transport.query<T>(envelope);
    if (!result.ok) throw new AgentsControllerError(result.error);
    return immutable(result.value);
  }

  async #command<T>(
    useCaseId: string,
    scopes: PortableResourceReference[],
    expected: PortableCommandEnvelope['expected'],
    input: Record<string, PortableJsonValue>,
  ): Promise<T> {
    this.#assertOpen();
    const key = stableJson({ useCaseId, scopes, expected, input });
    const commandId = this.#commands.commandId(key, stableJson(expected));
    const envelope: PortableCommandEnvelope = {
      kind: 'command', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, commandId,
      useCaseId, actor: this.#actor, scopes, expected, input,
    };
    const result = await this.#transport.command<T>(envelope);
    if (!result.ok) throw new AgentsControllerError(result.error);
    this.#commands.settle(key, commandId);
    return immutable(result.value);
  }

  #selectParent(input: { projectId: string; parentSessionId: string }): void {
    this.#assertOpen();
    const key = JSON.stringify([input.projectId, input.parentSessionId]);
    if (key === this.#parentKey) return;
    this.#parentKey = key;
    this.#parentGeneration++;
    this.#contextGeneration++;
    this.#patch({ parentSessionId: input.parentSessionId, children: [], selectedChildSessionId: null, context: null, error: null });
  }

  #parentFence(input: { projectId: string; parentSessionId: string }) {
    const generation = this.#parentGeneration;
    const key = JSON.stringify([input.projectId, input.parentSessionId]);
    return () => !this.#closed && generation === this.#parentGeneration && key === this.#parentKey;
  }

  #upsert(session: PortableProjectSession): void {
    const previous = this.#snapshot.children.find((child) => child.sessionId === session.sessionId);
    if (previous && previous.revision > session.revision) return;
    this.#patch({ phase: 'ready', error: null, children: [...this.#snapshot.children.filter((candidate) => candidate.sessionId !== session.sessionId), session] });
  }

  #fail(error: unknown): void {
    const envelope = error instanceof AgentsControllerError
      ? error.error
      : { kind: 'error' as const, protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: 'client_error', message: error instanceof Error ? error.message : String(error), retryable: false };
    this.#patch({ phase: 'failed', error: envelope });
  }

  #patch(patch: Partial<AgentsControllerSnapshot>): void {
    if (this.#closed && patch.phase !== 'closed') return;
    this.#snapshot = snapshot({ ...this.#snapshot, ...patch, revision: this.#snapshot.revision + 1 });
    for (const listener of this.#listeners) listener();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('AgentsController is closed');
  }
}

function resource(type: string, id: string, revision?: number): PortableResourceReference {
  return { type, id, ...(revision === undefined ? {} : { revision: String(revision) }) };
}

function compact(value: Record<string, unknown>): Record<string, PortableJsonValue> {
  return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined)) as Record<string, PortableJsonValue>;
}

function snapshot(value: AgentsControllerSnapshot): AgentsControllerSnapshot {
  return immutable(value);
}
