import { describe, expect, test } from 'bun:test';
import type { PortableCommandEnvelope, PortableQueryEnvelope, PortableProcessOperation } from '@cortx-ai/sdk';
import { OperationsController, type PortableTransport, type PortableTransportResult } from '../src/index';

describe('@cortx-ai/client OperationsController', () => {
  test('a late cursor page adds output without undoing a newer lifecycle snapshot', async () => {
    const gate = Promise.withResolvers<PortableProcessOperation>();
    const initial = operation() as PortableProcessOperation;
    initial.output.chunks = [{ sequence: 1, stream: 'stdout', text: 'first', timestamp: 1 }];
    initial.output.nextSequence = 2;
    let listed = initial;
    const transport: PortableTransport = {
      async query<T>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<T>> {
        return { ok: true, value: (envelope.useCaseId === 'uc.process.list' ? { operations: [listed], generation: 1 } : await gate.promise) as T };
      },
      async command() { throw new Error('unused'); },
      subscribe() { return { close() {}, done: Promise.resolve() }; },
    };
    const controller = new OperationsController({ transport, actor: { principalId: 'a', delegationChain: [] }, runtimeIncarnation: 'r' });
    const scope = { projectId: 'project-1', sessionId: 'session-1', operationId: 'operation-1' };
    await controller.listOperations(scope);
    const late = controller.readOperation({ ...scope, after: 1 });
    listed = { ...initial, operation: { ...initial.operation, revision: 3, state: 'cancelled' }, output: { ...initial.output, nextSequence: 4, chunks: [{ sequence: 3, stream: 'stdout', text: 'last', timestamp: 3 }] } };
    await controller.listOperations(scope);
    gate.resolve({ ...initial, operation: { ...initial.operation, revision: 2 }, output: { ...initial.output, nextSequence: 4,
      chunks: [{ sequence: 2, stream: 'stdout', text: 'middle', timestamp: 2 }],
      archivePage: { chunks: [{ sequence: 0, stream: 'stdout', text: 'archive', timestamp: 0 }], complete: true },
    } });
    await late;
    const result = controller.getSnapshot().operations[0]!;
    expect(result.operation).toMatchObject({ revision: 3, state: 'cancelled' });
    expect(result.output.chunks.map(chunk => chunk.text)).toEqual(['first', 'middle', 'last']);
    expect(result.output.archivePage?.chunks[0]?.text).toBe('archive');
    await controller.listOperations(scope);
    expect(controller.getSnapshot().operations[0]!.output.archivePage?.chunks[0]?.text).toBe('archive');
  });

  test('retains bounded output when a cursor page or lifecycle response is empty, but clears it on retry', async () => {
    let value = operation() as PortableProcessOperation;
    const transport: PortableTransport = {
      async query<T>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<T>> {
        return { ok: true, value: structuredClone(envelope.useCaseId === 'uc.process.list' ? { operations: [value], generation: 1 } : value) as T };
      },
      async command<T>(): Promise<PortableTransportResult<T>> { return { ok: true, value: structuredClone(value) as T }; },
      subscribe() { return { close() {}, done: Promise.resolve() }; },
    };
    const controller = new OperationsController({ transport, actor: { principalId: 'a', delegationChain: [] }, runtimeIncarnation: 'r' });
    const scope = { projectId: 'project-1', sessionId: 'session-1', operationId: 'operation-1' };
    value.output.chunks = Array.from({ length: 512 }, (_, i) => ({ sequence: i + 1, stream: 'stdout', text: String(i), timestamp: i }));
    value.output.nextSequence = 513;
    await controller.listOperations(scope);
    value.operation.revision++; value.output.chunks = [];
    const page = await controller.readOperation({ ...scope, after: 512 });
    expect(page.output.chunks).toEqual([]);
    expect(controller.getSnapshot().operations[0]!.output.chunks).toHaveLength(512);
    value.operation.revision++;
    await controller.listOperations(scope);
    expect(controller.getSnapshot().operations[0]!.output.chunks).toHaveLength(512);
    value.operation.revision++; value.output.chunks = [{ sequence: 513, stream: 'stderr', text: 'final', timestamp: 513 }]; value.output.nextSequence = 514;
    await controller.readOperation({ ...scope, after: 512 });
    expect(controller.getSnapshot().operations[0]!.output.chunks).toHaveLength(512);
    expect(controller.getSnapshot().operations[0]!.output.chunks[0]!.sequence).toBe(2);
    value.operation.revision++; value.output.chunks = []; value.operation.state = 'cancelled';
    await controller.cancel({ ...scope, expectedRevision: value.operation.revision - 1 });
    expect(controller.getSnapshot().operations[0]!.output.chunks.at(-1)!.text).toBe('final');
    value.operation.revision++; value.output.generation = 2; value.attempt = 2; value.output.nextSequence = 1;
    await controller.retry({ ...scope, expectedRevision: value.operation.revision - 1 });
    expect(controller.getSnapshot().operations[0]!.output.chunks).toEqual([]);
  });

  test('projects terminal, jobs and browser use cases while retaining only immutable remote projections', async () => {
    const transport = new MemoryOperationsTransport();
    const controller = new OperationsController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'runtime-u9',
      createCommandId: sequence('command'),
      createQueryId: sequence('query'),
    });
    const started = await controller.startProcess({ projectId: 'project-1', sessionId: 'session-1', command: 'bun run dev', mode: 'foreground' });
    await controller.background({ projectId: 'project-1', sessionId: 'session-1', operationId: started.operation.operationId, expectedRevision: 1 });
    await controller.sendInput({ projectId: 'project-1', sessionId: 'session-1', operationId: started.operation.operationId, expectedRevision: 2, input: 'q' });
    await controller.readOperation({ projectId: 'project-1', sessionId: 'session-1', operationId: started.operation.operationId, after: 7, generation: 1, limit: 100 });
    await controller.listOperations({ projectId: 'project-1', sessionId: 'session-1', limit: 20 });
    await controller.cancel({ projectId: 'project-1', sessionId: 'session-1', operationId: started.operation.operationId, expectedRevision: 4 });
    await controller.retry({ projectId: 'project-1', sessionId: 'session-1', operationId: started.operation.operationId, expectedRevision: 5 });
    await controller.createBrowserPreview({ projectId: 'project-1', sessionId: 'session-1', operationId: started.operation.operationId, url: 'http://localhost:4173/' });

    expect(transport.envelopes.map((envelope) => envelope.useCaseId)).toEqual([
      'uc.process.start', 'uc.process.background', 'uc.process.input', 'uc.process.read', 'uc.process.list', 'uc.process.cancel', 'uc.process.retry', 'uc.browser-preview.create',
    ]);
    expect(transport.envelopes[3]).toMatchObject({ input: { after: 7, generation: 1, limit: 100 } });
    expect(transport.envelopes[2]).toMatchObject({ input: { expectedRevision: 2, input: 'q' } });
    expect(transport.envelopes[5]).toMatchObject({ expected: { kind: 'runtime-incarnation', value: 'runtime-u9' }, input: { expectedRevision: 4 } });
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      operations: [{ sessionId: 'session-1' }],
      activeOperationId: 'operation-1',
      browserPreview: { previewId: 'preview-1', sandbox: { credentialless: true, trust: 'untrusted' } },
      error: null,
    });
    expect(Object.isFrozen(controller.getSnapshot())).toBe(true);
  });

  test('reuses the same command identity after an ambiguous transport failure', async () => {
    const envelopes: PortableCommandEnvelope[] = [];
    let attempts = 0;
    const transport: PortableTransport = {
      async command<T>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<T>> {
        envelopes.push(structuredClone(envelope));
        attempts += 1;
        if (attempts === 1) throw new Error('response lost');
        return { ok: true, value: operation() as T };
      },
      async query() { throw new Error('unused'); },
      subscribe() { return { close() {}, done: Promise.resolve() }; },
    };
    const controller = new OperationsController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'runtime-u9',
      createCommandId: sequence('retry-command'),
    });
    const input = { projectId: 'project-1', sessionId: 'session-1', command: 'bun run dev', mode: 'foreground' as const };
    await expect(controller.startProcess(input)).rejects.toThrow('response lost');
    await expect(controller.startProcess(input)).resolves.toMatchObject({ sessionId: 'session-1' });
    expect(envelopes).toHaveLength(2);
    expect(envelopes[1]!.commandId).toBe(envelopes[0]!.commandId);
  });

  test('clears Session-scoped operations and browser preview before loading another Session', async () => {
    const transport = new MemoryOperationsTransport();
    const controller = new OperationsController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'runtime-u9',
    });
    await controller.startProcess({ projectId: 'project-1', sessionId: 'session-1', command: 'dev' });
    await controller.createBrowserPreview({ projectId: 'project-1', sessionId: 'session-1', operationId: 'operation-1', url: 'http://localhost:4173/' });
    const pending = controller.listOperations({ projectId: 'project-1', sessionId: 'session-2', limit: 20 });
    expect(controller.getSnapshot()).toMatchObject({ operations: [], activeOperationId: null, browserPreview: null });
    await pending;
  });
});

