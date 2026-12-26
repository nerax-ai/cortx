import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActionExecutionReceipt,
  type PortableActorReference,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableQueryEnvelope,
  type PortableResourceReference,
} from '@cortx-ai/sdk/envelopes';
import type {
  PortableChangesSnapshot,
  PortableGitBranch,
  PortableGitCommit,
  PortableGitMutationResult,
  PortableGitStatusSummary,
  PortableReviewSummary,
} from '@cortx-ai/sdk/changes';
import type { PortableTransport } from '../transport/index.js';
import { immutable } from '../shared/immutable.js';

export interface ChangesControllerSnapshot {
  revision: number;
  scope: { projectId: string; sessionId: string } | null;
  phase: 'idle' | 'loading' | 'ready' | 'failed' | 'closed';
  error: PortableErrorEnvelope | null;
  errorSource: 'changes' | 'review' | null;
  status: PortableGitStatusSummary | null;
  branches: readonly PortableGitBranch[];
  commits: readonly PortableGitCommit[];
  changes: PortableChangesSnapshot | null;
  review: PortableReviewSummary | null;
  lastMutation: PortableGitMutationResult | null;
}

export interface ChangesControllerOptions {
  transport: PortableTransport;
  actor: PortableActorReference;
  runtimeIncarnation: string;
  readAgentChanges?: (sessionId: string, runId?: number) => Promise<import('./agent-changes.js').AgentChanges>;
  createCommandId?: () => string;
  createQueryId?: () => string;
}

export interface ChangesScopeInput {
  projectId: string;
  sessionId: string;
  scope?: 'workspace' | 'session' | 'turn';
  turnId?: string;
  path?: string;
  base?: string;
  staged?: boolean;
  contextLines?: number;
  limit?: number;
}

export class ChangesControllerError extends Error {
  readonly error: PortableErrorEnvelope;
  readonly code: string;
  readonly retryable: boolean;
  constructor(error: PortableErrorEnvelope) {
    super(error.message);
    this.name = 'ChangesControllerError';
    this.error = immutable(error);
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export class ChangesController {
  readonly #transport: PortableTransport;
  readonly #actor: PortableActorReference;
  readonly #runtimeIncarnation: string;
  readonly #createCommandId: () => string;
  readonly #createQueryId: () => string;
  readonly #listeners = new Set<() => void>();
  #snapshot: ChangesControllerSnapshot;
  #closed = false;
  #selectionEstablished = false;
  #workspaceGeneration = 0;
  #operation = 0;
  readonly #queries = new Map<string, number>();

  readonly readAgentChanges?: ChangesControllerOptions['readAgentChanges'];

  constructor(options: ChangesControllerOptions) {
    this.readAgentChanges = options.readAgentChanges;
    this.#transport = options.transport;
    this.#actor = immutable(options.actor);
    this.#runtimeIncarnation = required(options.runtimeIncarnation, 'runtimeIncarnation');
    this.#createCommandId = options.createCommandId ?? (() => crypto.randomUUID());
    this.#createQueryId = options.createQueryId ?? (() => crypto.randomUUID());
    this.#snapshot = freezeSnapshot({
      revision: 0, scope: null, phase: 'idle', error: null, errorSource: null, status: null, branches: [], commits: [],
      changes: null, review: null, lastMutation: null,
    });
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  readonly getSnapshot = () => this.#snapshot;

  /** Local display ownership only; changing selection never cancels an accepted action. */
  selectWorkspace(input: ProjectSessionScope | null): void {
    if (this.#closed) return;
    this.#selectionEstablished = true;
    if (scopeKey(input) === scopeKey(this.#snapshot.scope)) return;
    this.#workspaceGeneration++;
    this.#queries.clear();
    this.#patch({ scope: input && { projectId: input.projectId, sessionId: input.sessionId }, phase: 'idle', error: null, errorSource: null, status: null, branches: [], commits: [], changes: null, review: null, lastMutation: null });
  }

  loadStatus(input: { projectId: string; sessionId: string }) {
    return this.#run(input, 'status', async publish => {
      const status = await this.#query<PortableGitStatusSummary>('uc.git.status', scopes(input), {});
      if (publish()) this.#patch({ status });
      return immutable(status);
    });
  }

  loadBranches(input: { projectId: string; sessionId: string }) {
    return this.#run(input, 'branches', async publish => {
      const result = await this.#query<{ branches: PortableGitBranch[] }>('uc.git.branches', scopes(input), {});
      if (publish()) this.#patch({ branches: result.branches });
      return immutable(result.branches);
    });
  }

