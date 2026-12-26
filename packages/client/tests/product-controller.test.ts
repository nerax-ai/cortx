import { describe, expect, test } from 'bun:test';
import type {
  PortableCommandEnvelope,
  PortableProject,
  PortableProjectSession,
  PortableQueryEnvelope,
} from '@cortx-ai/sdk';
import {
  ProductController,
  ProductControllerError,
  type PortableStreamHandlers,
  type PortableTransport,
  type PortableTransportResult,
} from '../src/index';

describe('@cortx-ai/client ProductController', () => {
  test('background suspension retains the ready projection and refreshes without loading flicker', async () => {
    const project = fixtureProject();
    let opened = 0;
    let closed = 0;
    const controller = createController(fixtureTransport({ commands: [], queries: [], project, session: fixtureSession(project),
      onSubscribe: () => { opened++; }, onSubscriptionClose: () => { closed++; } }));
    await controller.start();
    const before = controller.getSnapshot();
    await controller.setLiveUpdates(false);
    expect(controller.getSnapshot()).toBe(before);
    expect(closed).toBe(1);
    const phases: string[] = [];
    const unsubscribe = controller.subscribe(() => phases.push(controller.getSnapshot().phase));
    await controller.setLiveUpdates(true);
    await controller.setLiveUpdates(true);
    expect(opened).toBe(2);
    expect(phases).not.toContain('loading');
    unsubscribe(); controller.close();
  });

  test('publishes immutable Project/Session snapshots and scopes revisioned commands to the Session identity', async () => {
    const commands: PortableCommandEnvelope[] = [];
    const queries: PortableQueryEnvelope[] = [];
    const project = fixtureProject();
    const session = fixtureSession(project);
    const controller = createController(fixtureTransport({ commands, queries, project, session }));

    const initial = controller.getSnapshot();
    expect(Object.isFrozen(initial)).toBe(true);
    expect(() => ((initial.projects as PortableProject[]).push(project))).toThrow();

    await controller.start();
    const loaded = controller.getSnapshot();
    expect(loaded).toMatchObject({
      phase: 'ready',
      projects: [{ projectId: project.projectId }],
      sessionsByProject: { [project.projectId]: [{ sessionId: session.sessionId }] },
    });
    expect(Object.isFrozen(loaded.sessionsByProject)).toBe(true);
    expect(Object.isFrozen(loaded.sessionsByProject[project.projectId])).toBe(true);
    expect(queries.map((query) => query.useCaseId)).toEqual(['uc.product.projection']);

    await controller.renameSession({ sessionId: session.sessionId, expectedRevision: 1, title: 'Renamed' });
    expect(commands.at(-1)).toMatchObject({
      commandId: 'command-1',
      useCaseId: 'uc.session.rename',
      scopes: [{ type: 'session', id: session.sessionId, revision: '1' }],
      expected: { kind: 'resource-revision', value: '1' },
      input: { title: 'Renamed' },
    });
    expect(controller.getSnapshot().sessionsByProject[project.projectId]?.[0]).toMatchObject({ title: 'Renamed', revision: 2 });

    await controller.trashSession({ sessionId: session.sessionId, expectedRevision: 2, processPolicy: 'detach' });
    expect(commands.at(-1)).toMatchObject({ useCaseId: 'uc.session.trash', input: { processPolicy: 'detach' } });

    await controller.createProject({ title: 'New Project', workspacePath: '/workspace/new' });
    expect(commands.at(-1)).toMatchObject({
      useCaseId: 'uc.project.create',
      scopes: [],
      expected: { kind: 'runtime-incarnation', value: 'runtime-1' },
      input: { title: 'New Project', workspacePath: '/workspace/new' },
    });
  });

  test('registers a Runtime Session without allocating a second product identity', async () => {
    const commands: PortableCommandEnvelope[] = [];
    const project = fixtureProject();
    const controller = createController(fixtureTransport({ commands, queries: [], project, session: fixtureSession(project) }));
    await controller.start();

    const registered = await controller.registerSession({
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      sessionId: 'session-runtime-2',
      title: 'Second conversation',
    });

    expect(registered.sessionId).toBe('session-runtime-2');
    expect(registered).not.toHaveProperty('taskId');
    expect(commands.at(-1)).toMatchObject({
      useCaseId: 'uc.session.register',
      scopes: [{ type: 'project', id: project.projectId, revision: '1' }],
      input: { projectId: project.projectId, sessionId: 'session-runtime-2', title: 'Second conversation' },
    });
  });

  test('forks and duplicates Sessions through revisioned canonical commands and upserts the returned Session', async () => {
    const commands: PortableCommandEnvelope[] = [];
    const project = fixtureProject();
    const source = fixtureSession(project);
    const controller = createController(fixtureTransport({ commands, queries: [], project, session: source }));
    await controller.start();

    const forked = await controller.forkSession({
      sessionId: source.sessionId,
      expectedRevision: source.revision,
      title: 'Forked Session',
    });
    const duplicated = await controller.duplicateSession({
      sessionId: source.sessionId,
      expectedRevision: source.revision,
      title: 'Duplicated Session',
    });

    expect(commands.slice(-2)).toMatchObject([
      {
        useCaseId: 'uc.session.fork',
        scopes: [{ type: 'session', id: source.sessionId, revision: '1' }],
        expected: { kind: 'resource-revision', value: '1' },
        input: { title: 'Forked Session' },
      },
      {
        useCaseId: 'uc.session.duplicate',
        scopes: [{ type: 'session', id: source.sessionId, revision: '1' }],
        expected: { kind: 'resource-revision', value: '1' },
        input: { title: 'Duplicated Session' },
      },
    ]);
    expect(forked.lineage).toEqual({ forkedFromSessionId: source.sessionId });
    expect(duplicated.lineage).toEqual({ duplicatedFromSessionId: source.sessionId });
    expect(controller.getSnapshot().sessionsByProject[project.projectId]?.map((session) => session.sessionId)).toEqual([
      source.sessionId,
      duplicated.sessionId,
      forked.sessionId,
    ]);
  });

  test('reuses a stable command ID after a lost response and preserves prior snapshots', async () => {
    const commands: PortableCommandEnvelope[] = [];
    const project = fixtureProject();
    const session = fixtureSession(project);
    let attempts = 0;
    const transport = fixtureTransport({
      commands,
      queries: [],
      project,
      session,
      commandOverride(envelope) {
        if (envelope.useCaseId === 'uc.session.archive' && attempts++ === 0) {
          return { ok: false, error: { kind: 'error', protocolVersion: 1, code: 'transport_lost', message: 'Response was lost', retryable: true } };
        }
        return { ok: true, value: { ...session, state: 'archived', revision: 2 } };
      },
    });
    const controller = createController(transport, sequence('stable'));
    await controller.start();
    const before = controller.getSnapshot();

    await expect(controller.archiveSession({ sessionId: session.sessionId, expectedRevision: 1 })).rejects.toBeInstanceOf(ProductControllerError);
    expect(controller.getSnapshot().error).toMatchObject({ code: 'transport_lost', retryable: true });
    expect(before.error).toBeNull();

    await controller.archiveSession({ sessionId: session.sessionId, expectedRevision: 1 });
    const archiveCommands = commands.filter((command) => command.useCaseId === 'uc.session.archive');
    expect(archiveCommands).toHaveLength(2);
    expect(archiveCommands[0]?.commandId).toBe(archiveCommands[1]?.commandId);
    expect(controller.getSnapshot().sessionsByProject[project.projectId]?.[0]).toMatchObject({ state: 'archived', revision: 2 });
  });

  test('removes Session metadata and clears active selection without a detach compatibility path', async () => {
    const commands: PortableCommandEnvelope[] = [];
    const project = fixtureProject();
    const session = fixtureSession(project);
    const controller = createController(fixtureTransport({ commands, queries: [], project, session }));
    await controller.start();
    controller.selectSession(session.sessionId);

    await controller.removeSession({ sessionId: session.sessionId, expectedRevision: session.revision });

    expect(commands.at(-1)).toMatchObject({
      useCaseId: 'uc.session.remove',
      scopes: [{ type: 'session', id: session.sessionId, revision: '1' }],
      input: {},
    });
    expect(controller.getSnapshot()).toMatchObject({ activeSessionId: null, sessionsByProject: { [project.projectId]: [] } });
  });

  test('normalizes query transport failures into typed controller errors', async () => {
    const project = fixtureProject();
    const transport = fixtureTransport({ commands: [], queries: [], project, session: fixtureSession(project) });
    transport.query = async () => { throw new Error('connection reset'); };
    const controller = createController(transport);

    const start = controller.start();
    await expect(start).rejects.toBeInstanceOf(ProductControllerError);
    await expect(start).rejects.toMatchObject({ error: { code: 'client_transport_error', retryable: true } });
    expect(controller.getSnapshot()).toMatchObject({ phase: 'failed', error: { code: 'client_transport_error', retryable: true } });
  });

  test('merges live Project Session commits only when aggregate revision advances', async () => {
    const project = fixtureProject();
    const session = fixtureSession(project);
    let handlers: PortableStreamHandlers | undefined;
    const controller = createController(fixtureTransport({
      commands: [], queries: [], project, session,
      onSubscribe(next) { handlers = next; },
    }));

    await controller.start();
    handlers!.onEvent(projectionCommit({ ...session, title: 'revision 3', revision: 3 }, 'cursor-3'));
    handlers!.onEvent(projectionCommit({ ...session, title: 'stale revision 2', revision: 2 }, 'cursor-2'));

    expect(controller.getSnapshot().sessionsByProject[project.projectId]?.[0]).toMatchObject({ title: 'revision 3', revision: 3 });
    controller.close();
  });

  test('stops and restarts the live product feed without closing the controller', async () => {
    const project = fixtureProject();
    let activeSubscriptions = 0;
    const controller = createController(fixtureTransport({
      commands: [], queries: [], project, session: fixtureSession(project),
      onSubscribe() { activeSubscriptions++; },
      onSubscriptionClose() { activeSubscriptions--; },
    }));

    await controller.start();
    expect(activeSubscriptions).toBe(1);
    controller.stop();
    expect(activeSubscriptions).toBe(0);
    expect(controller.getSnapshot().phase).toBe('idle');
    await controller.start();
    expect(activeSubscriptions).toBe(1);
    controller.close();
    expect(activeSubscriptions).toBe(0);
  });
});

