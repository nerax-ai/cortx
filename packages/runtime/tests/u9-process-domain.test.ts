import { describe, expect, test } from 'bun:test';
import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  WorkspaceCapabilityError,
  type PortableActorEnvelope,
  type PortableCommandEnvelope,
  type PortableProcessOperation,
  type PortableProcessListPage,
  type PortableQueryEnvelope,
  type WorkspaceCapabilityProvider,
  type WorkspaceProviderBoundary,
} from '@cortx-ai/sdk';
import {
  FileProcessOperationRepository,
  MemoryProcessOperationRepository,
  ProcessDomainService,
} from '../src/index';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('U9 ProcessDomainService', () => {
  test('keeps the bounded output snapshot across real cursor pages, empty polls, input, cancel and restoration', async () => {
    const provider = new FakeProcessProvider();
    const repository = new MemoryProcessOperationRepository();
    const service = domain(provider, repository);
    const who = actor();
    const started = await service.executeCommand<PortableProcessOperation>(command('uc.process.start', 'output-start', { command: 'dev' }), who);
    for (const text of ['one', 'two', 'three']) provider.output('stdout', text);
    const list = await service.executeQuery<PortableProcessListPage>({ ...operationQuery('uc.process.list', started.operation.operationId, {}), scopes: [{ type: 'session', id: 'session-1' }] }, who);
    expect(list.operations[0]!.output.chunks.map(chunk => chunk.text)).toEqual(['one', 'two', 'three']);
    const page = await service.executeQuery<PortableProcessOperation>(operationQuery('uc.process.read', started.operation.operationId, { after: 1, limit: 1 }), who);
    expect(page.output.chunks.map(chunk => chunk.text)).toEqual(['two']);
    const empty = await service.executeQuery<PortableProcessOperation>(operationQuery('uc.process.read', started.operation.operationId, { after: 3, limit: 1 }), who);
    expect(empty.output.chunks).toEqual([]);
    expect((await repository.load()).operations[0]!.operation.output.chunks).toHaveLength(3);
    const input = await service.executeCommand<PortableProcessOperation>(operationCommand('uc.process.input', 'output-input', started.operation.operationId, { expectedRevision: empty.operation.revision, input: 'x' }), who);
    expect(input.output.chunks).toHaveLength(3);
    const cancelled = await service.executeCommand<PortableProcessOperation>(operationCommand('uc.process.cancel', 'output-cancel', started.operation.operationId, { expectedRevision: input.operation.revision }), who);
    expect(cancelled.output.chunks).toHaveLength(3);
    const restored = domain(new FakeProcessProvider(), repository);
    const recovered = await restored.readOperation(started.operation.operationId, who);
    expect(recovered.output.chunks.map(chunk => chunk.text)).toEqual(['one', 'two', 'three']);
    const terminalPage = await restored.executeQuery<PortableProcessOperation>(operationQuery('uc.process.read', started.operation.operationId, { after: 1, limit: 1 }), who);
    expect(terminalPage.output.chunks.map(chunk => chunk.text)).toEqual(['two']);
  });

  test('limits retained process output and never carries an old attempt into retry', async () => {
    const provider = new FakeProcessProvider();
    const service = domain(provider);
    const who = actor();
    const started = await service.executeCommand<PortableProcessOperation>(command('uc.process.start', 'bounded-start', { command: 'dev' }), who);
    for (let index = 0; index < 600; index++) provider.output('stdout', `chunk-${index}`);
    await service.executeQuery(operationQuery('uc.process.read', started.operation.operationId, { after: 0, limit: 400 }), who);
    await service.executeQuery(operationQuery('uc.process.read', started.operation.operationId, { after: 400, limit: 400 }), who);
    const snapshot = await service.readOperation(started.operation.operationId, who);
    expect(snapshot.output.chunks).toHaveLength(512);
    expect(snapshot.output.chunks[0]!.sequence).toBe(89);
    expect(snapshot.output.chunks.at(-1)!.sequence).toBe(600);
    const cancelled = await service.executeCommand<PortableProcessOperation>(operationCommand('uc.process.cancel', 'bounded-cancel', started.operation.operationId, { expectedRevision: snapshot.operation.revision }), who);
    const retried = await service.executeCommand<PortableProcessOperation>(operationCommand('uc.process.retry', 'bounded-retry', started.operation.operationId, { expectedRevision: cancelled.operation.revision }), who);
    expect(retried.output).toMatchObject({ generation: 2, chunks: [] });
  });

  test('cancel and natural completion retain the final bounded tail even when never polled', async () => {
    for (const action of ['cancel', 'finish', 'close', 'trash'] as const) {
      const provider = new FakeProcessProvider();
      const repository = new MemoryProcessOperationRepository();
      const service = domain(provider, repository);
      const started = await service.executeCommand<PortableProcessOperation>(command('uc.process.start', `${action}-start`, { command: 'dev' }), actor());
      for (let index = 0; index < 600; index++) provider.output('stdout', `chunk-${index}`);
      if (action === 'cancel') await service.executeCommand(operationCommand('uc.process.cancel', 'final-cancel', started.operation.operationId, { expectedRevision: started.operation.revision }), actor());
      else if (action === 'finish') { provider.fail(1); await service.readOperation(started.operation.operationId, actor()); }
      else if (action === 'close') await service.close();
      else await service.applySessionTrashPolicy({ sessionId: 'session-1', actor: actor(), commandId: 'final-trash', source: 'http', policy: 'cancel' });
      const saved = (await repository.load()).operations[0]!.operation;
      expect(saved.output.chunks).toHaveLength(512);
      expect(saved.output.chunks[0]!.sequence).toBe(89);
      expect(saved.output.chunks.at(-1)!.sequence).toBe(600);
    }
  });

  test('cursor pages may exceed the retained window and terminal gaps never reuse an unrelated archive page', async () => {
    const provider = new FakeProcessProvider();
    const repository = new MemoryProcessOperationRepository();
    const service = domain(provider, repository);
    const started = await service.executeCommand<PortableProcessOperation>(command('uc.process.start', 'page-start', { command: 'dev' }), actor());
    for (let index = 0; index < 700; index++) provider.output('stdout', `chunk-${index}`);
    const page = await service.executeQuery<PortableProcessOperation>(operationQuery('uc.process.read', started.operation.operationId, { after: 0, limit: 700 }), actor());
    expect(page.output.chunks).toHaveLength(700);
    expect((await repository.load()).operations[0]!.operation.output.chunks).toHaveLength(512);
    expect((await repository.load()).operations[0]!.operation.output.chunks.at(-1)!.sequence).toBe(700);
    const stopped = await service.executeCommand<PortableProcessOperation>(operationCommand('uc.process.cancel', 'page-cancel', started.operation.operationId, { expectedRevision: page.operation.revision }), actor());
    const gap = await service.executeQuery<PortableProcessOperation>(operationQuery('uc.process.read', started.operation.operationId, { after: 0, limit: 1 }), actor());
    expect(gap.output.gap).toEqual({ after: 0, earliestAvailable: stopped.output.chunks[0]!.sequence, recovery: 'unavailable' });
    expect(gap.output.chunks).toHaveLength(1);
    expect(gap.output.archivePage).toBeUndefined();
  });

  test('a late running refresh cannot resurrect cancel, overwrite retry or survive Runtime close', async () => {
    for (const action of ['cancel', 'retry', 'close'] as const) {
      const provider = new FakeProcessProvider();
      const repository = new MemoryProcessOperationRepository();
      const service = domain(provider, repository);
      const started = await service.executeCommand<PortableProcessOperation>(command('uc.process.start', `${action}-race-start`, { command: 'dev' }), actor());
      provider.output('stdout', 'old-attempt');
      const original = provider.readProcess.bind(provider);
      const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let held = false;
      provider.readProcess = async input => {
        const value = await original(input);
        if (!held) { held = true; arrived.resolve(); await release.promise; }
        return value;
      };
      const pending = service.readOperation(started.operation.operationId, actor());
      await arrived.promise;
      if (action === 'close') await service.close();
      else {
        const cancelled = await service.executeCommand<PortableProcessOperation>(operationCommand('uc.process.cancel', `${action}-race-cancel`, started.operation.operationId, { expectedRevision: started.operation.revision }), actor());
        if (action === 'retry') await service.executeCommand(operationCommand('uc.process.retry', 'race-retry', started.operation.operationId, { expectedRevision: cancelled.operation.revision }), actor());
      }
      release.resolve();
      const response = await pending;
      const saved = (await repository.load()).operations[0]!.operation;
      expect(response.operation.state).toBe(action === 'retry' ? 'running' : 'cancelled');
      expect(saved.operation.state).toBe(action === 'retry' ? 'running' : 'cancelled');
      expect(saved.attempt).toBe(action === 'retry' ? 2 : 1);
      if (action === 'retry') {
        expect(saved.output.chunks).toEqual([]);
        provider.output('stdout', 'new-attempt');
        expect((await service.readOperation(started.operation.operationId, actor())).output.chunks.map(chunk => chunk.text)).toEqual(['new-attempt']);
      }
    }
  });

  test('terminal output does not advertise a next archive page after its provider is detached', async () => {
    const provider = new FakeProcessProvider();
    const service = domain(provider);
    const started = await service.executeCommand<PortableProcessOperation>(command('uc.process.start', 'archive-start', { command: 'dev' }), actor());
    for (let index = 0; index < 10; index++) provider.output('stdout', `chunk-${index}`);
    const original = provider.readProcess.bind(provider);
    provider.readProcess = async input => ({ ...await original(input), earliestSequence: 10,
      chunks: [provider.chunks[9]!], gap: { after: 0, earliestAvailable: 10 },
      archivePage: { chunks: [provider.chunks[0]!], nextAfter: 1, complete: false },
    });
    const cancelled = await service.executeCommand<PortableProcessOperation>(operationCommand('uc.process.cancel', 'archive-cancel', started.operation.operationId, { expectedRevision: started.operation.revision }), actor());
    expect(cancelled.output.archivePage?.nextAfter).toBeUndefined();
    expect(cancelled.output.archivePage?.chunks[0]!.sequence).toBe(1);
    expect(cancelled.output.gap?.recovery).toBe('unavailable');
    const next = await service.executeQuery<PortableProcessOperation>(operationQuery('uc.process.read', started.operation.operationId, { after: 1, limit: 1 }), actor());
    expect(next.output.archivePage).toBeUndefined();
    expect(next.output.gap?.recovery).toBe('unavailable');
  });

  test('a late cursor page cannot promise archive recovery after cancellation or close', async () => {
    for (const action of ['cancel', 'close'] as const) {
      const provider = new FakeProcessProvider();
      const service = domain(provider);
      const started = await service.executeCommand<PortableProcessOperation>(command('uc.process.start', `${action}-archive-start`, { command: 'dev' }), actor());
      for (let index = 0; index < 10; index++) provider.output('stdout', `chunk-${index}`);
      const original = provider.readProcess.bind(provider);
      const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let held = false;
      provider.readProcess = async input => {
        const value = { ...await original(input), earliestSequence: 10,
          chunks: [provider.chunks[9]!], gap: { after: 0, earliestAvailable: 10 },
          archivePage: { chunks: [provider.chunks[0]!], nextAfter: 1, complete: false },
        };
        if (!held) { held = true; arrived.resolve(); await release.promise; }
        return value;
      };
      const pending = service.executeQuery<PortableProcessOperation>(operationQuery('uc.process.read', started.operation.operationId, { after: 0, limit: 1 }), actor());
      await arrived.promise;
      try {
        if (action === 'close') await service.close();
        else await service.executeCommand(operationCommand('uc.process.cancel', 'late-archive-cancel', started.operation.operationId, { expectedRevision: started.operation.revision }), actor());
      } finally { release.resolve(); }
      const response = await pending;
      expect(response.operation.state).toBe('cancelled');
      expect(response.output.archivePage?.nextAfter).toBeUndefined();
      expect(response.output.archivePage?.chunks[0]?.sequence).toBe(1);
      expect(response.output.gap?.recovery).toBe('unavailable');
    }
  });

  test('terminal gap-only snapshots do not promise recovery from a detached provider', async () => {
    const provider = new FakeProcessProvider();
    const repository = new MemoryProcessOperationRepository();
    const service = domain(provider, repository);
    const started = await service.executeCommand<PortableProcessOperation>(command('uc.process.start', 'gap-start', { command: 'dev' }), actor());
    provider.output('stdout', 'one');
    provider.output('stdout', 'two');
    provider.dropBefore(2);
    const cancelled = await service.executeCommand<PortableProcessOperation>(operationCommand('uc.process.cancel', 'gap-cancel', started.operation.operationId, { expectedRevision: started.operation.revision }), actor());
    expect(cancelled.output.archivePage).toBeUndefined();
    expect(cancelled.output.gap).toEqual({ after: 0, earliestAvailable: 2, recovery: 'unavailable' });
    expect((await repository.load()).operations[0]!.operation.output.gap?.recovery).toBe('unavailable');
  });

  test('owns managed processes as Session Operations across backgrounding, input, reconnect reads and process-tree cancel', async () => {
    const provider = new FakeProcessProvider();
    const service = domain(provider);
    const currentActor = actor();
    const started = await service.executeCommand<PortableProcessOperation>(
      command('uc.process.start', 'command-start', { command: 'bun run dev', mode: 'foreground' }),
      currentActor,
      'http',
    );

    expect(started).toMatchObject({
      sessionId: 'session-1',
      mode: 'foreground',
      operation: { state: 'running', owner: { type: 'session', id: 'session-1' } },
      workspace: { effectiveWorkspace: '/workspace', permissionBoundary: 'workspace-only' },
      audit: { commandId: 'command-start', principalId: 'principal-1', effects: ['process.spawn'] },
    });
    provider.output('stdout', 'ready\n');

    const background = await service.executeCommand<PortableProcessOperation>(
      operationCommand('uc.process.background', 'command-bg', started.operation.operationId, {
        expectedRevision: started.operation.revision,
      }),
      currentActor,
      'web',
    );
    expect(background.mode).toBe('background');
    await service.executeCommand(
      operationCommand('uc.process.input', 'command-input', started.operation.operationId, {
        expectedRevision: background.operation.revision,
        input: 'q',
      }),
      currentActor,
      'web',
    );
    expect(provider.inputs).toEqual(['q']);

    const reconnected = await service.executeQuery<PortableProcessOperation>(
      operationQuery('uc.process.read', started.operation.operationId, { after: 0, generation: 1 }),
      currentActor,
      'http',
    );
    expect(reconnected.output).toMatchObject({
      generation: 1,
      nextSequence: 2,
      chunks: [{ sequence: 1, stream: 'stdout', text: 'ready\n' }],
      trust: 'untrusted',
    });

    const cancelled = await service.executeCommand<PortableProcessOperation>(
      operationCommand('uc.process.cancel', 'command-cancel', started.operation.operationId, {
        expectedRevision: reconnected.operation.revision,
      }),
      currentActor,
      'http',
    );
    expect(cancelled.operation.state).toBe('cancelled');
    expect(provider.cancelled).toBe(true);
  });

  test('reports live-buffer gaps as paged recovery and retries failed attempts with a new provider generation', async () => {
    const provider = new FakeProcessProvider();
    const service = domain(provider);
    const currentActor = actor();
    const started = await service.executeCommand<PortableProcessOperation>(
      command('uc.process.start', 'command-start', { command: 'test', mode: 'background' }), currentActor, 'automation',
    );
    provider.output('stdout', 'one\n');
    provider.output('stdout', 'two\n');
    provider.dropBefore(2);
    const running = await service.executeQuery<PortableProcessOperation>(
      operationQuery('uc.process.read', started.operation.operationId, { after: 0, generation: 1 }), currentActor, 'http',
    );
    expect(running.output.gap?.recovery).toBe('page');
    provider.fail(7);

    const failed = await service.executeQuery<PortableProcessOperation>(
      operationQuery('uc.process.read', started.operation.operationId, { after: 0, generation: 1 }), currentActor, 'http',
    );
    expect(failed).toMatchObject({
      operation: { state: 'failed' },
      output: { gap: { after: 0, earliestAvailable: 2, recovery: 'unavailable' } },
      controls: { retry: true, cancel: false },
      failureRecovery: { action: 'retry' },
    });

    const retried = await service.executeCommand<PortableProcessOperation>(
      operationCommand('uc.process.retry', 'command-retry', started.operation.operationId, {
        expectedRevision: failed.operation.revision,
      }),
      currentActor,
      'http',
    );
    expect(retried).toMatchObject({ attempt: 2, operation: { state: 'running' }, output: { generation: 2, chunks: [] } });
    expect(provider.starts).toBe(2);
  });

  test('fails persisted running records safely when the provider generation is no longer attached', async () => {
    const repository = new MemoryProcessOperationRepository();
    const provider = new FakeProcessProvider();
    const first = domain(provider, repository);
    const currentActor = actor();
    const started = await first.executeCommand<PortableProcessOperation>(
      command('uc.process.start', 'command-start', { command: 'sleep 30', mode: 'background' }), currentActor, 'http',
    );
    const restored = domain(new FakeProcessProvider(), repository);
    const value = await restored.executeQuery<PortableProcessOperation>(
      operationQuery('uc.process.read', started.operation.operationId, {}), currentActor, 'http',
    );
    expect(value).toMatchObject({
      operation: { state: 'failed' },
      failureRecovery: { action: 'restore-provider', message: expect.stringContaining('Retry') },
      notifications: [{ kind: 'recovered' }],
    });
  });

  test('replays lost Process command responses without duplicating effects and rejects command conflicts', async () => {
    const provider = new FakeProcessProvider();
    const service = domain(provider);
    const currentActor = actor();
    const start = command('uc.process.start', 'command-replay', { command: 'bun run dev', mode: 'foreground' });
    const first = await service.executeCommand<PortableProcessOperation>(start, currentActor, 'http');
    const replay = await service.executeCommand<PortableProcessOperation>(start, currentActor, 'http');
    expect(replay).toEqual(first);
    expect(provider.starts).toBe(1);
    await expect(service.executeCommand(
      command('uc.process.start', 'command-replay', { command: 'different command', mode: 'foreground' }),
      currentActor,
      'http',
    )).rejects.toMatchObject({ code: 'command_conflict' });

    const input = operationCommand('uc.process.input', 'input-replay', first.operation.operationId, {
      expectedRevision: first.operation.revision,
      input: 'q',
    });
    const afterInput = await service.executeCommand<PortableProcessOperation>(input, currentActor, 'http');
    expect(await service.executeCommand<PortableProcessOperation>(input, currentActor, 'http')).toEqual(afterInput);
    expect(provider.inputs).toEqual(['q']);
  });

  test('requires fresh revisions for background and input before touching the provider', async () => {
    const provider = new FakeProcessProvider();
    const service = domain(provider);
    const currentActor = actor();
    const started = await service.executeCommand<PortableProcessOperation>(
      command('uc.process.start', 'command-start', { command: 'dev', mode: 'foreground' }),
      currentActor,
      'http',
    );
    await expect(service.executeCommand(
      operationCommand('uc.process.background', 'stale-background', started.operation.operationId, {
        expectedRevision: started.operation.revision + 1,
      }),
      currentActor,
      'http',
    )).rejects.toMatchObject({ code: 'revision_conflict' });
    await expect(service.executeCommand(
      operationCommand('uc.process.input', 'stale-input', started.operation.operationId, {
        expectedRevision: started.operation.revision + 1,
        input: 'q',
      }),
      currentActor,
      'http',
    )).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(provider.inputs).toEqual([]);
  });

  test('cancels live provider processes before releasing ProcessDomainService scope', async () => {
    const provider = new FakeProcessProvider();
    const repository = new MemoryProcessOperationRepository();
    const service = domain(provider, repository);
    const currentActor = actor();
    const started = await service.executeCommand<PortableProcessOperation>(
      command('uc.process.start', 'close-start', { command: 'sleep 30', mode: 'background' }),
      currentActor,
      'http',
    );
    await service.close();
    expect(provider.cancelled).toBe(true);
    expect((await repository.load()).operations.find((record) =>
      record.operation.operation.operationId === started.operation.operationId)?.operation.operation.state).toBe('cancelled');
  });

  test('serializes FileProcessOperationRepository CAS across repository instances', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cortx-process-cas-'));
    try {
      const left = new FileProcessOperationRepository(root);
      const right = new FileProcessOperationRepository(root);
      const empty = await left.load();
      const outcomes = await Promise.all([
        left.compareAndSwap(0, { ...empty, generation: 1 }),
        right.compareAndSwap(0, { ...empty, generation: 1 }),
      ]);
      expect(outcomes.sort()).toEqual([false, true]);
      expect((await left.load()).generation).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('rejects a stale Process mutation from another Runtime instance after CAS advances the Operation revision', async () => {
    const repository = new MemoryProcessOperationRepository();
    const first = domain(new FakeProcessProvider(), repository);
    const second = domain(new FakeProcessProvider(), repository);
    const currentActor = actor();
    const started = await first.executeCommand<PortableProcessOperation>(
      command('uc.process.start', 'cross-instance-start', { command: 'dev', mode: 'foreground' }),
      currentActor,
      'http',
    );
    const outcomes = await Promise.allSettled([
      first.executeCommand(operationCommand('uc.process.background', 'cross-instance-left', started.operation.operationId, {
        expectedRevision: started.operation.revision,
      }), currentActor, 'http'),
      second.executeCommand(operationCommand('uc.process.background', 'cross-instance-right', started.operation.operationId, {
        expectedRevision: started.operation.revision,
      }), currentActor, 'http'),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
    expect((outcomes.find((outcome) => outcome.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject({ code: 'revision_conflict' });
  });

  test('records unattended capability blocks as attention_required without escalating authority', async () => {
    const provider = new FakeProcessProvider();
    provider.startError = new WorkspaceCapabilityError('terminal', 'Network approval is required');
    const service = domain(provider);
    const value = await service.executeCommand<PortableProcessOperation>(
      command('uc.process.start', 'attention-start', { command: 'dev', mode: 'foreground' }),
      actor(),
      'automation',
    );
    expect(value).toMatchObject({
      operation: { state: 'attention_required' },
      controls: { input: false, cancel: true, retry: false },
      notifications: [{ kind: 'attention-required' }],
    });
    expect(provider.starts).toBe(0);

    const cancelled = await service.executeCommand<PortableProcessOperation>(
      operationCommand('uc.process.cancel', 'attention-cancel', value.operation.operationId, {
        expectedRevision: value.operation.revision,
      }),
      actor(),
      'http',
    );
    expect(cancelled.operation.state).toBe('cancelled');
  });

  test('requires explicit cancel or detach policy when trashing a Session with active Operations', async () => {
    const provider = new FakeProcessProvider();
    const service = domain(provider);
    const currentActor = actor();
    const started = await service.executeCommand<PortableProcessOperation>(
      command('uc.process.start', 'trash-start', { command: 'dev', mode: 'background' }),
      currentActor,
      'http',
    );
    await expect(service.applySessionTrashPolicy({
      sessionId: 'session-1', actor: currentActor, commandId: 'trash-session', source: 'http',
    })).rejects.toMatchObject({ code: 'invalid_request' });
    const detached = await service.applySessionTrashPolicy({
      sessionId: 'session-1', actor: currentActor, commandId: 'trash-session-detach', source: 'http', policy: 'detach',
    });
    expect(detached).toHaveLength(1);
    expect(detached[0]).toMatchObject({
      operation: { operationId: started.operation.operationId, state: 'running' },
      lifecycle: { sessionTrashPolicy: 'detach', detachedAt: expect.any(Number) },
    });
    expect(provider.cancelled).toBe(false);

    const cancellingProvider = new FakeProcessProvider();
    const cancelling = domain(cancellingProvider);
    await cancelling.executeCommand(command('uc.process.start', 'trash-cancel-start', { command: 'dev' }), currentActor, 'http');
    const cancelled = await cancelling.applySessionTrashPolicy({
      sessionId: 'session-1', actor: currentActor, commandId: 'trash-session-cancel', source: 'http', policy: 'cancel',
    });
    expect(cancelled[0]?.operation.state).toBe('cancelled');
    expect(cancellingProvider.cancelled).toBe(true);
  });
});

class FakeProcessProvider implements WorkspaceCapabilityProvider {
  starts = 0;
  inputs: string[] = [];
  cancelled = false;
  state: 'running' | 'failed' | 'cancelled' = 'running';
  exitCode?: number;
  chunks: Array<{ sequence: number; stream: 'stdout' | 'stderr'; text: string; timestamp: number }> = [];
  earliest = 1;
  generation = 1;
  startError?: Error;
  handshake() { return advertisement(); }
  async startProcess() { if (this.startError) throw this.startError; this.starts += 1; this.state = 'running'; this.exitCode = undefined; this.chunks = []; this.earliest = 1; return this.snapshot(); }
  async readProcess(input: { after?: number; limit?: number } = {}) {
    const value = this.snapshot();
    return { ...value, chunks: value.chunks.filter(chunk => chunk.sequence > (input.after ?? 0)).slice(0, input.limit ?? 256) };
  }
  async writeProcessInput(request: any) { this.inputs.push(request.input); return { ...this.snapshot(), chunks: [] }; }
  async cancelProcess() { this.cancelled = true; this.state = 'cancelled'; return { ...this.snapshot(), chunks: [] }; }
  output(stream: 'stdout' | 'stderr', text: string) { this.chunks.push({ sequence: this.chunks.length + 1, stream, text, timestamp: 110 + this.chunks.length }); }
  dropBefore(sequence: number) { this.earliest = sequence; this.chunks = this.chunks.filter((chunk) => chunk.sequence >= sequence); }
  fail(exitCode: number) { this.state = 'failed'; this.exitCode = exitCode; }
  private snapshot() {
    return {
      processId: `provider-${this.starts || 1}`, generation: this.generation, revision: this.chunks.length + 1,
      state: this.state, startedAt: 100, ...(this.state === 'running' ? {} : { completedAt: 200 }),
      ...(this.exitCode === undefined ? {} : { exitCode: this.exitCode }), earliestSequence: this.earliest,
      nextSequence: this.chunks.length ? Math.max(...this.chunks.map((chunk) => chunk.sequence)) + 1 : this.earliest,
      chunks: [...this.chunks], ...(this.earliest > 1 ? { gap: { after: 0, earliestAvailable: this.earliest } } : {}),
      provenance: { source: 'terminal' as const, trust: 'untrusted' as const, commandId: 'provider' },
    };
  }
  async listDirectory(): Promise<any> { throw new Error('unused'); }
  async readText(): Promise<any> { throw new Error('unused'); }
  async writeText(): Promise<any> { throw new Error('unused'); }
  async replaceText(): Promise<any> { throw new Error('unused'); }
  async search(): Promise<any> { throw new Error('unused'); }
  async gitStatus(): Promise<any> { throw new Error('unused'); }
  async gitBranches(): Promise<any> { throw new Error('unused'); }
  async gitLog(): Promise<any> { throw new Error('unused'); }
  async gitDiff(): Promise<any> { throw new Error('unused'); }
  async gitMutate(): Promise<any> { throw new Error('unused'); }
  async runTerminal(): Promise<any> { throw new Error('unused'); }
  async describePreview(): Promise<any> { throw new Error('unused'); }
  async readArtifact(): Promise<any> { throw new Error('unused'); }
}

function domain(provider: WorkspaceCapabilityProvider, repository = new MemoryProcessOperationRepository()) {
  const boundary: WorkspaceProviderBoundary = {
    root: '/workspace', realRoot: '/workspace', deniedPaths: ['/workspace/.cortx'], network: { mode: 'deny' },
    environment: { allow: ['PATH'] },
  };
  return new ProcessDomainService({
    products: {
      async getProject() { return { projectId: 'project-1', profileId: 'profile-1', revision: 1, workspace: { canonicalPath: '/workspace' } }; },
      async getSession() { return { sessionId: 'session-1', projectId: 'project-1', profileId: 'profile-1', revision: 2 }; },
    } as any,
    operations: repository,
    profileId: 'profile-1',
    resolveWorkspace: async ({ actor, commandId, source }) => ({
      capabilities: {
        startProcess: (input: any, context: any) => provider.startProcess!({ ...input, ...context }),
        readProcess: (input: any, context: any) => provider.readProcess!({ ...input, ...context }),
        writeProcessInput: (input: any, context: any) => provider.writeProcessInput!({ ...input, ...context }),
        cancelProcess: (input: any, context: any) => provider.cancelProcess!({ ...input, ...context }),
      },
      context: { actor, commandId, boundary, provenance: { source, trust: 'untrusted' } },
      isolation: 'seatbelt',
    }),
    now: (() => { let now = 100; return () => ++now; })(),
  });
}

function actor(): PortableActorEnvelope {
  return {
    schemaVersion: 1, actorId: 'actor-1', principalId: 'principal-1', kind: 'human', authenticated: true,
    capabilities: ['workspace.read', 'process.spawn', 'process.signal'], delegationChain: [], executionProfile: 'standard',
  };
}

function command(useCaseId: string, commandId: string, input: Record<string, any>): PortableCommandEnvelope {
  return { kind: 'command', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, commandId, useCaseId,
    actor: { principalId: 'principal-1', delegationChain: [] }, scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1' }],
    expected: { kind: 'runtime-incarnation', value: 'runtime-u9' }, input };
}
function operationCommand(useCaseId: string, commandId: string, operationId: string, input: Record<string, any>) {
  return { ...command(useCaseId, commandId, input), scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1' }, { type: 'operation', id: operationId }] };
}
function operationQuery(useCaseId: string, operationId: string, input: Record<string, any>): PortableQueryEnvelope {
  return { kind: 'query', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, queryId: crypto.randomUUID(), useCaseId,
    actor: { principalId: 'principal-1', delegationChain: [] }, scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1' }, { type: 'operation', id: operationId }], input };
}
function advertisement() {
  return { providerId: 'fake', providerVersion: '1', protocolVersion: 2, compatibleSince: 1,
    capabilities: [{ id: 'terminal' as const, version: 2 }, { id: 'browser-preview' as const, version: 2 }],
    platform: { platform: 'darwin' as const, architecture: 'test', isolation: 'seatbelt' as const, available: true }, health: { state: 'healthy' as const } };
}