  loadLog(input: { projectId: string; sessionId: string; limit?: number }) {
    return this.#run(input, 'log', async publish => {
      const result = await this.#query<{ commits: PortableGitCommit[] }>('uc.git.log', scopes(input), compact({ limit: input.limit }));
      if (publish()) this.#patch({ commits: result.commits });
      return immutable(result.commits);
    });
  }

  loadChanges(input: ChangesScopeInput) {
    return this.#run(input, 'changes', async publish => {
      const changes = await this.#query<PortableChangesSnapshot>('uc.changes.diff', scopes(input), changeInput(input));
      if (publish()) this.#patch({ changes, status: statusFromChanges(changes), branches: changes.branches, commits: changes.commits });
      return immutable(changes);
    });
  }

  loadReview(input: ChangesScopeInput) {
    return this.#run(input, 'review', async publish => {
      const review = await this.#query<PortableReviewSummary>('uc.review.summary', scopes(input), changeInput(input));
      if (publish()) this.#patch({ review });
      return immutable(review);
    });
  }

  stage(input: MutationScope & { paths: string[] }) {
    return this.#mutate('uc.git.stage', input, { expectedRevision: input.expectedRevision, paths: input.paths });
  }
  commit(input: MutationScope & { message: string }) {
    return this.#mutate('uc.git.commit', input, { expectedRevision: input.expectedRevision, message: input.message });
  }
  publish(input: MutationScope & { remote?: string; refspec?: string; force?: boolean }) {
    return this.#mutate('uc.git.publish', input, compact({ expectedRevision: input.expectedRevision, remote: input.remote, refspec: input.refspec, force: input.force }));
  }
  discard(input: MutationScope & { paths: string[] }) {
    return this.#mutate('uc.git.discard', input, { expectedRevision: input.expectedRevision, paths: input.paths });
  }
  reset(input: MutationScope & { target: string }) {
    return this.#mutate('uc.git.reset', input, { expectedRevision: input.expectedRevision, target: input.target });
  }

  approveProposal(input: { projectId: string; sessionId: string; proposalId: string; expectedActionHash: string }) {
    return this.#run(input, 'approval', () => this.#command<PortableActionExecutionReceipt>(
      'uc.git.proposal.approve', scopes(input), { proposalId: input.proposalId, expectedActionHash: input.expectedActionHash },
    ));
  }

  clearError(): void { if (!this.#closed) this.#patch({ phase: 'ready', error: null, errorSource: null }); }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#patch({ phase: 'closed' });
    this.#listeners.clear();
  }

  async #mutate(useCaseId: string, input: MutationScope, payload: Record<string, PortableJsonValue>) {
    return this.#run(input, 'command', async publish => {
      const lastMutation = await this.#command<PortableGitMutationResult>(useCaseId, scopes(input), payload);
      if (publish()) this.#patch({ lastMutation });
      return immutable(lastMutation);
    });
  }

  async #run<T>(input: ProjectSessionScope, slot: 'status' | 'branches' | 'log' | 'changes' | 'review' | 'command' | 'approval', operation: (publish: () => boolean) => Promise<T>): Promise<T> {
    this.#assertOpen();
    if ((slot === 'command' || slot === 'approval') && this.#selectionEstablished && scopeKey(this.#snapshot.scope) !== scopeKey(input)) {
      throw controllerError(new Error('Workspace selection changed. Review the action in its original session.'));
    }
    this.selectWorkspace(input);
    const generation = this.#workspaceGeneration;
    const sequence = ++this.#operation;
    this.#queries.set(slot, sequence);
    const publish = () => !this.#closed && generation === this.#workspaceGeneration && this.#queries.get(slot) === sequence;
    const latest = () => publish() && sequence === this.#operation;
    this.#patch({ phase: 'loading', error: null, errorSource: null });
    try {
      const value = await operation(publish);
      if (latest()) this.#patch({ phase: 'ready', error: null, errorSource: null });
      return value;
    } catch (error) {
      const normalized = controllerError(error);
      if (latest()) this.#patch({ phase: 'failed', error: normalized.error, errorSource: slot === 'review' || slot === 'approval' ? 'review' : 'changes' });
      throw normalized;
    }
  }

  async #query<T>(useCaseId: string, requestScopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> {
    const envelope: PortableQueryEnvelope = {
      kind: 'query', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, queryId: this.#createQueryId(),
      useCaseId, actor: this.#actor, scopes: requestScopes, input,
    };
    const result = await this.#transport.query<T>(envelope);
    if (!result.ok) throw new ChangesControllerError(result.error);
    return immutable(result.value);
  }

  async #command<T>(useCaseId: string, requestScopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> {
    const envelope: PortableCommandEnvelope = {
      kind: 'command', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, commandId: this.#createCommandId(),
      useCaseId, actor: this.#actor, scopes: requestScopes,
      expected: { kind: 'runtime-incarnation', value: this.#runtimeIncarnation }, input,
    };
    const result = await this.#transport.command<T>(envelope);
    if (!result.ok) throw new ChangesControllerError(result.error);
    return immutable(result.value);
  }

  #patch(patch: Partial<ChangesControllerSnapshot>): void {
    this.#snapshot = freezeSnapshot({ ...this.#snapshot, ...patch, revision: this.#snapshot.revision + 1 });
    for (const listener of [...this.#listeners]) listener();
  }
  #assertOpen(): void { if (this.#closed) throw new Error('ChangesController is closed'); }
}

