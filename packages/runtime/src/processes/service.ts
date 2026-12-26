import {
  OPERATION_ENVELOPE_SCHEMA_VERSION,
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  PROCESS_OPERATION_SCHEMA_VERSION,
  WorkspaceCapabilityError,
  type PortableActorEnvelope,
  type PortableCommandEnvelope,
  type PortableJsonValue,
  type PortableOperationState,
  type PortableProcessListPage,
  type PortableProcessOperation,
  type PortableQueryEnvelope,
  type PortableSessionProcessPolicy,
  type WorkspaceProcessSnapshot,
  type WorkspaceRequestContext,
  type WorkspaceStartProcessRequest,
} from '@cortx-ai/sdk';
import { createHash } from 'node:crypto';
import { SessionCommandQueue } from '../runs/session-command-queue.js';
import { stableJson } from '../serialization/stable-json.js';
import type { ProductDomainService } from '../product-sessions/service.js';
import { WorkbenchDomainError } from '../workbench/errors.js';
import type {
  ProcessCommandReceipt,
  ProcessOperationRecord,
  ProcessOperationRepository,
  ProcessOperationStoreSnapshot,
} from './repository.js';

const MAX_LIVE_CHUNKS = 512;
const MAX_PAGE_SIZE = 1_000;

export type ProcessAdapterSource = 'web' | 'http' | 'agent-tool' | 'automation';

export interface ProcessWorkspaceCapabilities {
  startProcess(input: Omit<WorkspaceStartProcessRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext): Promise<WorkspaceProcessSnapshot>;
  readProcess(input: { processId: string; after?: number; limit?: number; generation?: number }, context: WorkspaceRequestContext): Promise<WorkspaceProcessSnapshot>;
  writeProcessInput(input: { processId: string; input: string }, context: WorkspaceRequestContext): Promise<WorkspaceProcessSnapshot>;
  cancelProcess(input: { processId: string }, context: WorkspaceRequestContext): Promise<WorkspaceProcessSnapshot>;
}

export interface ResolvedProcessWorkspace {
  capabilities: ProcessWorkspaceCapabilities;
  context: WorkspaceRequestContext;
  isolation: string;
}

export interface ProcessDomainServiceOptions {
  products: ProductDomainService;
  operations: ProcessOperationRepository;
  profileId?: string;
  resolveWorkspace(input: {
    project: Awaited<ReturnType<ProductDomainService['getProject']>>;
    session: Awaited<ReturnType<ProductDomainService['getSession']>>;
    actor: PortableActorEnvelope;
    commandId: string;
    source: ProcessAdapterSource;
  }): Promise<ResolvedProcessWorkspace>;
  now?: () => number;
}

interface LiveProcess {
  workspace: ResolvedProcessWorkspace;
}

interface CommandIdentity {
  payloadHash: string;
}

export class ProcessDomainService {
  readonly #products: ProductDomainService;
  readonly #operations: ProcessOperationRepository;
  readonly #profileId?: string;
  readonly #resolveWorkspace: ProcessDomainServiceOptions['resolveWorkspace'];
  readonly #now: () => number;
  readonly #queue = new SessionCommandQueue();
  readonly #live = new Map<string, LiveProcess>();
  #closed = false;

  constructor(options: ProcessDomainServiceOptions) {
    this.#products = options.products;
    this.#operations = options.operations;
    this.#profileId = options.profileId;
    this.#resolveWorkspace = options.resolveWorkspace;
    this.#now = options.now ?? Date.now;
  }

  async executeQuery<T = unknown>(envelope: PortableQueryEnvelope, actor: PortableActorEnvelope, source: ProcessAdapterSource = 'http'): Promise<T> {
    this.#assertOpen();
    assertActor(envelope.actor.principalId, actor);
    assertCapability(actor, 'workspace.read');
    if (envelope.useCaseId === 'uc.process.list') return await this.#list(envelope, actor, source) as T;
    if (envelope.useCaseId === 'uc.process.read') return await this.#read(operationScope(envelope), envelope, actor, source) as T;
    throw invalid(`Unsupported Process query: ${envelope.useCaseId}`);
  }

