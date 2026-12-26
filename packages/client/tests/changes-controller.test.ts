import { describe, expect, test } from 'bun:test';
import { ChangesController, type PortableTransport, type PortableTransportResult } from '../src/index';
import type { PortableCommandEnvelope, PortableQueryEnvelope } from '@cortx-ai/sdk';

describe('@cortx-ai/client ChangesController', () => {
  test('errors retain their owning surface and clearing removes that ownership', async () => {
    const transport = new MemoryChangesTransport();
    transport.query = transport.command = async () => { throw new Error('failed'); };
    const controller = new ChangesController({ transport, actor: { principalId: 'owner', delegationChain: [] }, runtimeIncarnation: 'runtime' });
    const scope = { projectId: 'project-1', sessionId: 'session-1' };
    await expect(controller.loadReview(scope)).rejects.toThrow('failed');
    expect(controller.getSnapshot().errorSource).toBe('review');
    await expect(controller.approveProposal({ ...scope, proposalId: 'p', expectedActionHash: 'h' })).rejects.toThrow('failed');
    expect(controller.getSnapshot().errorSource).toBe('review');
    await expect(controller.loadChanges(scope)).rejects.toThrow('failed');
    expect(controller.getSnapshot().errorSource).toBe('changes');
    await expect(controller.commit({ ...scope, expectedRevision: 'r', message: 'm' })).rejects.toThrow('failed');
    expect(controller.getSnapshot().errorSource).toBe('changes');
    controller.clearError();
    expect(controller.getSnapshot()).toMatchObject({ error: null, errorSource: null });
  });
  test('selection clears old data and prevents stale commands without cancelling accepted work', async () => {
    const transport = new MemoryChangesTransport();
    const gate = Promise.withResolvers<PortableTransportResult<unknown>>();
    transport.command = <T>(envelope: PortableCommandEnvelope) => { transport.envelopes.push(envelope); return gate.promise as Promise<PortableTransportResult<T>>; };
    const controller = new ChangesController({ transport, actor: { principalId: 'owner', delegationChain: [] }, runtimeIncarnation: 'runtime' });
    await controller.loadReview({ projectId: 'project-1', sessionId: 'session-1' });
    const pending = controller.approveProposal({ projectId: 'project-1', sessionId: 'session-1', proposalId: 'p', expectedActionHash: 'hash' });
    controller.selectWorkspace(null);
    const home = controller.getSnapshot();
    expect(home).toMatchObject({ phase: 'idle', review: null, changes: null, error: null });
    await expect(controller.approveProposal({ projectId: 'project-1', sessionId: 'session-1', proposalId: 'p', expectedActionHash: 'hash' })).rejects.toThrow('Workspace selection changed');
    gate.resolve({ ok: true, value: { receiptId: 'receipt' } });
    expect(await pending).toMatchObject({ receiptId: 'receipt' });
    expect(controller.getSnapshot()).toBe(home);
    expect(transport.envelopes.filter(envelope => envelope.kind === 'command')).toHaveLength(1);
  });

  test('a slower same-session refresh cannot replace its more recent Review', async () => {
    const gates = [Promise.withResolvers<PortableTransportResult<unknown>>(), Promise.withResolvers<PortableTransportResult<unknown>>()];
    let index = 0;
    const transport = new MemoryChangesTransport();
    transport.query = <T>() => gates[index++]!.promise as Promise<PortableTransportResult<T>>;
    const controller = new ChangesController({ transport, actor: { principalId: 'owner', delegationChain: [] }, runtimeIncarnation: 'runtime' });
    const first = controller.loadReview({ projectId: 'project-1', sessionId: 'session-1' });
    const second = controller.loadReview({ projectId: 'project-1', sessionId: 'session-1' });
    gates[1]!.resolve({ ok: true, value: { ...review(), revision: 'newest' } }); await second;
    gates[0]!.resolve({ ok: true, value: { ...review(), revision: 'old' } }); await first;
    expect(controller.getSnapshot().review?.revision).toBe('newest');
  });

  test('late Review responses cannot overwrite a newly selected session', async () => {
    const a = Promise.withResolvers<PortableTransportResult<unknown>>();
    const b = Promise.withResolvers<PortableTransportResult<unknown>>();
    const transport = new MemoryChangesTransport();
    transport.query = <T>(envelope: PortableQueryEnvelope) => (envelope.scopes.some(scope => scope.id === 'session-1') ? a.promise : b.promise) as Promise<PortableTransportResult<T>>;
    const controller = new ChangesController({ transport, actor: { principalId: 'owner', delegationChain: [] }, runtimeIncarnation: 'runtime' });
    const first = controller.loadReview({ projectId: 'project-1', sessionId: 'session-1' });
    const second = controller.loadReview({ projectId: 'project-1', sessionId: 'session-2' });
    b.resolve({ ok: true, value: { ...review(), revision: 'session-2' } });
    await second;
    a.resolve({ ok: true, value: { ...review(), revision: 'session-1' } });
    await first;
    expect(controller.getSnapshot().review?.revision).toBe('session-2');
  });

  test('latest Review refresh wins, and closing prevents late error publication', async () => {
    const gates = [Promise.withResolvers<PortableTransportResult<unknown>>(), Promise.withResolvers<PortableTransportResult<unknown>>()];
    const transport = new MemoryChangesTransport();
    let index = 0;
    transport.query = <T>() => gates[index++]!.promise as Promise<PortableTransportResult<T>>;
    const controller = new ChangesController({ transport, actor: { principalId: 'owner', delegationChain: [] }, runtimeIncarnation: 'runtime' });
    const first = controller.loadReview({ projectId: 'project-1', sessionId: 'session-1' });
    const second = controller.loadReview({ projectId: 'project-1', sessionId: 'session-1' });
    gates[1]!.resolve({ ok: true, value: { ...review(), revision: 'newest' } });
    await second;
    controller.close();
    const closed = controller.getSnapshot();
    gates[0]!.resolve({ ok: false, error: { kind: 'error', protocolVersion: 1, code: 'old_failure', message: 'old', retryable: false } });
    await expect(first).rejects.toMatchObject({ code: 'old_failure' });
    expect(controller.getSnapshot()).toBe(closed);
    expect(closed.review?.revision).toBe('newest');
  });

  test('projects typed Changes and Review queries and Git mutations without owning domain state', async () => {
    const transport = new MemoryChangesTransport();
    const controller = new ChangesController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'runtime-u8',
      createCommandId: sequence('command'),
      createQueryId: sequence('query'),
    });

    await controller.loadChanges({ projectId: 'project-1', sessionId: 'session-1', scope: 'turn', turnId: '7' });
    await controller.loadReview({ projectId: 'project-1', sessionId: 'session-1', scope: 'session' });
    await controller.stage({ projectId: 'project-1', sessionId: 'session-1', expectedRevision: 'revision-1', paths: ['src/a.ts'] });
    await controller.approveProposal({ projectId: 'project-1', sessionId: 'session-1', proposalId: 'proposal-1', expectedActionHash: 'sha256:one' });

    expect(transport.envelopes.map((envelope) => envelope.useCaseId)).toEqual([
      'uc.changes.diff', 'uc.review.summary', 'uc.git.stage', 'uc.git.proposal.approve',
    ]);
    expect(transport.envelopes[0]).toMatchObject({
      input: { scope: { kind: 'turn', turnId: '7', sessionId: 'session-1' } },
      scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1' }],
    });
    for (const envelope of transport.envelopes.filter((candidate) => candidate.kind === 'command')) {
      expect(envelope.expected).toEqual({ kind: 'runtime-incarnation', value: 'runtime-u8' });
    }
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      changes: { revision: 'revision-1', files: [{ path: 'src/a.ts' }] },
      review: { completion: { state: 'complete' } },
      lastMutation: { action: 'stage', revision: 'revision-2' },
      error: null,
    });
    expect(Object.isFrozen(controller.getSnapshot())).toBe(true);
  });
});

