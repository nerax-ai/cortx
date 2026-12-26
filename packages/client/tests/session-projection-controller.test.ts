import { describe, expect, test } from 'bun:test';
import type { PortableProjectSession, PortableQueryEnvelope } from '@cortx-ai/sdk';
import {
  SessionProjectionController,
  type PortableStreamHandlers,
  type PortableTransport,
  type PortableTransportResult,
  type SessionProjectionBaseline,
} from '../src/index';

describe('@cortx-ai/client SessionProjectionController', () => {
  test('loads one Product Session and subscribes using the same Runtime Session identity', async () => {
    const queries: PortableQueryEnvelope[] = [];
    const subscriptions: Array<{ request: Parameters<PortableTransport['subscribe']>[0]; handlers: PortableStreamHandlers }> = [];
    const transport = projectionTransport([baseline(session(), summary(1), 'cursor-1')], queries, subscriptions);
    const controller = new SessionProjectionController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      sessionId: 'session-1',
      createQueryId: () => 'query-1',
    });

    await controller.start();

    expect(queries[0]).toMatchObject({
      queryId: 'query-1',
      useCaseId: 'uc.session.projection',
      scopes: [{ type: 'session', id: 'session-1' }],
      input: { sessionId: 'session-1' },
    });
    expect(subscriptions[0]?.request).toMatchObject({
      useCaseId: 'uc.session.feed',
      scopes: [{ type: 'session', id: 'session-1', revision: '1' }],
      cursor: 'cursor-1',
    });
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'live',
      cursor: 'cursor-1',
      session: { sessionId: 'session-1' },
      runtimeSession: { id: 'session-1', projectionAsOfSequence: 1 },
      error: null,
    });
    expect(Object.isFrozen(controller.getSnapshot())).toBe(true);
  });

  test('applies newer Product metadata and Runtime summaries while ignoring unrelated or stale commits', async () => {
    const subscriptions: Array<{ request: Parameters<PortableTransport['subscribe']>[0]; handlers: PortableStreamHandlers }> = [];
    const controller = new SessionProjectionController({
      transport: projectionTransport([baseline(session(), summary(1), 'cursor-1')], [], subscriptions),
      actor: { principalId: 'principal-a', delegationChain: [] },
      sessionId: 'session-1',
    });
    await controller.start();
    const handlers = subscriptions[0]!.handlers;

    handlers.onEvent(productCommit({ ...session(), title: 'Renamed', revision: 2, updatedAt: 3 }, 'cursor-2'));
    handlers.onEvent(productCommit({ ...session(), title: 'Stale' }, 'cursor-stale'));
    handlers.onEvent(runtimeCommit('session-other', summary(9), 'cursor-other'));
    handlers.onEvent(runtimeCommit('session-1', summary(3), 'cursor-3'));
    handlers.onEvent(runtimeCommit('session-1', summary(2), 'stale'));

    expect(controller.getSnapshot()).toMatchObject({
      phase: 'live',
      cursor: 'cursor-3',
      session: { title: 'Renamed', revision: 2 },
      runtimeSession: { projectionAsOfSequence: 3 },
    });

    handlers.onEvent(runtimeRemovalCommit('session-1', 'cursor-4'));
    expect(controller.getSnapshot()).toMatchObject({ cursor: 'cursor-4', runtimeSession: null });
    handlers.onEvent(productRemovalCommit('session-1', 'cursor-5'));
    expect(controller.getSnapshot()).toMatchObject({ cursor: 'cursor-5', session: null });
  });

  test('repairs from an authoritative baseline after feed reset and closes the previous subscription', async () => {
    const subscriptions: Array<{ request: Parameters<PortableTransport['subscribe']>[0]; handlers: PortableStreamHandlers; closed?: boolean }> = [];
    const values = [
      baseline(session(), summary(1), 'cursor-1'),
      baseline({ ...session(), title: 'Repaired', revision: 2 }, summary(4), 'cursor-4'),
    ];
    const transport: PortableTransport = {
      async command() { throw new Error('unused'); },
      async query<T>(): Promise<PortableTransportResult<T>> { return { ok: true, value: structuredClone(values.shift()!) as T }; },
      subscribe(request, handlers) {
        const subscription = { request, handlers, closed: false };
        subscriptions.push(subscription);
        return { close() { subscription.closed = true; }, done: Promise.resolve() };
      },
    };
    const controller = new SessionProjectionController({ transport, actor: { principalId: 'principal-a', delegationChain: [] }, sessionId: 'session-1' });

    await controller.start();
    subscriptions[0]!.handlers.onReset?.('cursor-expired');
    await waitFor(() => subscriptions.length === 2 && controller.getSnapshot().phase === 'live');

    subscriptions[0]!.handlers.onEvent(runtimeRemovalCommit('session-1', 'retired'));
    expect(subscriptions[0]!.closed).toBe(true);
    expect(subscriptions[1]!.request.cursor).toBe('cursor-4');
    expect(controller.getSnapshot()).toMatchObject({
      cursor: 'cursor-4',
      session: { title: 'Repaired', revision: 2 },
      runtimeSession: { projectionAsOfSequence: 4 },
    });
  });

  test('generation-fences a late repair response after close', async () => {
    let resolveRepair!: (value: PortableTransportResult<SessionProjectionBaseline>) => void;
    let calls = 0;
    let handlers: PortableStreamHandlers | undefined;
    const transport: PortableTransport = {
      async command() { throw new Error('unused'); },
      query<T>() {
        calls += 1;
        if (calls === 1) return Promise.resolve({ ok: true as const, value: baseline(session(), summary(1), 'cursor-1') as T });
        return new Promise((resolve) => { resolveRepair = resolve as typeof resolveRepair; });
      },
      subscribe(_request, next) { handlers = next; return { close() {}, done: Promise.resolve() }; },
    };
    const controller = new SessionProjectionController({ transport, actor: { principalId: 'principal-a', delegationChain: [] }, sessionId: 'session-1' });
    await controller.start();
    handlers!.onReset?.('cursor-expired');
    controller.close();
    resolveRepair({ ok: true, value: baseline({ ...session(), revision: 2 }, summary(2), 'cursor-2') });
    await Promise.resolve();
    expect(controller.getSnapshot().phase).toBe('closed');
  });
});

