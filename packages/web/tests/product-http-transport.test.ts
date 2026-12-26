import { describe, expect, test } from 'bun:test';
import { ProductController } from '@cortx-ai/client';
import type { PortableProject, PortableProjectSession } from '@cortx-ai/sdk';
import { HttpProductTransport } from '@cortx-ai/client';

describe('HttpProductTransport', () => {
  test('projects ProductController commands and queries onto authenticated Product routes', async () => {
    const calls: Array<{ path: string; init: RequestInit; body?: Record<string, unknown> }> = [];
    const project = portableProject('project-1', 1);
    const session = portableSession('session-1', project.projectId, 1);
    const request = async (path: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ path, init, body });
      if (path === '/product/projection' && !init.method) {
        return json({ projection: { cursor: 'cursor-0', projects: [], sessions: [] } });
      }
      if (path === '/product/feed?after=cursor-0' && !init.method) {
        return eventStream([{ type: 'replay-complete', cursor: 'cursor-0' }]);
      }
      if (path === '/projects' && init.method === 'POST') return json({ project }, 201);
      if (path === '/projects/project-1/sessions' && init.method === 'POST') return json({ session }, 201);
      if (path === '/product/sessions/session-1/fork' && init.method === 'POST') {
        return json({ session: { ...session, sessionId: 'session-fork', lineage: { forkedFromSessionId: session.sessionId } } }, 201);
      }
      if (path === '/product/sessions/session-1/duplicate' && init.method === 'POST') {
        return json({ session: { ...session, sessionId: 'session-copy', lineage: { duplicatedFromSessionId: session.sessionId } } }, 201);
      }
      throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${path}`);
    };
    const controller = new ProductController({
      transport: new HttpProductTransport({ apiKey: 'key', baseUrl: 'https://cortx.test', request }),
      actor: { principalId: 'web-principal', delegationChain: [] },
      runtimeIncarnation: 'runtime-1',
      createCommandId: (() => {
        let value = 0;
        return () => `command-${++value}`;
      })(),
    });

    await controller.start();
    const createdProject = await controller.createProject({ title: 'Cortx', workspacePath: '/work/cortx' });
    await controller.registerSession({
      projectId: createdProject.projectId,
      expectedProjectRevision: createdProject.revision,
      sessionId: 'session-1',
      title: 'U4c',
    });
    await controller.forkSession({ sessionId: 'session-1', expectedRevision: 1, title: 'Fork' });
    await controller.duplicateSession({ sessionId: 'session-1', expectedRevision: 1, title: 'Copy' });

    expect(calls.map((call) => `${call.init.method ?? 'GET'} ${call.path}`)).toEqual([
      'GET /product/projection',
      'GET /product/feed?after=cursor-0',
      'POST /projects',
      'POST /projects/project-1/sessions',
      'POST /product/sessions/session-1/fork',
      'POST /product/sessions/session-1/duplicate',
    ]);
    expect(calls[2]?.body).toEqual({
      commandId: 'command-1',
      title: 'Cortx',
      workspacePath: '/work/cortx',
    });
    expect(calls[3]?.body).toEqual({
      commandId: 'command-2',
      expectedProjectRevision: 1,
      projectId: 'project-1',
      sessionId: 'session-1',
      title: 'U4c',
    });
    expect(calls[4]?.body).toEqual({ commandId: 'command-3', expectedRevision: 1, title: 'Fork' });
    expect(calls[5]?.body).toEqual({ commandId: 'command-4', expectedRevision: 1, title: 'Copy' });
    controller.close();
  });

  test('preserves typed Server errors for ProductController retry semantics', async () => {
    const transport = new HttpProductTransport({
      apiKey: '', baseUrl: '',
      request: async () => json({
        error: {
          kind: 'error',
          protocolVersion: 1,
          code: 'revision_conflict',
          message: 'stale revision',
          retryable: true,
        },
      }, 409),
    });
    const result = await transport.command<PortableProjectSession>({
      kind: 'command',
      protocolVersion: 1,
      commandId: 'retry-me',
      useCaseId: 'uc.session.rename',
      actor: { principalId: 'web-principal', delegationChain: [] },
      scopes: [{ type: 'session', id: 'session-1', revision: '1' }],
      expected: { kind: 'resource-revision', value: '1' },
      input: { title: 'Next title' },
    });

    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'error',
        protocolVersion: 1,
        code: 'revision_conflict',
        message: 'stale revision',
        retryable: true,
      },
    });
  });

  test('streams projection commits and surfaces explicit reset cursors', async () => {
    const paths: string[] = [];
    const transport = new HttpProductTransport({
      apiKey: 'key', baseUrl: 'https://cortx.test',
      request: async (path) => {
        paths.push(path);
        return eventStream([
          {
            type: 'projection-commit',
            cursor: 'cursor-2',
            commit: {
              globalCommitCursor: 'cursor-2',
              commitId: 'project-2',
              aggregateType: 'project',
              aggregateId: 'project-1',
              aggregateRevision: 2,
              factType: 'uc.project.rename',
              committedAt: 2,
              payload: portableProject('project-1', 2),
            },
          },
          { type: 'reset-required', reason: 'cursor-expired', currentCursor: 'cursor-current' },
        ]);
      },
    });
    const events: unknown[] = [];
    const resets: Array<string | undefined> = [];
    const subscription = transport.subscribe({
      subscriptionId: 'subscription-1',
      useCaseId: 'uc.product.feed',
      scopes: [],
      cursor: 'cursor-1',
    }, {
      onEvent: (event) => events.push(event),
      onReset: (cursor) => resets.push(cursor),
    });

    await subscription.done;
    expect(paths).toEqual(['/product/feed?after=cursor-1']);
    expect(events).toEqual([expect.objectContaining({ type: 'projection-commit', cursor: 'cursor-2' })]);
    expect(resets).toEqual(['cursor-current']);
  });

  test('reloads the authoritative baseline after a disconnected feed becomes reachable again', async () => {
    const paths: string[] = [];
    let requests = 0;
    const transport = new HttpProductTransport({
      apiKey: 'key', baseUrl: 'https://cortx.test',
      request: async (path) => {
        paths.push(path);
        requests++;
        if (requests === 1) return eventStream([]);
        return eventStream([{
          type: 'projection-commit',
          cursor: 'cursor-after-restart',
          commit: {
            aggregateType: 'project-session',
            aggregateId: 'session-1',
            payload: portableSession('session-1', 'project-1', 2),
          },
        }, { type: 'reset-required', currentCursor: 'cursor-after-restart' }]);
      },
    });
    const events: unknown[] = [];
    const resets: Array<string | undefined> = [];
    const subscription = transport.subscribe({
      subscriptionId: 'subscription-restart',
      useCaseId: 'uc.session.feed',
      scopes: [{ type: 'session', id: 'session-1' }],
      cursor: 'cursor-before-restart',
    }, {
      onEvent: (event) => events.push(event),
      onReset: (cursor) => resets.push(cursor),
    });

    await subscription.done;
    expect(paths).toEqual([
      '/product/sessions/session-1/feed?after=cursor-before-restart',
      '/product/sessions/session-1/feed?after=cursor-before-restart',
    ]);
    expect(events).toEqual([]);
    expect(resets).toEqual([undefined]);
  });
});

function portableProject(projectId: string, revision: number): PortableProject {
  return {
    schemaVersion: 2,
    projectId,
    profileId: 'profile-1',
    runtimeDomainId: 'runtime-domain-1',
    ownerPrincipalId: 'principal-1',
    title: 'Cortx',
    workspace: { canonicalPath: '/work/cortx', trusted: true },
    defaults: {},
    pinned: false,
    state: 'active',
    revision,
    createdAt: 1,
    updatedAt: 1,
  };
}

function portableSession(sessionId: string, projectId: string, revision: number): PortableProjectSession {
  return {
    schemaVersion: 2,
    sessionId,
    projectId,
    profileId: 'profile-1',
    ownerPrincipalId: 'principal-1',
    title: 'U4c',
    state: 'active',
    pinned: false,
    revision,
    createdAt: 1,
    updatedAt: 1,
    lineage: {},
    effectiveConfiguration: {},
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function eventStream(frames: Array<Record<string, unknown>>): Response {
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