class MemoryChangesTransport implements PortableTransport {
  readonly envelopes: Array<PortableQueryEnvelope | PortableCommandEnvelope> = [];
  async query<TOutput>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<TOutput>> {
    this.envelopes.push(structuredClone(envelope));
    const output = envelope.useCaseId === 'uc.review.summary' ? review() : changes();
    return { ok: true, value: output as TOutput };
  }
  async command<TOutput>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<TOutput>> {
    this.envelopes.push(structuredClone(envelope));
    const output = envelope.useCaseId === 'uc.git.proposal.approve'
      ? { receiptId: 'receipt-1', proposalId: 'proposal-1', actionHash: 'sha256:one', executedAt: 1, result: { data: {}, resources: [] } }
      : { schemaVersion: 1, action: 'stage', revision: 'revision-2', resources: [], audit: { commandId: envelope.commandId, actorId: 'actor', principalId: 'principal-a', source: 'web', executedAt: 1 }, provenance: { projectId: 'project-1', sessionId: 'session-1' } };
    return { ok: true, value: output as TOutput };
  }
  subscribe() { return { close() {}, done: Promise.resolve() }; }
}

function changes() {
  return {
    schemaVersion: 1, scope: { kind: 'turn', projectId: 'project-1', sessionId: 'session-1', turnId: '7' },
    revision: 'revision-1', generatedAt: 1,
    branch: { head: 'main', ahead: 0, behind: 0, detached: false }, branches: [], commits: [],
    files: [{ path: 'src/a.ts', status: 'modified', staged: false, unstaged: true, additions: 1, deletions: 0, binary: false, hunks: [], sources: [], resource: { type: 'workspace-diff', id: 'diff-1', revision: 'revision-1' }, trust: 'untrusted' }],
    stats: { files: 1, additions: 1, deletions: 0, staged: 0, unstaged: 1 },
    workspace: { effectiveWorkspace: '/workspace', deniedPaths: ['.cortx'], permissionBoundary: 'workspace-only', gitIsolation: 'restricted-worker' }, trust: 'untrusted',
  };
}

function review() {
  const value = changes();
  return { ...value, tests: [], warnings: [], approvals: [], artifacts: [], completion: { state: 'complete', summary: 'done' }, evidence: [] };
}

function sequence(prefix: string) {
  let value = 0;
  return () => `${prefix}-${++value}`;
}