  async executeCommand<T = unknown>(envelope: PortableCommandEnvelope, actor: PortableActorEnvelope, source: ProcessAdapterSource = 'http'): Promise<T> {
    this.#assertOpen();
    assertActor(envelope.actor.principalId, actor);
    return this.#queue.runInternal('process-commands', async () => {
      const identity = commandIdentity(envelope, actor);
      const receipt = await this.#commandReceipt(envelope.commandId, envelope.useCaseId, identity.payloadHash);
      if (receipt?.state === 'completed' && receipt.result && !Array.isArray(receipt.result)) {
        return structuredClone(receipt.result) as T;
      }
      switch (envelope.useCaseId) {
        case 'uc.process.start': assertCapability(actor, 'process.spawn'); return await this.#start(envelope, actor, source, identity, receipt) as T;
        case 'uc.process.background': return await this.#background(operationScope(envelope), envelope, actor, identity) as T;
        case 'uc.process.input': assertCapability(actor, 'process.signal'); return await this.#input(operationScope(envelope), envelope, actor, source, identity, receipt) as T;
        case 'uc.process.cancel': assertCapability(actor, 'process.signal'); return await this.#cancel(operationScope(envelope), envelope, actor, source, identity, receipt) as T;
        case 'uc.process.retry': assertCapability(actor, 'process.spawn'); return await this.#retry(operationScope(envelope), envelope, actor, source, identity, receipt) as T;
        default: throw invalid(`Unsupported Process command: ${envelope.useCaseId}`);
      }
    });
  }

  async readOperation(operationId: string, actor: PortableActorEnvelope, source: ProcessAdapterSource = 'http'): Promise<PortableProcessOperation> {
    return this.#read(operationId, undefined, actor, source);
  }

  async applySessionTrashPolicy(input: {
    sessionId: string;
    actor: PortableActorEnvelope;
    commandId: string;
    source: ProcessAdapterSource;
    policy?: PortableSessionProcessPolicy;
  }): Promise<PortableProcessOperation[]> {
    this.#assertOpen();
    assertCapability(input.actor, 'process.signal');
    return this.#queue.runInternal('process-commands', async () => {
      const identity = sessionTrashIdentity(input);
      const existing = await this.#commandReceipt(input.commandId, 'uc.session.process-policy', identity.payloadHash);
      if (existing?.state === 'completed' && Array.isArray(existing.result)) return structuredClone(existing.result);
      const snapshot = await this.#operations.load();
      const records = snapshot.operations.filter((record) =>
        record.operation.sessionId === input.sessionId &&
        visibleTo(record, input.actor, this.#profileId) &&
        active(record.operation.operation.state));
      if (records.length === 0) return [];
      if (!input.policy) throw invalid('Trashing a Session with active process Operations requires cancel or detach policy');

      const pending = existing ?? await this.#beginReceipt(commandReceiptFromIdentity(
        input.commandId,
        'uc.session.process-policy',
        identity,
      ));
      const results: PortableProcessOperation[] = [];
      for (const record of records) {
        if (input.policy === 'detach') {
          results.push(detachOperation(record.operation, this.#now()));
          continue;
        }
        const operationId = record.operation.operation.operationId;
        const live = this.#live.get(operationId);
        const provider = live && record.operation.providerProcessId
          ? await cancelWithOutput(live.workspace, record.operation.providerProcessId, {
            ...live.workspace.context,
            actor: input.actor,
            commandId: `${input.commandId}:${operationId}`,
            provenance: { source: input.source, trust: 'untrusted' },
          })
          : undefined;
        results.push(updateOperation(record.operation, {
          state: 'cancelled',
          now: this.#now(),
          ...(provider ? { output: outputFromProvider(provider, record.operation.attempt), provenance: provider.provenance } : {}),
          completedAt: provider?.completedAt ?? this.#now(),
          exitCode: provider?.exitCode,
          controls: controls('cancelled', record.operation.mode),
          lifecycle: { sessionTrashPolicy: 'cancel' },
        }));
        this.#live.delete(operationId);
      }
      const committed = await this.#completeCommand(pending, results, (current) => ({
        ...current,
        operations: current.operations.map((record) => {
          const replacement = results.find((operation) =>
            operation.operation.operationId === record.operation.operation.operationId);
          return replacement ? { ...record, operation: structuredClone(replacement) } : record;
        }),
      }));
      return operationArray(committed);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#queue.sealAll();
    const activeRecords = (await this.#operations.load()).operations.filter((record) =>
      active(record.operation.operation.state) && this.#live.has(record.operation.operation.operationId));
    for (const record of activeRecords) {
      const operationId = record.operation.operation.operationId;
      const live = this.#live.get(operationId);
      if (!live) continue;
      try {
        const provider = record.operation.providerProcessId
          ? await cancelWithOutput(live.workspace, record.operation.providerProcessId, {
            ...live.workspace.context,
            commandId: `runtime-close:${operationId}:${record.operation.attempt}`,
            provenance: { source: 'http', trust: 'untrusted' },
          })
          : undefined;
        const cancelled = updateOperation(record.operation, {
          state: 'cancelled',
          now: this.#now(),
          ...(provider ? { output: outputFromProvider(provider, record.operation.attempt), provenance: provider.provenance } : {}),
          completedAt: provider?.completedAt ?? this.#now(),
          exitCode: provider?.exitCode,
          controls: controls('cancelled', record.operation.mode),
        });
        await this.#replace(record, cancelled);
      } finally {
        this.#live.delete(operationId);
      }
    }
    this.#live.clear();
  }

  async #start(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ProcessAdapterSource,
    identity: CommandIdentity,
    existingReceipt?: ProcessCommandReceipt,
  ): Promise<PortableProcessOperation> {
    const input = recordInput(envelope.input);
    const command = requiredString(input.command, 'command');
    const mode = input.mode === undefined ? 'foreground' : input.mode;
    if (mode !== 'foreground' && mode !== 'background') throw invalid('mode must be foreground or background');
    const { project, session } = await this.#scope(envelope, actor);
    const pending = existingReceipt ?? await this.#beginCommand(envelope, identity, {
      operationId: crypto.randomUUID(),
      startedAt: this.#now(),
    });
    const operationId = requiredReceiptOperationId(pending);
    const startedAt = pending.startedAt ?? this.#now();
    let workspace: ResolvedProcessWorkspace | undefined;
    let provider: WorkspaceProcessSnapshot | undefined;
    try {
      workspace = await this.#resolveWorkspace({ project, session, actor, commandId: envelope.commandId, source });
      provider = await workspace.capabilities.startProcess({
        operationId,
        processId: providerProcessId(operationId, 1),
        sessionId: session.sessionId,
        command,
        timeoutMs: optionalPositiveInteger(input.timeoutMs, 'timeoutMs'),
        network: workspace.context.boundary.network,
      }, { ...workspace.context, commandId: envelope.commandId });
    } catch (error) {
      if (source !== 'automation' || !capabilityUnavailable(error)) throw error;
      const value = attentionOperation({
        operationId,
        startedAt,
        projectId: project.projectId,
        sessionId: session.sessionId,
        sessionRevision: session.revision,
        command,
        mode,
        actor,
        source,
        commandId: envelope.commandId,
        workspace,
        fallbackWorkspace: project.workspace.canonicalPath,
        message: error instanceof Error ? error.message : String(error),
      });
      const committed = await this.#completeCommand(pending, value, (snapshot) => ({
        ...snapshot,
        operations: upsertRecord(snapshot.operations, {
          operation: value,
          ownerPrincipalId: actor.principalId,
          profileId: session.profileId,
        }),
      }));
      return singleOperation(committed);
    }
    const value: PortableProcessOperation = {
      schemaVersion: PROCESS_OPERATION_SCHEMA_VERSION,
      operation: {
        schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
        operationId,
        kind: 'process',
        revision: 1,
        state: stateFromProvider(provider.state),
        owner: { type: 'session', id: session.sessionId, revision: String(session.revision) },
        createdAt: startedAt,
        updatedAt: startedAt,
        progress: { completed: 0, message: 'Running command' },
        resultArtifacts: [],
      },
      projectId: project.projectId,
      sessionId: session.sessionId,
      command: { text: command, trust: 'untrusted' },
      mode,
      attempt: 1,
      target: { kind: 'terminal', label: commandLabel(command) },
      workspace: {
        effectiveWorkspace: workspace.context.boundary.realRoot,
        deniedPaths: [...workspace.context.boundary.deniedPaths],
        permissionBoundary: 'workspace-only',
        isolation: workspace.isolation,
      },
      output: outputFromProvider(provider, 1),
      audit: {
        commandId: envelope.commandId,
        actorId: actor.actorId,
        principalId: actor.principalId,
        source,
        effects: ['process.spawn'],
        startedAt,
      },
      controls: controls(stateFromProvider(provider.state), mode),
      notifications: [],
      providerProcessId: provider.processId,
      provenance: provider.provenance,
    };
    const committed = await this.#completeCommand(pending, value, (snapshot) => ({
      ...snapshot,
      operations: upsertRecord(snapshot.operations, {
        operation: value,
        ownerPrincipalId: actor.principalId,
        profileId: session.profileId,
      }),
    }));
    this.#live.set(operationId, { workspace });
    return singleOperation(committed);
  }

  async #list(envelope: PortableQueryEnvelope, actor: PortableActorEnvelope, source: ProcessAdapterSource): Promise<PortableProcessListPage> {
    const sessionId = scopeId(envelope, 'session');
    const session = await this.#products.getSession(sessionId, actor);
    if (this.#profileId && session.profileId !== this.#profileId) throw denied('Session is outside the current Server profile');
    const input = recordInput(envelope.input);
    const offset = input.cursor === undefined ? 0 : nonNegativeIntegerString(input.cursor, 'cursor');
    const limit = Math.min(optionalPositiveInteger(input.limit, 'limit') ?? 50, 200);
    const snapshot = await this.#operations.load();
    const visible = snapshot.operations.filter((record) => record.operation.sessionId === sessionId && visibleTo(record, actor, this.#profileId));
    const page: PortableProcessOperation[] = [];
    for (const record of visible.slice(offset, offset + limit)) {
      page.push(await this.#refresh(record.operation.operation.operationId, record, actor, source, undefined));
    }
    return { operations: page, ...(offset + page.length < visible.length ? { nextCursor: String(offset + page.length) } : {}), generation: snapshot.generation };
  }

  async #read(operationId: string, envelope: PortableQueryEnvelope | undefined, actor: PortableActorEnvelope, source: ProcessAdapterSource): Promise<PortableProcessOperation> {
    const record = await this.#record(operationId, actor);
    const input = envelope ? recordInput(envelope.input) : {};
    return this.#refresh(operationId, record, actor, source, {
      after: optionalNonNegativeInteger(input.after, 'after'),
      generation: optionalPositiveInteger(input.generation, 'generation'),
      limit: Math.min(optionalPositiveInteger(input.limit, 'limit') ?? 256, MAX_PAGE_SIZE),
    });
  }

  async #refresh(
    operationId: string,
    record: ProcessOperationRecord,
    actor: PortableActorEnvelope,
    source: ProcessAdapterSource,
    page: { after?: number; generation?: number; limit: number } | undefined,
  ): Promise<PortableProcessOperation> {
    const current = record.operation;
    if (!active(current.operation.state)) return storedOutputPage(current, page);
    const live = this.#live.get(operationId);
    if (!live) {
      const recovered = updateOperation(current, {
        state: 'failed',
        now: this.#now(),
        controls: controls('failed', current.mode),
        failureRecovery: { action: 'restore-provider', message: 'The Runtime process generation is no longer attached. Retry the Operation in the effective workspace.' },
        notification: { kind: 'recovered', at: this.#now(), message: 'A stale running process was recovered as failed after Runtime restart.' },
      });
      return this.#replace(record, recovered);
    }
    let provider = await live.workspace.capabilities.readProcess({
      processId: requiredProviderId(current),
      // nextSequence is the producer's tail, not proof that every chunk was read.
      after: page?.after ?? current.output.chunks.at(-1)?.sequence ?? 0,
      limit: page?.limit ?? MAX_LIVE_CHUNKS,
      generation: page?.generation,
    }, { ...live.workspace.context, actor, provenance: { source, trust: 'untrusted' } });
    if (page?.after === undefined && provider.nextSequence > (provider.chunks.at(-1)?.sequence ?? 0) + 1) {
      provider = await live.workspace.capabilities.readProcess({ processId: requiredProviderId(current),
        after: Math.max(0, provider.nextSequence - MAX_LIVE_CHUNKS - 1), limit: MAX_LIVE_CHUNKS,
      }, { ...live.workspace.context, actor, provenance: { source, trust: 'untrusted' } });
    }
    const state = stateFromProvider(provider.state);
    const updated = updateOperation(current, {
      state,
      now: this.#now(),
      output: outputFromProvider(provider, current.attempt, MAX_PAGE_SIZE),
      controls: controls(state, current.mode),
      completedAt: provider.completedAt,
      exitCode: provider.exitCode,
      provenance: provider.provenance,
      ...(state === 'failed' ? { failureRecovery: { action: 'retry' as const, message: 'Inspect the untrusted output, then retry this Operation.' } } : {}),
      ...(state === 'failed' || state === 'succeeded' ? {
        notification: { kind: state === 'failed' ? 'failed' as const : 'completed' as const, at: this.#now(), message: state === 'failed' ? 'Background process failed.' : 'Background process completed.' },
      } : {}),
    });
    const committed = await this.#replace(record, updated);
    if (!active(committed.operation.state) && this.#live.get(operationId) === live) this.#live.delete(operationId);
    // A cursor read returns its requested page; it must not replace the retained
    // Operation snapshot with that page (especially an empty heartbeat).
    if (page?.after === undefined || committed.output.generation !== current.output.generation) return committed;
    const output = outputFromProvider(provider, current.attempt, page.limit);
    return { ...committed, output: terminal(committed.operation.state) ? terminalOutput(output) : output };
  }

  async #background(
    operationId: string,
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    identity: CommandIdentity,
  ): Promise<PortableProcessOperation> {
    const record = await this.#record(operationId, actor);
    expectedRevision(envelope, record.operation.operation.revision);
    if (!active(record.operation.operation.state)) throw invalid('Only an active process can move to the background');
    const updated = updateOperation(record.operation, { mode: 'background', now: this.#now(), controls: controls(record.operation.operation.state, 'background') });
    const committed = await this.#completeCommand(commandReceipt(envelope, identity, operationId), updated, (snapshot) => ({
      ...snapshot,
      operations: replaceRecord(snapshot.operations, record, updated),
    }));
    return singleOperation(committed);
  }

  async #input(
    operationId: string,
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ProcessAdapterSource,
    identity: CommandIdentity,
    existingReceipt?: ProcessCommandReceipt,
  ): Promise<PortableProcessOperation> {
    const record = await this.#record(operationId, actor);
    expectedRevision(envelope, record.operation.operation.revision);
    const inputRecord = recordInput(envelope.input);
    const input = requiredString(inputRecord.input, 'input');
    const pending = existingReceipt ?? await this.#beginCommand(envelope, identity, { operationId });
    const live = this.#requireLive(operationId);
    const provider = await live.workspace.capabilities.writeProcessInput({ processId: requiredProviderId(record.operation), input }, {
      ...live.workspace.context, actor, commandId: envelope.commandId, provenance: { source, trust: 'untrusted' },
    });
    const updated = updateOperation(record.operation, { now: this.#now(), output: outputFromProvider(provider, record.operation.attempt), provenance: provider.provenance });
    const committed = await this.#completeCommand(pending, updated, (snapshot) => ({
      ...snapshot,
      operations: replaceRecord(snapshot.operations, record, updated),
    }));
    return singleOperation(committed);
  }

  async #cancel(
    operationId: string,
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ProcessAdapterSource,
    identity: CommandIdentity,
    existingReceipt?: ProcessCommandReceipt,
  ): Promise<PortableProcessOperation> {
    const record = await this.#record(operationId, actor);
    expectedRevision(envelope, record.operation.operation.revision);
    if (record.operation.operation.state === 'attention_required' && !record.operation.providerProcessId) {
      const updated = updateOperation(record.operation, {
        state: 'cancelled',
        now: this.#now(),
        completedAt: this.#now(),
        controls: controls('cancelled', record.operation.mode),
      });
      const committed = await this.#completeCommand(
        existingReceipt ?? commandReceipt(envelope, identity, operationId),
        updated,
        (snapshot) => ({ ...snapshot, operations: replaceRecord(snapshot.operations, record, updated) }),
      );
      return singleOperation(committed);
    }
    const pending = existingReceipt ?? await this.#beginCommand(envelope, identity, { operationId });
    const live = this.#requireLive(operationId);
    const provider = await cancelWithOutput(live.workspace, requiredProviderId(record.operation), {
      ...live.workspace.context, actor, commandId: envelope.commandId, provenance: { source, trust: 'untrusted' },
    });
    const updated = updateOperation(record.operation, {
      state: 'cancelled', now: this.#now(), output: outputFromProvider(provider, record.operation.attempt),
      completedAt: provider.completedAt ?? this.#now(), exitCode: provider.exitCode,
      controls: controls('cancelled', record.operation.mode), provenance: provider.provenance,
    });
    const committed = await this.#completeCommand(pending, updated, (snapshot) => ({
      ...snapshot,
      operations: replaceRecord(snapshot.operations, record, updated),
    }));
    this.#live.delete(operationId);
    return singleOperation(committed);
  }

  async #retry(
    operationId: string,
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ProcessAdapterSource,
    identity: CommandIdentity,
    existingReceipt?: ProcessCommandReceipt,
  ): Promise<PortableProcessOperation> {
    const record = await this.#record(operationId, actor);
    expectedRevision(envelope, record.operation.operation.revision);
    if (record.operation.operation.state !== 'failed' && record.operation.operation.state !== 'cancelled') throw invalid('Only failed or cancelled processes can be retried');
    const pending = existingReceipt ?? await this.#beginCommand(envelope, identity, { operationId });
    const [project, session] = await Promise.all([
      this.#products.getProject(record.operation.projectId, actor),
      this.#products.getSession(record.operation.sessionId, actor),
    ]);
    const workspace = await this.#resolveWorkspace({ project, session, actor, commandId: envelope.commandId, source });
    const provider = await workspace.capabilities.startProcess({
      operationId,
      processId: providerProcessId(operationId, record.operation.attempt + 1),
      sessionId: session.sessionId,
      command: record.operation.command.text,
      network: workspace.context.boundary.network,
    }, { ...workspace.context, commandId: envelope.commandId });
    const attempt = record.operation.attempt + 1;
    const updated = updateOperation(record.operation, {
      state: 'running', now: this.#now(), attempt, providerProcessId: provider.processId,
      output: outputFromProvider(provider, attempt), controls: controls('running', record.operation.mode),
      completedAt: undefined, exitCode: undefined, failureRecovery: undefined, provenance: provider.provenance,
    });
    const committed = await this.#completeCommand(pending, updated, (snapshot) => ({
      ...snapshot,
      operations: replaceRecord(snapshot.operations, record, updated),
    }));
    this.#live.set(operationId, { workspace });
    return singleOperation(committed);
  }

  async #scope(envelope: PortableCommandEnvelope, actor: PortableActorEnvelope) {
    const [project, session] = await Promise.all([
      this.#products.getProject(scopeId(envelope, 'project'), actor),
      this.#products.getSession(scopeId(envelope, 'session'), actor),
    ]);
    if (session.projectId !== project.projectId || session.profileId !== project.profileId) throw denied('Process Project and Session scopes do not match');
    if (this.#profileId && session.profileId !== this.#profileId) throw denied('Process is outside the current Server profile');
    return { project, session };
  }

  async #record(operationId: string, actor: PortableActorEnvelope): Promise<ProcessOperationRecord> {
    const record = (await this.#operations.load()).operations.find((candidate) => candidate.operation.operation.operationId === operationId);
    if (!record) throw new WorkbenchDomainError('artifact_not_found', 'Process Operation not found');
    if (!visibleTo(record, actor, this.#profileId)) throw denied('Process Operation is outside the current principal or Server profile');
    return record;
  }

  #requireLive(operationId: string): LiveProcess {
    const live = this.#live.get(operationId);
    if (!live) throw new WorkbenchDomainError('revision_conflict', 'Process generation is stale; refresh and retry the Operation');
    return live;
  }

  async #commandReceipt(
    commandId: string,
    useCaseId: string,
    payloadHash: string,
  ): Promise<ProcessCommandReceipt | undefined> {
    const receipt = (await this.#operations.load()).commands.find((candidate) => candidate.commandId === commandId);
    if (!receipt) return undefined;
    if (receipt.useCaseId !== useCaseId || receipt.payloadHash !== payloadHash) {
      throw new WorkbenchDomainError('command_conflict', 'commandId was already used for a different Process command');
    }
    return structuredClone(receipt);
  }

  #beginCommand(
    envelope: PortableCommandEnvelope,
    identity: CommandIdentity,
    metadata: Pick<ProcessCommandReceipt, 'operationId' | 'startedAt'>,
  ): Promise<ProcessCommandReceipt> {
    return this.#beginReceipt(commandReceipt(envelope, identity, metadata.operationId, metadata.startedAt));
  }

  async #beginReceipt(receipt: ProcessCommandReceipt): Promise<ProcessCommandReceipt> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = await this.#operations.load();
      const existing = snapshot.commands.find((candidate) => candidate.commandId === receipt.commandId);
      if (existing) {
        if (existing.useCaseId !== receipt.useCaseId || existing.payloadHash !== receipt.payloadHash) {
          throw new WorkbenchDomainError('command_conflict', 'commandId was already used for a different Process command');
        }
        return structuredClone(existing);
      }
      const next = {
        ...snapshot,
        generation: snapshot.generation + 1,
        commands: appendCommand(snapshot.commands, receipt),
      };
      if (await this.#operations.compareAndSwap(snapshot.generation, next)) return structuredClone(receipt);
    }
    throw new WorkbenchDomainError('revision_conflict', 'Process command ledger changed concurrently; retry the command');
  }

  async #completeCommand(
    receipt: ProcessCommandReceipt,
    result: PortableProcessOperation | PortableProcessOperation[],
    mutate: (snapshot: ProcessOperationStoreSnapshot) => ProcessOperationStoreSnapshot,
  ): Promise<PortableProcessOperation | PortableProcessOperation[]> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = await this.#operations.load();
      const existing = snapshot.commands.find((candidate) => candidate.commandId === receipt.commandId);
      if (existing) {
        if (existing.useCaseId !== receipt.useCaseId || existing.payloadHash !== receipt.payloadHash) {
          throw new WorkbenchDomainError('command_conflict', 'commandId was already used for a different Process command');
        }
        if (existing.state === 'completed' && existing.result) return structuredClone(existing.result);
      }
      const completed: ProcessCommandReceipt = {
        ...(existing ?? receipt),
        state: 'completed',
        result: structuredClone(result),
      };
      const mutated = mutate(snapshot);
      const next: ProcessOperationStoreSnapshot = {
        ...mutated,
        generation: snapshot.generation + 1,
        commands: appendCommand(snapshot.commands.filter((candidate) => candidate.commandId !== receipt.commandId), completed),
      };
      if (await this.#operations.compareAndSwap(snapshot.generation, next)) return structuredClone(result);
    }
    throw new WorkbenchDomainError('revision_conflict', 'Process command completion changed concurrently; replay the command');
  }

  #replace(record: ProcessOperationRecord, operation: PortableProcessOperation): Promise<PortableProcessOperation> {
    return this.#queue.runInternal('process-operations', async () => {
      const snapshot = await this.#operations.load();
      const index = snapshot.operations.findIndex((candidate) => candidate.operation.operation.operationId === record.operation.operation.operationId);
      if (index < 0) throw new Error('Process Operation disappeared during update');
      const latest = snapshot.operations[index]!;
      if (latest.operation.operation.revision !== record.operation.operation.revision) {
        if (latest.operation.output.generation !== operation.output.generation) return structuredClone(latest.operation);
        // A refresh may race cancellation or another reader. Only its output can
        // be merged; lifecycle fields always belong to the committed revision.
        operation = { ...latest.operation,
          operation: { ...latest.operation.operation, revision: latest.operation.operation.revision + 1 },
          output: retainOutput(operation.output, latest.operation.output),
        };
      }
      const operations = [...snapshot.operations];
      operations[index] = { ...latest, operation: structuredClone(operation) };
      await save(this.#operations, snapshot, { ...snapshot, generation: snapshot.generation + 1, operations });
      return structuredClone(operation);
    });
  }

  #assertOpen(): void { if (this.#closed) throw new Error('ProcessDomainService is closed'); }
}