function createController(transport: PortableTransport, createCommandId = sequence('command')) {
  return new ProductController({
    transport,
    actor: { principalId: 'principal-a', delegationChain: [] },
    runtimeIncarnation: 'runtime-1',
    createCommandId,
    createQueryId: sequence('query'),
  });
}

function fixtureTransport(options: {
  commands: PortableCommandEnvelope[];
  queries: PortableQueryEnvelope[];
  project: PortableProject;
  session: PortableProjectSession;
  commandOverride?(envelope: PortableCommandEnvelope): PortableTransportResult<unknown> | undefined;
  onSubscribe?(handlers: PortableStreamHandlers): void;
  onSubscriptionClose?(): void;
}): PortableTransport {
  return {
    async command<TOutput>(envelope) {
      options.commands.push(structuredClone(envelope));
      const overridden = options.commandOverride?.(envelope);
      if (overridden) return overridden as PortableTransportResult<TOutput>;
      if (envelope.useCaseId === 'uc.session.rename') return { ok: true, value: { ...options.session, title: 'Renamed', revision: 2 } as TOutput };
      if (envelope.useCaseId === 'uc.session.trash') return { ok: true, value: { ...options.session, title: 'Renamed', state: 'trashed', revision: 3 } as TOutput };
      if (envelope.useCaseId === 'uc.session.register') {
        return { ok: true, value: { ...options.session, sessionId: String(envelope.input.sessionId), title: String(envelope.input.title) } as TOutput };
      }
      if (envelope.useCaseId === 'uc.session.fork' || envelope.useCaseId === 'uc.session.duplicate') {
        const mode = envelope.useCaseId.endsWith('.fork') ? 'fork' : 'duplicate';
        return {
          ok: true,
          value: {
            ...options.session,
            sessionId: `session-${mode}`,
            title: String(envelope.input.title),
            lineage: mode === 'fork'
              ? { forkedFromSessionId: options.session.sessionId }
              : { duplicatedFromSessionId: options.session.sessionId },
          } as TOutput,
        };
      }
      if (envelope.useCaseId === 'uc.session.remove') return { ok: true, value: options.session as TOutput };
      if (envelope.useCaseId === 'uc.project.create') return { ok: true, value: { ...options.project, projectId: 'project-new', title: 'New Project' } as TOutput };
      throw new Error(`Unexpected command: ${envelope.useCaseId}`);
    },
    async query<TOutput>(envelope) {
      options.queries.push(structuredClone(envelope));
      if (envelope.useCaseId === 'uc.product.projection') {
        return { ok: true, value: { cursor: 'cursor-1', projects: [options.project], sessions: [options.session] } as TOutput };
      }
      if (envelope.useCaseId === 'uc.project.list') return { ok: true, value: [options.project] as TOutput };
      if (envelope.useCaseId === 'uc.session.list') return { ok: true, value: [options.session] as TOutput };
      throw new Error(`Unexpected query: ${envelope.useCaseId}`);
    },
    subscribe(_request, handlers) {
      options.onSubscribe?.(handlers);
      let closed = false;
      return {
        close() {
          if (closed) return;
          closed = true;
          options.onSubscriptionClose?.();
        },
        done: Promise.resolve(),
      };
    },
  };
}

