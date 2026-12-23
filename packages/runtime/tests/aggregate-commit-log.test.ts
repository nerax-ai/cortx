import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AggregateCommitLog,
  FileAggregateCommitLogRepository,
  MemoryAggregateCommitLogRepository,
  MemoryProductDomainRepository,
  ProductDomainService,
  createActor,
  loadProductProjectionBaseline,
  loadSessionProjection,
  type AggregateCommitLogRepository,
  type AggregateCommitLogSnapshot,
  type ProductDomainRepository,
  type ProductDomainSnapshot,
} from '../src/index';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'cortx-aggregate-commit-log-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('AggregateCommitLog', () => {
  test('orders Project, Session and administration facts without a fake Session scope', () => {
    const log = new AggregateCommitLog(new MemoryAggregateCommitLogRepository());

    const project = log.commit({
      commitId: 'project:create',
      aggregateType: 'project',
      aggregateId: 'project-1',
      aggregateRevision: 1,
      factType: 'uc.project.create',
      principalId: 'principal-1',
      payload: { projectId: 'project-1' },
    });
    const session = log.commit({
      commitId: 'session:create',
      aggregateType: 'session',
      aggregateId: 'session-1',
      sessionSequence: 0,
      aggregateRevision: 1,
      factType: 'uc.session.create',
      principalId: 'principal-1',
      payload: { sessionId: 'session-1', projectId: 'project-1' },
    });
    const administration = log.commit({
      commitId: 'plugin:enable',
      aggregateType: 'administration',
      aggregateId: 'plugin-1',
      aggregateRevision: 3,
      factType: 'uc.plugin.enable',
      principalId: 'principal-1',
      payload: { pluginId: 'plugin-1' },
    });

    expect([project, session, administration].map((record) => record.globalCommitCursor)).toEqual([
      expect.stringMatching(/^global-commit:/),
      expect.stringMatching(/^global-commit:/),
      expect.stringMatching(/^global-commit:/),
    ]);
    expect(log.changesAfter(project.globalCommitCursor).map((record) => record.aggregateType)).toEqual([
      'session',
      'administration',
    ]);
    expect(log.changesAfter(log.initialCursor())).toEqual([project, session, administration]);
    expect([project, session, administration].every((record) => !('sessionId' in record))).toBe(true);
  });

  test('closes the baseline-to-subscribe window and publishes each matching fact once', () => {
    const log = new AggregateCommitLog(new MemoryAggregateCommitLogRepository());
    log.commit({
      commitId: 'session:first',
      aggregateType: 'session',
      aggregateId: 'session-1',
      sessionSequence: 0,
      factType: 'session.added',
      principalId: 'principal-1',
      payload: { id: 'session-1' },
    });
    const baseline = log.baseline();
    const second = log.commit({
      commitId: 'session:second',
      aggregateType: 'session',
      aggregateId: 'session-2',
      sessionSequence: 0,
      factType: 'session.added',
      principalId: 'principal-1',
      payload: { id: 'session-2' },
    });
    const received: string[] = [];
    const unsubscribe = log.subscribe(baseline.cursor, (record) => received.push(record.commitId));
    log.commit({
      commitId: 'session:third',
      aggregateType: 'session',
      aggregateId: 'session-3',
      sessionSequence: 0,
      factType: 'session.added',
      principalId: 'principal-1',
      payload: { id: 'session-3' },
    });

    expect(second.globalCommitCursor).not.toBe(baseline.cursor);
    expect(received).toEqual(['session:second', 'session:third']);
    unsubscribe();
  });

  test('persists opaque cursor generation and fails loud after retained replay expires', () => {
    const first = new AggregateCommitLog(new FileAggregateCommitLogRepository(tmpDir), { maxRecords: 2 });
    const initial = first.initialCursor();
    first.commit(fact('one', 1));
    const retainedBoundary = first.currentCursor();
    first.commit(fact('two', 2));
    first.commit(fact('three', 3));

    expect(() => first.changesAfter(initial)).toThrow(/expired/i);

    const second = new AggregateCommitLog(new FileAggregateCommitLogRepository(tmpDir), { maxRecords: 2 });
    expect(second.currentCursor()).toBe(first.currentCursor());
    expect(second.changesAfter(retainedBoundary).map((record) => record.commitId)).toEqual(['two', 'three']);
  });

  test('replays a lost Product mutation response by command id without duplicating the global fact', async () => {
    const log = new AggregateCommitLog(new MemoryAggregateCommitLogRepository());
    const service = new ProductDomainService(new MemoryProductDomainRepository(), {
      allowedWorkspaceRoots: [tmpDir],
      createId: () => 'project-1',
      now: () => 1,
      commitLog: log,
    });
    const input = {
      actor: createActor({
        actorId: 'human-1',
        kind: 'human',
        principalId: 'principal-1',
        authenticated: true,
        capabilities: [],
      }),
      commandId: 'project:create:stable',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-1',
      workspacePath: tmpDir,
      title: 'Cortx',
    };

    const first = await service.createProject(input);
    const retry = await service.createProject(input);

    expect(retry).toEqual(first);
    expect(log.records().filter((record) => record.commitId === 'product:project:create:stable')).toHaveLength(1);
  });

  test('never forgets a durable commit receipt after the replay window and former default receipt bound expire', () => {
    const repository = new InspectableAggregateCommitLogRepository();
    const firstLog = new AggregateCommitLog(repository, { maxRecords: 1 });
    const original = firstLog.commit(fact('original', 1));
    const originalReceipt = structuredClone(repository.snapshot!.receipts[0]!);

    repository.snapshot!.receipts = [
      originalReceipt,
      ...Array.from({ length: 19_999 }, (_, index) => ({
        ...structuredClone(originalReceipt),
        commitId: `seed:${index}`,
      })),
    ];

    const restarted = new AggregateCommitLog(repository, { maxRecords: 1 });
    restarted.commit(fact('newer', 2));

    expect(restarted.commit(fact('original', 1))).toEqual(original);
    expect(() => restarted.commit({
      ...fact('original', 1),
      payload: { sessionId: 'session-1', revision: 1, changed: true },
    })).toThrow(/already used with a different fact/i);
    expect(restarted.records().map((record) => record.commitId)).toEqual(['newer']);
  });

  test('establishes Product and Session baselines while unrelated global commits continue', async () => {
    const repository = new HookedProductDomainRepository();
    const log = new AggregateCommitLog(new MemoryAggregateCommitLogRepository());
    const service = new ProductDomainService(repository, {
      allowedWorkspaceRoots: [tmpDir],
      createId: (kind) => `${kind}-1`,
      now: () => 1,
      commitLog: log,
    });
    const actor = createActor({
      actorId: 'human-1',
      kind: 'human',
      principalId: 'principal-1',
      authenticated: true,
      capabilities: [],
    });
    const project = await service.createProject({
      actor,
      commandId: 'project:create',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-1',
      workspacePath: tmpDir,
      title: 'Cortx',
    });
    const session = await service.registerSession({
      actor,
      commandId: 'session:create',
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: {
        sessionId: 'session-1',
        ownerPrincipalId: actor.principalId,
        profileId: project.profileId,
        workingDirectory: tmpDir,
      },
      title: 'Session',
    });
    let unrelatedSequence = 0;
    repository.onLoad = () => {
      unrelatedSequence += 1;
      log.commit({
        commitId: `unrelated:${unrelatedSequence}`,
        aggregateType: 'session',
        aggregateId: 'unrelated-session',
        sessionSequence: unrelatedSequence,
        factType: 'session.updated',
        payload: { sequence: unrelatedSequence },
      });
    };

    const productBaseline = await loadProductProjectionBaseline(service, actor, 'profile-1');
    const sessionBaseline = await loadSessionProjection(service, actor, session.sessionId, () => ({
      cursor: log.currentCursor(),
      sessions: [],
    }));

    expect(productBaseline).toMatchObject({
      cursor: expect.stringMatching(/^global-commit:/),
      projects: [{ projectId: project.projectId }],
      sessions: [{ sessionId: session.sessionId }],
    });
    expect(sessionBaseline).toMatchObject({
      cursor: log.currentCursor(),
      session: { sessionId: session.sessionId },
    });
    expect(productBaseline.cursor).not.toBe(sessionBaseline.cursor);
    expect(unrelatedSequence).toBe(2);
  });

  test('recovers a durable Product outbox intent after aggregate persistence succeeds and commit append fails', async () => {
    const productRepository = new MemoryProductDomainRepository();
    const commitRepository = new FailOnceAggregateCommitLogRepository();
    const actor = createActor({
      actorId: 'human-1',
      kind: 'human',
      principalId: 'principal-1',
      authenticated: true,
      capabilities: [],
    });
    const input = {
      actor,
      commandId: 'project:recover',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-1',
      workspacePath: tmpDir,
      title: 'Recovered',
    };
    const failedService = new ProductDomainService(productRepository, {
      allowedWorkspaceRoots: [tmpDir],
      createId: () => 'project-recovered',
      now: () => 1,
      commitLog: new AggregateCommitLog(commitRepository),
    });
    commitRepository.failNextSave = true;

    await expect(failedService.createProject(input)).rejects.toThrow('injected aggregate commit failure');
    expect((await productRepository.load()).projects).toHaveLength(1);

    const recoveredLog = new AggregateCommitLog(commitRepository);
    const recoveredService = new ProductDomainService(productRepository, {
      allowedWorkspaceRoots: [tmpDir],
      createId: () => 'must-not-create-again',
      now: () => 2,
      commitLog: recoveredLog,
    });
    const baseline = await loadProductProjectionBaseline(recoveredService, actor, 'profile-1');
    expect(recoveredLog.records().filter((record) => record.commitId === 'product:project:recover')).toHaveLength(1);
    const retry = await recoveredService.createProject(input);

    expect(baseline.projects).toEqual([retry]);
    expect(recoveredLog.records().filter((record) => record.commitId === 'product:project:recover')).toHaveLength(1);
    expect((await productRepository.load()).pendingCommits).toEqual([]);
  });
});

