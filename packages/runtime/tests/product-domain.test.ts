import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { PortableActorEnvelope } from '@cortx-ai/sdk';
import {
  FileProductDomainRepository,
  MemoryProductDomainRepository,
  ProductDomainError,
  ProductDomainService,
} from '../src/index';

const owner: PortableActorEnvelope = {
  principalId: 'principal-a',
  actorId: 'human-a',
  kind: 'human',
  delegationChain: [],
};

describe('Project and Session product identity', () => {
  let root = '';
  let workspace = '';

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cortx-product-'));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test('keeps Project lifecycle revisioned, immutable and command-idempotent', async () => {
    const service = createService(new MemoryProductDomainRepository());
    const input = {
      actor: owner,
      commandId: 'project-create',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-domain-1',
      workspacePath: workspace,
      title: 'Cortx',
    } as const;

    const created = await service.createProject(input);
    expect(await service.createProject(input)).toEqual(created);
    const renamed = await service.renameProject({ actor: owner, commandId: 'project-rename', projectId: created.projectId, expectedRevision: 1, title: 'Cortx Next' });
    const pinned = await service.setProjectPinned({ actor: owner, commandId: 'project-pin', projectId: created.projectId, expectedRevision: 2, pinned: true });
    const archived = await service.archiveProject({ actor: owner, commandId: 'project-archive', projectId: created.projectId, expectedRevision: 3 });
    const restored = await service.restoreProject({ actor: owner, commandId: 'project-restore', projectId: created.projectId, expectedRevision: 4 });
    const trashed = await service.trashProject({ actor: owner, commandId: 'project-trash', projectId: created.projectId, expectedRevision: 5 });

    expect(created).toMatchObject({ schemaVersion: 2, revision: 1, title: 'Cortx' });
    expect(renamed).toMatchObject({ revision: 2, title: 'Cortx Next' });
    expect(pinned).toMatchObject({ revision: 3, pinned: true });
    expect(archived).toMatchObject({ revision: 4, state: 'archived' });
    expect(restored).toMatchObject({ revision: 5, state: 'active' });
    expect(trashed).toMatchObject({ revision: 6, state: 'trashed' });
    expect(created.title).toBe('Cortx');
  });

  test('uses the Runtime Session id as the only product identity', async () => {
    const service = createService(new MemoryProductDomainRepository());
    const project = await createProject(service);
    const registered = await service.registerSession({
      actor: owner,
      commandId: 'session-register',
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: runtimeSession('sess-runtime-1'),
      title: 'Review current changes',
      overrides: { tools: ['workspace.read'] },
    });

    expect(registered).toMatchObject({
      schemaVersion: 2,
      sessionId: 'sess-runtime-1',
      projectId: project.projectId,
      title: 'Review current changes',
      effectiveConfiguration: { sessionOverrides: { tools: ['workspace.read'] } },
    });
    expect(registered).not.toHaveProperty('taskId');
    expect(registered).not.toHaveProperty('sessionIds');
    expect(registered).not.toHaveProperty('currentSessionId');

    const renamed = await service.renameSession({ actor: owner, commandId: 'session-rename', sessionId: registered.sessionId, expectedRevision: 1, title: 'Renamed Session' });
    const pinned = await service.setSessionPinned({ actor: owner, commandId: 'session-pin', sessionId: registered.sessionId, expectedRevision: 2, pinned: true });
    const archived = await service.archiveSession({ actor: owner, commandId: 'session-archive', sessionId: registered.sessionId, expectedRevision: 3 });
    const restored = await service.restoreSession({ actor: owner, commandId: 'session-restore', sessionId: registered.sessionId, expectedRevision: 4 });
    const trashed = await service.trashSession({ actor: owner, commandId: 'session-trash', sessionId: registered.sessionId, expectedRevision: 5 });
    const removed = await service.removeSession({ actor: owner, commandId: 'session-remove', sessionId: registered.sessionId, expectedRevision: 6 });

    expect(renamed).toMatchObject({ revision: 2, title: 'Renamed Session' });
    expect(pinned).toMatchObject({ revision: 3, pinned: true });
    expect(archived).toMatchObject({ revision: 4, state: 'archived' });
    expect(restored).toMatchObject({ revision: 5, state: 'active' });
    expect(trashed).toMatchObject({ revision: 6, state: 'trashed' });
    expect(removed).toMatchObject({ sessionId: 'sess-runtime-1', revision: 7 });
    expect(await service.listSessions(project.projectId, owner)).toEqual([]);
  });

  test('registers duplicated and forked Runtime Sessions as direct Project children with explicit lineage', async () => {
    const service = createService(new MemoryProductDomainRepository());
    const project = await createProject(service);
    const source = await service.registerSession({
      actor: owner,
      commandId: 'session-register-source',
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: runtimeSession('session-source'),
      title: 'Source Session',
      overrides: { model: 'test-model' },
    });

    const duplicated = await service.duplicateSession({
      actor: owner,
      commandId: 'session-duplicate',
      sourceSessionId: source.sessionId,
      expectedSourceRevision: source.revision,
      session: runtimeSession('session-duplicated'),
      title: 'Source Session copy',
    });
    const forked = await service.forkSession({
      actor: owner,
      commandId: 'session-fork',
      sourceSessionId: source.sessionId,
      expectedSourceRevision: source.revision,
      session: runtimeSession('session-forked'),
      title: 'Source Session fork',
    });

    expect(duplicated).toMatchObject({
      sessionId: 'session-duplicated',
      projectId: project.projectId,
      lineage: { duplicatedFromSessionId: source.sessionId },
      effectiveConfiguration: source.effectiveConfiguration,
    });
    expect(forked).toMatchObject({
      sessionId: 'session-forked',
      projectId: project.projectId,
      lineage: { forkedFromSessionId: source.sessionId },
      effectiveConfiguration: source.effectiveConfiguration,
    });
    expect(await service.duplicateSession({
      actor: owner,
      commandId: 'session-duplicate',
      sourceSessionId: source.sessionId,
      expectedSourceRevision: source.revision,
      session: runtimeSession('session-duplicated'),
      title: 'Source Session copy',
    })).toEqual(duplicated);
  });

  test('reopens file-backed product state with durable command receipts', async () => {
    const input = {
      actor: owner,
      commandId: 'durable-project-create',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-domain-1',
      workspacePath: workspace,
      title: 'Durable Cortx',
    } as const;
    const first = createService(new FileProductDomainRepository(root));
    const created = await first.createProject(input);

    const reopened = createService(new FileProductDomainRepository(root), 500, 100);
    expect(await reopened.createProject(input)).toEqual(created);
    expect(await reopened.getProject(created.projectId, owner)).toEqual(created);
  });

  test('migrates one legacy Task with eight Runtime Sessions into eight independent product Session records', async () => {
    const stateDirectory = join(root, 'product-domain');
    const runtimeDirectory = join(root, 'runtime', 'sessions', 'sess-8');
    await mkdir(stateDirectory);
    await mkdir(runtimeDirectory, { recursive: true });
    await writeFile(join(runtimeDirectory, 'events.jsonl'), '{"sequence":1}\n');
    const sessionIds = Array.from({ length: 8 }, (_, index) => `sess-${index + 1}`);
    await writeFile(join(stateDirectory, 'state.json'), JSON.stringify({
      schemaVersion: 2,
      generation: 9,
      projects: [{
        schemaVersion: 1,
        projectId: 'project-legacy',
        profileId: 'profile-1',
        runtimeDomainId: 'runtime-domain-1',
        ownerPrincipalId: owner.principalId,
        title: 'Legacy Project',
        workspace: { canonicalPath: workspace, trusted: true },
        defaults: {},
        pinned: false,
        state: 'active',
        revision: 1,
        createdAt: 1,
        updatedAt: 2,
      }],
      tasks: [{
        schemaVersion: 1,
        taskId: 'task-legacy',
        projectId: 'project-legacy',
        profileId: 'profile-1',
        ownerPrincipalId: owner.principalId,
        title: 'U4 browser smoke',
        state: 'active',
        pinned: true,
        revision: 7,
        createdAt: 10,
        updatedAt: 20,
        lineage: {},
        sessionIds,
        currentSessionId: 'sess-8',
        effectiveConfiguration: { projectDefaults: { model: 'test' }, taskOverrides: { skills: ['review'] } },
      }],
      commands: [{ commandId: 'legacy-command' }],
      pendingCommits: [{ commitId: 'legacy-commit' }],
    }));

    const migrated = await new FileProductDomainRepository(root).load();

    expect(migrated).toMatchObject({ schemaVersion: 4, generation: 9, commands: [], pendingCommits: [] });
    expect(migrated.sessions).toHaveLength(8);
    expect(migrated.sessions.map((session) => session.sessionId)).toEqual(sessionIds);
    expect(new Set(migrated.sessions.map((session) => session.sessionId)).size).toBe(8);
    expect(migrated.sessions.find((session) => session.sessionId === 'sess-8')).toMatchObject({
      title: 'U4 browser smoke',
      pinned: true,
      effectiveConfiguration: { projectDefaults: { model: 'test' }, sessionOverrides: { skills: ['review'] } },
    });
    expect(migrated.sessions.find((session) => session.sessionId === 'sess-1')).toMatchObject({
      title: 'U4 browser smoke · 1',
      pinned: false,
    });
    for (const session of migrated.sessions) {
      expect(session).not.toHaveProperty('taskId');
      expect(session).not.toHaveProperty('sessionIds');
      expect(session).not.toHaveProperty('currentSessionId');
    }
    expect(await readFile(join(runtimeDirectory, 'events.jsonl'), 'utf8')).toBe('{"sequence":1}\n');
  });

  test('rejects workspace paths outside trusted roots', async () => {
    const service = new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [workspace] });
    await expect(service.createProject({
      actor: owner,
      commandId: 'outside-root',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-domain-1',
      workspacePath: root,
      title: 'Outside',
    })).rejects.toBeInstanceOf(ProductDomainError);
  });

  function createService(repository: MemoryProductDomainRepository | FileProductDomainRepository, clockStart = 100, idStart = 1) {
    return new ProductDomainService(repository, {
      allowedWorkspaceRoots: [root],
      now: sequenceClock(clockStart),
      createId: sequenceIds(idStart),
    });
  }

  async function createProject(service: ProductDomainService) {
    return service.createProject({
      actor: owner,
      commandId: 'project-create',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-domain-1',
      workspacePath: workspace,
      title: 'Cortx',
    });
  }

  function runtimeSession(sessionId: string) {
    return { sessionId, ownerPrincipalId: owner.principalId, profileId: 'profile-1', workingDirectory: workspace };
  }
});

function sequenceClock(start = 100): () => number {
  let value = start;
  return () => value++;
}

function sequenceIds(start = 1): (kind: 'project') => string {
  let value = start;
  return (kind) => `${kind}-${value++}`;
}