function projectionCommit(session: PortableProjectSession, cursor: string) {
  return {
    type: 'projection-commit',
    cursor,
    commit: {
      globalCommitCursor: cursor,
      commitId: `session:${session.revision}`,
      aggregateType: 'project-session',
      aggregateId: session.sessionId,
      aggregateRevision: session.revision,
      factType: 'uc.session.rename',
      committedAt: session.updatedAt,
      payload: session,
    },
  } as never;
}

function fixtureProject(): PortableProject {
  return {
    schemaVersion: 2,
    projectId: 'project-1',
    profileId: 'profile-1',
    runtimeDomainId: 'runtime-1',
    ownerPrincipalId: 'principal-a',
    title: 'Project',
    workspace: { canonicalPath: '/workspace', trusted: true },
    defaults: {},
    pinned: false,
    state: 'active',
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function fixtureSession(project: PortableProject): PortableProjectSession {
  return {
    schemaVersion: 2,
    sessionId: 'session-1',
    projectId: project.projectId,
    profileId: project.profileId,
    ownerPrincipalId: project.ownerPrincipalId,
    title: 'Session',
    state: 'active',
    pinned: false,
    revision: 1,
    createdAt: 2,
    updatedAt: 2,
    lineage: {},
    effectiveConfiguration: {},
  };
}

function sequence(prefix: string): () => string {
  let value = 0;
  return () => `${prefix}-${++value}`;
}