class InspectableAggregateCommitLogRepository implements AggregateCommitLogRepository {
  snapshot?: AggregateCommitLogSnapshot;

  load(): AggregateCommitLogSnapshot | undefined {
    return this.snapshot ? structuredClone(this.snapshot) : undefined;
  }

  save(snapshot: AggregateCommitLogSnapshot): void {
    this.snapshot = structuredClone(snapshot);
  }
}

class HookedProductDomainRepository implements ProductDomainRepository {
  readonly #repository = new MemoryProductDomainRepository();
  onLoad?: () => void;

  async load(): Promise<ProductDomainSnapshot> {
    const snapshot = await this.#repository.load();
    this.onLoad?.();
    return snapshot;
  }

  compareAndSwap(expectedGeneration: number, next: ProductDomainSnapshot): Promise<boolean> {
    return this.#repository.compareAndSwap(expectedGeneration, next);
  }
}

class FailOnceAggregateCommitLogRepository implements AggregateCommitLogRepository {
  snapshot?: AggregateCommitLogSnapshot;
  failNextSave = false;

  load(): AggregateCommitLogSnapshot | undefined {
    return this.snapshot ? structuredClone(this.snapshot) : undefined;
  }

  save(snapshot: AggregateCommitLogSnapshot): void {
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error('injected aggregate commit failure');
    }
    this.snapshot = structuredClone(snapshot);
  }
}

