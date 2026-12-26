import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorReference,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableQueryEnvelope,
  type PortableResourceReference,
} from '@cortx-ai/sdk/envelopes';
import type { PortableBrowserPreviewBinding } from '@cortx-ai/sdk/browser';
import type { PortableProcessListPage, PortableProcessOperation } from '@cortx-ai/sdk/operations';
import type { PortableTransport } from '../transport/index.js';
import { immutable } from '../shared/immutable.js';
import { stableJson } from '../shared/stable-json.js';
import { ClientCommandReceipts } from '../profile/runtime.js';
import { reconcileResources } from '../shared/reconcile-resources.js';

export type OperationsControllerPhase = 'idle' | 'loading' | 'ready' | 'failed' | 'closed';

export interface OperationsControllerSnapshot {
  revision: number;
  phase: OperationsControllerPhase;
  error: PortableErrorEnvelope | null;
  operations: readonly PortableProcessOperation[];
  activeOperationId: string | null;
  browserPreview: PortableBrowserPreviewBinding | null;
  generation: number;
  nextCursor?: string;
}

export interface OperationsControllerOptions {
  transport: PortableTransport;
  actor: PortableActorReference;
  runtimeIncarnation: string;
  createCommandId?: () => string;
  createQueryId?: () => string;
}

interface SessionScope { projectId: string; sessionId: string }
interface OperationScope extends SessionScope { operationId: string }