interface ProjectSessionScope { projectId: string; sessionId: string }
interface MutationScope extends ProjectSessionScope { expectedRevision: string }
function scopeKey(scope: ProjectSessionScope | null): string { return JSON.stringify(scope && [scope.projectId, scope.sessionId]); }
function freezeSnapshot(value: ChangesControllerSnapshot): ChangesControllerSnapshot { return immutable(value); }
function resource(type: string, id: string): PortableResourceReference { return { type, id }; }
function scopes(input: { projectId: string; sessionId: string }) { return [resource('project', input.projectId), resource('session', input.sessionId)]; }

function changeInput(input: ChangesScopeInput): Record<string, PortableJsonValue> {
  const kind = input.scope ?? 'workspace';
  return compact({
    scope: kind === 'turn' ? compact({ kind, turnId: input.turnId, sessionId: input.sessionId }) : { kind },
    path: input.path, base: input.base, staged: input.staged, contextLines: input.contextLines, limit: input.limit,
  });
}

function statusFromChanges(changes: PortableChangesSnapshot): PortableGitStatusSummary {
  return {
    schemaVersion: changes.schemaVersion, revision: changes.revision, branch: changes.branch,
    entries: changes.files.map((file) => ({
      path: file.path, ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      status: file.status, staged: file.staged, unstaged: file.unstaged,
    })),
    workspace: changes.workspace, trust: 'untrusted',
  };
}

function compact(value: Record<string, unknown>): Record<string, PortableJsonValue> {
  return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined)) as Record<string, PortableJsonValue>;
}
function controllerError(error: unknown): ChangesControllerError {
  if (error instanceof ChangesControllerError) return error;
  return new ChangesControllerError({
    kind: 'error', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: 'client_error',
    message: error instanceof Error ? error.message : String(error), retryable: false,
  });
}
function required(value: string, field: string): string {
  if (!value.trim()) throw new Error(`${field} is required`);
  return value.trim();
}