async function save(repository: ProcessOperationRepository, current: ProcessOperationStoreSnapshot, next: ProcessOperationStoreSnapshot) {
  if (!(await repository.compareAndSwap(current.generation, next))) throw new WorkbenchDomainError('revision_conflict', 'Process Operation catalog changed; refresh and retry');
}

function updateOperation(current: PortableProcessOperation, patch: {
  state?: PortableOperationState; now: number; mode?: PortableProcessOperation['mode']; attempt?: number;
  output?: PortableProcessOperation['output']; controls?: PortableProcessOperation['controls']; completedAt?: number;
  exitCode?: number; failureRecovery?: PortableProcessOperation['failureRecovery']; providerProcessId?: string;
  provenance?: PortableProcessOperation['provenance']; notification?: PortableProcessOperation['notifications'][number];
  lifecycle?: PortableProcessOperation['lifecycle'];
}): PortableProcessOperation {
  const nextState = patch.state ?? current.operation.state;
  const output = patch.output === undefined ? current.output : retainOutput(current.output, patch.output);
  return structuredClone({
    ...current,
    operation: {
      ...current.operation,
      state: nextState,
      revision: current.operation.revision + 1,
      updatedAt: patch.now,
      progress: terminal(nextState) ? { completed: 1, total: 1, message: nextState } : { completed: 0, message: nextState === 'waiting' || nextState === 'attention_required' ? 'Attention required' : 'Running command' },
      ...(nextState === 'failed' ? { failure: { code: 'process_failed', message: 'Process exited unsuccessfully', retryable: true } } : { failure: undefined }),
    },
    ...(patch.mode === undefined ? {} : { mode: patch.mode }),
    ...(patch.attempt === undefined ? {} : { attempt: patch.attempt }),
    output: terminal(nextState) ? terminalOutput(output) : output,
    ...(patch.controls === undefined ? {} : { controls: patch.controls }),
    completedAt: patch.completedAt,
    exitCode: patch.exitCode,
    failureRecovery: patch.failureRecovery,
    ...(patch.providerProcessId === undefined ? {} : { providerProcessId: patch.providerProcessId }),
    ...(patch.provenance === undefined ? {} : { provenance: patch.provenance }),
    ...(patch.lifecycle === undefined ? {} : { lifecycle: patch.lifecycle }),
    notifications: patch.notification ? [...current.notifications, patch.notification] : current.notifications,
  });
}