function fact(commitId: string, aggregateRevision: number) {
  return {
    commitId,
    aggregateType: 'session',
    aggregateId: 'session-1',
    sessionSequence: aggregateRevision,
    aggregateRevision,
    factType: 'session.updated',
    principalId: 'principal-1',
    payload: { sessionId: 'session-1', revision: aggregateRevision },
  } as const;
}

test('compacts receipts, recovers a torn journal tail and preserves old identity across checkpoints', () => {
  const repository = new FileAggregateCommitLogRepository(tmpDir);
  const log = new AggregateCommitLog(repository, { maxRecords: 2 });
  const first = log.commit({ ...fact('first', 1), payload: { marker: 'expired-payload' } });
  for (let i = 2; i <= 302; i++) log.commit(fact(`c:${i}`, i));
  const snapshot = repository.load()!;
  expect(snapshot.records.length).toBe(2);
  expect(JSON.stringify(snapshot)).not.toContain('expired-payload');
  expect(snapshot.receipts.length).toBe(302);
  appendFileSync(join(tmpDir, 'commit-log', 'events.ndjson'), '{"position":303');
  const second = new AggregateCommitLog(new FileAggregateCommitLogRepository(tmpDir), { maxRecords: 2 });
  expect(second.commit({ ...fact('first', 1), payload: first.payload })).toEqual(first);
  expect(() => second.commit(fact('first', 1))).toThrow(/different fact/i);
  expect(second.currentCursor()).toBe(log.currentCursor());
  second.commit(fact('new', 303));
  const third = new AggregateCommitLog(new FileAggregateCommitLogRepository(tmpDir), { maxRecords: 2 });
  expect(third.records().map(r => r.commitId)).toEqual(['c:302', 'new']);
});

test('v1 full receipts migrate without losing cursor or replay protection; damaged complete lines fail closed', () => {
  const memory = new MemoryAggregateCommitLogRepository();
  const log = new AggregateCommitLog(memory);
  const first = log.commit(fact('legacy', 1));
  const snapshot = memory.load()!;
  const path = join(tmpDir, 'commit-log');
  mkdirSync(path);
  writeFileSync(join(path, 'state.json'), JSON.stringify({ ...snapshot, schemaVersion: 1,
    receipts: [{ commitId: 'legacy', fingerprint: snapshot.records[0]!.fingerprint, record: snapshot.records[0] }] }));
  const migrated = new AggregateCommitLog(new FileAggregateCommitLogRepository(tmpDir), { maxRecords: 1 });
  migrated.commit(fact('second', 2));
  migrated.commit(fact('third', 3));
  const restored = new AggregateCommitLog(new FileAggregateCommitLogRepository(tmpDir));
  expect(restored.commit(fact('legacy', 1))).toEqual(first);
  expect(restored.currentCursor()).toBe(migrated.currentCursor());
  appendFileSync(join(path, 'events.ndjson'), 'damaged\n');
  expect(() => new FileAggregateCommitLogRepository(tmpDir).load()).toThrow(/Corrupt/);
});