class MemoryOperationsTransport implements PortableTransport {
  envelopes: Array<PortableCommandEnvelope | PortableQueryEnvelope> = [];
  async query<T>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<T>> {
    this.envelopes.push(structuredClone(envelope));
    return { ok: true, value: (envelope.useCaseId === 'uc.process.list' ? { operations: [operation()], generation: 1 } : operation()) as T };
  }
  async command<T>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<T>> {
    this.envelopes.push(structuredClone(envelope));
    return { ok: true, value: (envelope.useCaseId === 'uc.browser-preview.create' ? preview() : operation()) as T };
  }
  subscribe() { return { close() {}, done: Promise.resolve() }; }
}
function operation() { return { schemaVersion: 1, operation: { schemaVersion: 1, operationId: 'operation-1', kind: 'process', revision: 1, state: 'running', owner: { type: 'session', id: 'session-1' }, createdAt: 1, updatedAt: 1, resultArtifacts: [] }, projectId: 'project-1', sessionId: 'session-1', command: { text: 'dev', trust: 'untrusted' }, mode: 'foreground', attempt: 1, target: { kind: 'terminal', label: 'dev' }, workspace: { effectiveWorkspace: '/workspace', deniedPaths: [], permissionBoundary: 'workspace-only', isolation: 'seatbelt' }, output: { generation: 1, earliestSequence: 1, nextSequence: 1, chunks: [], trust: 'untrusted' }, audit: { commandId: 'c', actorId: 'a', principalId: 'principal-a', source: 'http', effects: ['process.spawn'], startedAt: 1 }, controls: { input: true, background: true, cancel: true, retry: false }, notifications: [] }; }
function preview() { return { schemaVersion: 1, previewId: 'preview-1', sessionId: 'session-1', operationId: 'operation-1', generation: 1, sourceUrl: 'http://127.0.0.1:4173/', proxyUrl: 'https://preview-1.preview.test/', websocketProxyUrl: 'wss://preview-1.preview.test/', sandbox: { credentialless: true, allowSameOrigin: false, allowTopNavigation: false, allowDownloads: false, trust: 'untrusted' }, createdAt: 1, expiresAt: 2, status: 'ready', frameable: true, externalOpenRequired: false, provenance: { source: 'browser', trust: 'untrusted', url: 'http://127.0.0.1:4173/' } }; }
function sequence(prefix: string) { let value = 0; return () => `${prefix}-${++value}`; }