export class OperationsControllerError extends Error {
  readonly error: PortableErrorEnvelope;
  readonly code: string;
  readonly retryable: boolean;
  constructor(error: PortableErrorEnvelope) {
    super(error.message);
    this.name = 'OperationsControllerError';
    this.error = immutable(error);
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export class OperationsController {
  readonly #transport: PortableTransport;
  readonly #actor: PortableActorReference;
  readonly #runtimeIncarnation: string;
  readonly #commands: ClientCommandReceipts;
  readonly #createQueryId: () => string;
  readonly #listeners = new Set<() => void>();
  #snapshot: OperationsControllerSnapshot;
  #sessionKey: string | undefined;
  #sessionGeneration = 0;
  #listRequest = 0;
  #previewRequest = 0;
  readonly #readRequests = new Map<string, number>();
  #closed = false;

  constructor(options: OperationsControllerOptions) {
    this.#transport = options.transport;
    this.#actor = immutable(options.actor);
    this.#runtimeIncarnation = required(options.runtimeIncarnation, 'runtimeIncarnation');
    this.#commands = new ClientCommandReceipts(options.createCommandId);
    this.#createQueryId = options.createQueryId ?? (() => crypto.randomUUID());
    this.#snapshot = snapshot({ revision: 0, phase: 'idle', error: null, operations: [], activeOperationId: null, browserPreview: null, generation: 0 });
  }

  readonly subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  readonly getSnapshot = () => this.#snapshot;

  startProcess(input: SessionScope & { command: string; mode?: 'foreground' | 'background'; timeoutMs?: number }) {
    this.#prepareSession(input);
    return this.#runOperationCommand('uc.process.start', input, compact({ command: input.command, mode: input.mode, timeoutMs: input.timeoutMs }));
  }

  async listOperations(input: SessionScope & { cursor?: string; limit?: number; append?: boolean }) {
    this.#prepareSession(input);
    const request = ++this.#listRequest;
    const baseline = this.#snapshot.operations;
    return this.#run(async (publish) => {
      const page = await this.#query<PortableProcessListPage>('uc.process.list', sessionScopes(input), compact({ cursor: input.cursor, limit: input.limit }));
      const incoming = page.operations.map(operation => retainOperationOutput(this.#snapshot.operations.find(current => current.operation.operationId === operation.operation.operationId), operation));
      const operations = input.append ? mergeOperations(this.#snapshot.operations, incoming)
        : reconcileResources(incoming, this.#snapshot.operations, baseline, item => item.operation.operationId, newerOperation);
      publish({ operations, generation: page.generation, nextCursor: page.nextCursor });
      return immutable(page);
    }, () => request === this.#listRequest);
  }

  async readOperation(input: OperationScope & { after?: number; generation?: number; limit?: number }) {
    this.#prepareSession(input);
    const request = (this.#readRequests.get(input.operationId) ?? 0) + 1;
    this.#readRequests.set(input.operationId, request);
    return this.#run(async (publish) => {
      const operation = await this.#query<PortableProcessOperation>('uc.process.read', operationScopes(input), compact({ after: input.after, generation: input.generation, limit: input.limit }));
      publish({ operations: upsert(this.#snapshot.operations, operation), activeOperationId: operation.operation.operationId });
      return immutable(operation);
    }, () => request === this.#readRequests.get(input.operationId));
  }

  background(input: OperationScope & { expectedRevision: number }) {
    this.#prepareSession(input);
    return this.#runOperationCommand('uc.process.background', input, { expectedRevision: input.expectedRevision });
  }
  sendInput(input: OperationScope & { expectedRevision: number; input: string }) {
    this.#prepareSession(input);
    return this.#runOperationCommand('uc.process.input', input, { expectedRevision: input.expectedRevision, input: input.input });
  }
  cancel(input: OperationScope & { expectedRevision: number }) {
    this.#prepareSession(input);
    return this.#runOperationCommand('uc.process.cancel', input, { expectedRevision: input.expectedRevision });
  }
  retry(input: OperationScope & { expectedRevision: number }) {
    this.#prepareSession(input);
    return this.#runOperationCommand('uc.process.retry', input, { expectedRevision: input.expectedRevision });
  }

  async createBrowserPreview(input: OperationScope & { url: string }) {
    this.#prepareSession(input);
    const request = ++this.#previewRequest;
    return this.#run(async (publish) => {
      const browserPreview = await this.#command<PortableBrowserPreviewBinding>('uc.browser-preview.create', operationScopes(input), { url: input.url });
      publish({ browserPreview, activeOperationId: input.operationId });
      return immutable(browserPreview);
    }, () => request === this.#previewRequest);
  }

  selectOperation(operationId: string | null): void { this.#patch({ activeOperationId: operationId }); }
  clearBrowserPreview(): void { this.#previewRequest++; this.#patch({ browserPreview: null, phase: 'ready', error: null }); }
  clearError(): void { this.#patch({ phase: 'ready', error: null }); }
  close(): void { if (this.#closed) return; this.#closed = true; this.#commands.clear(); this.#readRequests.clear(); this.#patch({ phase: 'closed' }); this.#listeners.clear(); }

  async #runOperationCommand(useCaseId: string, scope: SessionScope & { operationId?: string }, input: Record<string, PortableJsonValue>) {
    return this.#run(async (publish) => {
      const requestScopes = scope.operationId ? operationScopes(scope as OperationScope) : sessionScopes(scope);
      const operation = await this.#command<PortableProcessOperation>(useCaseId, requestScopes, input);
      publish({ operations: upsert(this.#snapshot.operations, operation), activeOperationId: operation.operation.operationId });
      return immutable(operation);
    });
  }

  async #run<T>(operation: (publish: (patch: Partial<OperationsControllerSnapshot>) => void) => Promise<T>, current: () => boolean = () => true): Promise<T> {
    this.#assertOpen();
    const generation = this.#sessionGeneration;
    const publish = (patch: Partial<OperationsControllerSnapshot>) => {
      if (!this.#closed && generation === this.#sessionGeneration && current()) this.#patch(patch);
    };
    publish({ phase: 'loading', error: null });
    try { const value = await operation(publish); publish({ phase: 'ready', error: null }); return value; }
    catch (error) { const normalized = controllerError(error); publish({ phase: 'failed', error: normalized.error }); throw normalized; }
  }

  async #query<T>(useCaseId: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> {
    const envelope: PortableQueryEnvelope = { kind: 'query', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, queryId: this.#createQueryId(), useCaseId, actor: this.#actor, scopes, input };
    const result = await this.#transport.query<T>(envelope);
    if (!result.ok) throw new OperationsControllerError(result.error);
    return immutable(result.value);
  }
  async #command<T>(useCaseId: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> {
    const expected = { kind: 'runtime-incarnation' as const, value: this.#runtimeIncarnation };
    const key = stableJson({ useCaseId, scopes, expected, input });
    const commandId = this.#commands.commandId(key, stableJson(expected));
    const envelope: PortableCommandEnvelope = { kind: 'command', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, commandId, useCaseId, actor: this.#actor, scopes, expected, input };
    let result;
    try {
      result = await this.#transport.command<T>(envelope);
    } catch (error) {
      throw new OperationsControllerError({
        kind: 'error',
        protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
        code: 'client_transport_error',
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      });
    }
    if (!result.ok) {
      if (!result.error.retryable) this.#commands.settle(key, commandId);
      throw new OperationsControllerError(result.error);
    }
    this.#commands.settle(key, commandId);
    return immutable(result.value);
  }
  #prepareSession(input: SessionScope): void {
    this.#assertOpen();
    const next = sessionKey(input);
    if (this.#sessionKey === next) return;
    this.#sessionKey = next;
    this.#sessionGeneration++;
    this.#readRequests.clear();
    this.#patch({ operations: [], activeOperationId: null, browserPreview: null, generation: 0, nextCursor: undefined, error: null });
  }
  #patch(patch: Partial<OperationsControllerSnapshot>) { if (this.#closed && patch.phase !== 'closed') return; this.#snapshot = snapshot({ ...this.#snapshot, ...patch, revision: this.#snapshot.revision + 1 }); for (const listener of [...this.#listeners]) listener(); }
  #assertOpen() { if (this.#closed) throw new Error('OperationsController is closed'); }
}

function snapshot(value: OperationsControllerSnapshot): OperationsControllerSnapshot { return immutable(value); }
function resource(type: string, id: string): PortableResourceReference { return { type, id }; }
function sessionScopes(input: SessionScope) { return [resource('project', input.projectId), resource('session', input.sessionId)]; }
function operationScopes(input: OperationScope) { return [...sessionScopes(input), resource('operation', input.operationId)]; }
function upsert(current: readonly PortableProcessOperation[], operation: PortableProcessOperation) {
  const previous = current.find((item) => item.operation.operationId === operation.operation.operationId);
  return [...current.filter((item) => item.operation.operationId !== operation.operation.operationId), retainOperationOutput(previous, operation)].sort((a, b) => b.operation.updatedAt - a.operation.updatedAt);
}
function retainOperationOutput(previous: PortableProcessOperation | undefined, incoming: PortableProcessOperation): PortableProcessOperation {
  if (!previous) return { ...incoming, output: { ...incoming.output, chunks: incoming.output.chunks.slice(-512) } };
  const latest = newerOperation(previous, incoming) ? previous : incoming;
  if (previous.output.generation !== incoming.output.generation) return latest;
  const chunks = new Map(previous.output.chunks.map(chunk => [chunk.sequence, chunk]));
  for (const chunk of incoming.output.chunks) chunks.set(chunk.sequence, chunk);
  const archive = incoming.output.archivePage ?? previous.output.archivePage;
  const ended = ['succeeded', 'failed', 'cancelled'].includes(latest.operation.state);
  return { ...latest, output: { ...latest.output,
    nextSequence: Math.max(previous.output.nextSequence, incoming.output.nextSequence),
    ...(archive ? { archivePage: ended ? { chunks: archive.chunks, complete: archive.complete } : archive } : {}),
    chunks: [...chunks.values()].sort((a, b) => a.sequence - b.sequence).slice(-512) } };
}
function sessionKey(input: SessionScope) { return JSON.stringify([input.projectId, input.sessionId]); }
function newerOperation(left: PortableProcessOperation, right: PortableProcessOperation) {
  return left.operation.revision > right.operation.revision || (left.operation.revision === right.operation.revision && left.output.nextSequence > right.output.nextSequence);
}
function mergeOperations(current: readonly PortableProcessOperation[], next: readonly PortableProcessOperation[]) { return next.reduce<readonly PortableProcessOperation[]>((items, operation) => upsert(items, operation), current); }
function compact(value: Record<string, unknown>) { return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined)) as Record<string, PortableJsonValue>; }
function controllerError(error: unknown) { if (error instanceof OperationsControllerError) return error; return new OperationsControllerError({ kind: 'error', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: 'client_error', message: error instanceof Error ? error.message : String(error), retryable: false }); }
function required(value: string, field: string) { if (!value.trim()) throw new Error(`${field} is required`); return value.trim(); }