function retainOutput(current: PortableProcessOperation['output'], incoming: PortableProcessOperation['output']): PortableProcessOperation['output'] {
  if (current.generation !== incoming.generation) return { ...incoming, chunks: incoming.chunks.slice(-MAX_LIVE_CHUNKS) };
  const chunks = new Map(current.chunks.map(chunk => [chunk.sequence, chunk]));
  for (const chunk of incoming.chunks) chunks.set(chunk.sequence, chunk);
  return { ...incoming, nextSequence: Math.max(current.nextSequence, incoming.nextSequence),
    chunks: [...chunks.values()].sort((a, b) => a.sequence - b.sequence).slice(-MAX_LIVE_CHUNKS) };
}

async function cancelWithOutput(workspace: ResolvedProcessWorkspace, processId: string, context: WorkspaceRequestContext): Promise<WorkspaceProcessSnapshot> {
  const cancelled = await workspace.capabilities.cancelProcess({ processId }, context);
  // Cancellation returns status, not a transcript. Read its final bounded tail
  // before detaching, including bytes emitted since the most recent UI poll.
  const output = await workspace.capabilities.readProcess({ processId,
    after: Math.max(0, cancelled.nextSequence - MAX_LIVE_CHUNKS - 1), limit: MAX_LIVE_CHUNKS,
  }, context);
  return { ...cancelled, chunks: output.chunks, earliestSequence: output.earliestSequence, nextSequence: output.nextSequence,
    ...(output.gap ? { gap: output.gap } : {}), ...(output.archivePage ? { archivePage: output.archivePage } : {}) };
}