function projectionTransport(
  baselines: SessionProjectionBaseline[],
  queries: PortableQueryEnvelope[],
  subscriptions: Array<{ request: Parameters<PortableTransport['subscribe']>[0]; handlers: PortableStreamHandlers }>,
): PortableTransport {
  return {
    async command() { throw new Error('unused'); },
    async query<T>(envelope): Promise<PortableTransportResult<T>> {
      queries.push(structuredClone(envelope));
      return { ok: true, value: structuredClone(baselines.shift()!) as T };
    },
    subscribe(request, handlers) {
      subscriptions.push({ request, handlers });
      return { close() {}, done: Promise.resolve() };
    },
  };
}

function baseline(productSession: PortableProjectSession, runtimeSession: ReturnType<typeof summary>, cursor: string): SessionProjectionBaseline {
  return { cursor, session: productSession, runtimeSession };
}

function session(): PortableProjectSession {
  return {
    schemaVersion: 2,
    sessionId: 'session-1',
    projectId: 'project-1',
    profileId: 'profile-1',
    ownerPrincipalId: 'principal-a',
    title: 'Session',
    state: 'active',
    pinned: false,
    revision: 1,
    createdAt: 1,
    updatedAt: 2,
    lineage: {},
    effectiveConfiguration: {},
  };
}

function summary(sequence: number) {
  return {
    id: 'session-1',
    createdAt: 1,
    lastActivityAt: sequence,
    model: 'test',
    toolProfile: 'all',
    pluginGeneration: 'generation-1',
    runtimeIncarnation: 'runtime-1',
    projectionAsOfSequence: sequence,
    runPhase: 'idle' as const,
    sessionHealth: 'healthy' as const,
    resumable: false,
    acceptsPrompt: true,
    isRunning: false,
  };
}

function productCommit(productSession: PortableProjectSession, cursor: string) {
  return projectionCommit('project-session', productSession.sessionId, 'uc.session.rename', productSession, cursor);
}

function productRemovalCommit(sessionId: string, cursor: string) {
  return projectionCommit('project-session', sessionId, 'uc.session.remove', { sessionId }, cursor);
}

function runtimeCommit(sessionId: string, value: ReturnType<typeof summary>, cursor: string) {
  return projectionCommit('session', sessionId, 'session.updated', { type: 'updated', sessionId, summary: { ...value, id: sessionId } }, cursor);
}

function runtimeRemovalCommit(sessionId: string, cursor: string) {
  return projectionCommit('session', sessionId, 'session.removed', { type: 'removed', sessionId }, cursor);
}

function projectionCommit(aggregateType: string, aggregateId: string, factType: string, payload: unknown, cursor: string) {
  return { type: 'projection-commit', cursor, commit: { aggregateType, aggregateId, factType, payload } } as never;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('Timed out waiting for projection');
}