function storedOutputPage(current: PortableProcessOperation, page: { after?: number; generation?: number; limit: number } | undefined): PortableProcessOperation {
  const value = structuredClone(current);
  value.output = terminalOutput(value.output);
  if (page?.after === undefined) return value;
  const earliest = value.output.chunks[0]?.sequence ?? value.output.nextSequence;
  value.output.chunks = value.output.chunks.filter(chunk => chunk.sequence > page.after!).slice(0, page.limit);
  delete value.output.archivePage;
  delete value.output.gap;
  if (page.after < earliest - 1 || (page.generation !== undefined && page.generation !== value.output.generation)) {
    value.output.gap = { after: page.after, earliestAvailable: earliest, recovery: 'unavailable' };
  }
  return value;
}

function terminalOutput(output: PortableProcessOperation['output']): PortableProcessOperation['output'] {
  const nextAfter = output.archivePage?.nextAfter;
  if (nextAfter === undefined && output.gap?.recovery !== 'page') return output;
  return { ...output,
    gap: { after: nextAfter ?? output.gap!.after,
      earliestAvailable: output.gap?.earliestAvailable ?? output.chunks[0]?.sequence ?? output.nextSequence,
      recovery: 'unavailable' },
    ...(nextAfter === undefined ? {} : { archivePage: { chunks: output.archivePage!.chunks, complete: false } }),
  };
}

function outputFromProvider(provider: WorkspaceProcessSnapshot, generation: number, limit = MAX_LIVE_CHUNKS): PortableProcessOperation['output'] {
  const chunks = provider.chunks.slice(0, limit).map((chunk) => ({ ...chunk }));
  return {
    generation,
    earliestSequence: provider.earliestSequence,
    nextSequence: provider.nextSequence,
    chunks,
    ...(provider.gap ? { gap: { ...provider.gap, recovery: 'page' as const } } : {}),
    ...(provider.archivePage ? { archivePage: structuredClone(provider.archivePage) } : {}),
    trust: 'untrusted',
  };
}

function controls(state: PortableOperationState, mode: PortableProcessOperation['mode']): PortableProcessOperation['controls'] {
  return { input: state === 'running', background: state === 'running' && mode === 'foreground', cancel: active(state), retry: state === 'failed' || state === 'cancelled' };
}
function stateFromProvider(state: WorkspaceProcessSnapshot['state']): PortableOperationState {
  return state === 'starting' ? 'queued' : state === 'running' ? 'running' : state === 'exited' ? 'succeeded' : state === 'cancelled' ? 'cancelled' : 'failed';
}
function active(state: PortableOperationState) { return state === 'queued' || state === 'running' || state === 'waiting' || state === 'attention_required' || state === 'paused'; }
function terminal(state: PortableOperationState) { return state === 'succeeded' || state === 'failed' || state === 'cancelled'; }
function commandLabel(command: string) { return command.length <= 80 ? command : `${command.slice(0, 77)}…`; }
function visibleTo(record: ProcessOperationRecord, actor: PortableActorEnvelope, profileId?: string) { return record.ownerPrincipalId === actor.principalId && (!profileId || record.profileId === profileId); }
function requiredProviderId(operation: PortableProcessOperation) { if (!operation.providerProcessId) throw new Error('Process Operation has no provider process id'); return operation.providerProcessId; }
function requiredReceiptOperationId(receipt: ProcessCommandReceipt) { if (!receipt.operationId) throw new Error('Pending Process command has no Operation identity'); return receipt.operationId; }
function assertActor(principalId: string, actor: PortableActorEnvelope) { if (principalId !== actor.principalId) throw denied('Envelope actor does not match authenticated actor'); }
function assertCapability(actor: PortableActorEnvelope, capability: string) { if (!actor.capabilities.includes(capability)) throw denied(`Actor lacks ${capability}`); }
function scopeId(envelope: PortableCommandEnvelope | PortableQueryEnvelope, type: string) { const scope = envelope.scopes.find((candidate) => candidate.type === type); if (!scope) throw invalid(`${envelope.useCaseId} requires a ${type} scope`); return scope.id; }
function operationScope(envelope: PortableCommandEnvelope | PortableQueryEnvelope) { return scopeId(envelope, 'operation'); }
function recordInput(input: PortableJsonValue): Record<string, PortableJsonValue> { if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Process input must be a JSON object'); return input as Record<string, PortableJsonValue>; }
function requiredString(value: PortableJsonValue | undefined, field: string) { if (typeof value !== 'string' || !value.length) throw invalid(`${field} must be a non-empty string`); return value; }
function optionalPositiveInteger(value: PortableJsonValue | undefined, field: string) { if (value === undefined) return undefined; if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid(`${field} must be a positive integer`); return value; }
function optionalNonNegativeInteger(value: PortableJsonValue | undefined, field: string) { if (value === undefined) return undefined; if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid(`${field} must be a non-negative integer`); return value; }
function nonNegativeIntegerString(value: PortableJsonValue, field: string) { if (typeof value !== 'string' || !/^\d+$/.test(value)) throw invalid(`${field} must be a non-negative integer cursor`); return Number(value); }
function expectedRevision(envelope: PortableCommandEnvelope, revision: number) {
  const input = recordInput(envelope.input);
  const expected = optionalPositiveInteger(input.expectedRevision, 'expectedRevision');
  if (expected === undefined) throw invalid('expectedRevision is required for Process Operation mutations');
  if (expected !== revision) throw new WorkbenchDomainError('revision_conflict', `Expected Process Operation revision ${expected}, received ${revision}`);
}
function invalid(message: string) { return new WorkbenchDomainError('invalid_request', message); }
function denied(message: string) { return new WorkbenchDomainError('permission_denied', message); }

function commandIdentity(envelope: PortableCommandEnvelope, actor: PortableActorEnvelope): CommandIdentity {
  return {
    payloadHash: hashPayload({
      useCaseId: envelope.useCaseId,
      principalId: actor.principalId,
      scopes: envelope.scopes,
      input: envelope.input,
    }),
  };
}

function sessionTrashIdentity(input: {
  sessionId: string;
  actor: PortableActorEnvelope;
  source: ProcessAdapterSource;
  policy?: PortableSessionProcessPolicy;
}): CommandIdentity {
  return {
    payloadHash: hashPayload({
      useCaseId: 'uc.session.process-policy',
      principalId: input.actor.principalId,
      sessionId: input.sessionId,
      source: input.source,
      policy: input.policy,
    }),
  };
}

function commandReceipt(
  envelope: PortableCommandEnvelope,
  identity: CommandIdentity,
  operationId?: string,
  startedAt?: number,
): ProcessCommandReceipt {
  return commandReceiptFromIdentity(envelope.commandId, envelope.useCaseId, identity, operationId, startedAt);
}

function commandReceiptFromIdentity(
  commandId: string,
  useCaseId: string,
  identity: CommandIdentity,
  operationId?: string,
  startedAt?: number,
): ProcessCommandReceipt {
  return {
    commandId,
    useCaseId,
    payloadHash: identity.payloadHash,
    state: 'pending',
    ...(operationId ? { operationId } : {}),
    ...(startedAt === undefined ? {} : { startedAt }),
  };
}

function appendCommand(commands: ProcessCommandReceipt[], receipt: ProcessCommandReceipt): ProcessCommandReceipt[] {
  return [...commands, structuredClone(receipt)];
}

function upsertRecord(records: ProcessOperationRecord[], record: ProcessOperationRecord): ProcessOperationRecord[] {
  return [
    ...records.filter((candidate) => candidate.operation.operation.operationId !== record.operation.operation.operationId),
    structuredClone(record),
  ];
}

function replaceRecord(
  records: ProcessOperationRecord[],
  current: ProcessOperationRecord,
  operation: PortableProcessOperation,
): ProcessOperationRecord[] {
  const index = records.findIndex((candidate) =>
    candidate.operation.operation.operationId === current.operation.operation.operationId);
  if (index < 0) throw new Error('Process Operation disappeared during update');
  if (records[index]!.operation.operation.revision !== current.operation.operation.revision) {
    throw new WorkbenchDomainError('revision_conflict', 'Process Operation changed concurrently; refresh and retry');
  }
  const next = [...records];
  next[index] = { ...records[index]!, operation: structuredClone(operation) };
  return next;
}

function providerProcessId(operationId: string, attempt: number): string {
  return `${operationId}-attempt-${attempt}`;
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function capabilityUnavailable(error: unknown): boolean {
  if (error instanceof WorkspaceCapabilityError) return true;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; kind?: unknown };
  return candidate.code === 'capability_unavailable' || candidate.kind === 'capability_unavailable';
}

function attentionOperation(input: {
  operationId: string;
  startedAt: number;
  projectId: string;
  sessionId: string;
  sessionRevision: number;
  command: string;
  mode: PortableProcessOperation['mode'];
  actor: PortableActorEnvelope;
  source: ProcessAdapterSource;
  commandId: string;
  workspace?: ResolvedProcessWorkspace;
  fallbackWorkspace: string;
  message: string;
}): PortableProcessOperation {
  return {
    schemaVersion: PROCESS_OPERATION_SCHEMA_VERSION,
    operation: {
      schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
      operationId: input.operationId,
      kind: 'process',
      revision: 1,
      state: 'attention_required',
      owner: { type: 'session', id: input.sessionId, revision: String(input.sessionRevision) },
      createdAt: input.startedAt,
      updatedAt: input.startedAt,
      progress: { completed: 0, message: 'Attention required' },
      resultArtifacts: [],
    },
    projectId: input.projectId,
    sessionId: input.sessionId,
    command: { text: input.command, trust: 'untrusted' },
    mode: input.mode,
    attempt: 1,
    target: { kind: 'terminal', label: commandLabel(input.command) },
    workspace: {
      effectiveWorkspace: input.workspace?.context.boundary.realRoot ?? input.fallbackWorkspace,
      deniedPaths: [...(input.workspace?.context.boundary.deniedPaths ?? [])],
      permissionBoundary: 'workspace-only',
      isolation: input.workspace?.isolation ?? 'unavailable',
    },
    output: { generation: 1, earliestSequence: 1, nextSequence: 1, chunks: [], trust: 'untrusted' },
    audit: {
      commandId: input.commandId,
      actorId: input.actor.actorId,
      principalId: input.actor.principalId,
      source: input.source,
      effects: ['process.spawn'],
      startedAt: input.startedAt,
    },
    controls: { input: false, background: false, cancel: true, retry: false },
    notifications: [{ kind: 'attention-required', at: input.startedAt, message: input.message }],
  };
}

function singleOperation(
  result: PortableProcessOperation | PortableProcessOperation[],
): PortableProcessOperation {
  if (Array.isArray(result)) throw new Error('Process command receipt contains a Session policy result');
  return structuredClone(result);
}

function operationArray(
  result: PortableProcessOperation | PortableProcessOperation[],
): PortableProcessOperation[] {
  if (!Array.isArray(result)) throw new Error('Session process policy receipt contains a single Operation result');
  return structuredClone(result);
}

function detachOperation(current: PortableProcessOperation, now: number): PortableProcessOperation {
  return structuredClone({
    ...current,
    operation: {
      ...current.operation,
      revision: current.operation.revision + 1,
      updatedAt: now,
    },
    lifecycle: { sessionTrashPolicy: 'detach' as const, detachedAt: now },
  });
}
