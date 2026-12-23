import { describe, expect, test } from 'bun:test';
import { RemoteRuntimeClient, RemoteRuntimeError } from '../remote-client.js';

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
}

describe('RemoteRuntimeClient', () => {
  test('creates sessions and sends runtime actions with bearer auth', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = new RemoteRuntimeClient({
      baseUrl: 'http://localhost:3000/',
      apiKey: 'test-key',
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/sessions')) {
          return jsonResponse({
            session: {
              id: 'sess_remote',
              createdAt: 1,
              lastActivityAt: 1,
              workingDirectory: '/repo',
              model: 'default',
              toolMode: 'all',
              approvalMode: 'interactive',
              runtimeIncarnation: 'runtime-1',
              isRunning: false,
              eventCount: 0,
            },
          });
        }
        if (String(url).endsWith('/sessions/sess_remote')) {
          return jsonResponse({
            session: {
              id: 'sess_remote',
              createdAt: 1,
              lastActivityAt: 2,
              workingDirectory: '/repo',
              model: 'default',
              toolMode: 'all',
              approvalMode: 'interactive',
              runtimeIncarnation: 'runtime-1',
              isRunning: true,
              eventCount: 1,
            },
          });
        }
        return jsonResponse({ ok: true });
      },
    });

    const session = await client.createSession({ workingDirectory: '/repo' });
    await client.prompt(session.id, 'hello');
    await client.steer(session.id, 'steer');
    await client.followUp(session.id, 'more');
    const expectedRequest = { requestId: 'tc_1', kind: 'question' as const, prompt: 'Continue?', runId: 1, runtimeIncarnation: 'runtime-1', createdAt: 1 };
    await client.answer(session.id, 'tc_1', 'yes', expectedRequest);
    expect(JSON.parse(calls.find(call => call.url.endsWith('/answer'))!.init!.body as string).expectedRequest).toEqual(expectedRequest);
    await client.abort(session.id);
    await client.resume(session.id);
    const refreshed = await client.getSession(session.id);

    expect(refreshed.isRunning).toBe(true);
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/sessions',
      '/sessions/sess_remote',
      '/sessions/sess_remote/prompt',
      '/sessions/sess_remote',
      '/sessions/sess_remote/steer',
      '/sessions/sess_remote',
      '/sessions/sess_remote/follow-up',
      '/sessions/sess_remote',
      '/sessions/sess_remote/answer',
      '/sessions/sess_remote',
      '/sessions/sess_remote/abort',
      '/sessions/sess_remote',
      '/sessions/sess_remote/resume',
      '/sessions/sess_remote',
    ]);
    for (const call of calls) {
      expect(new Headers(call.init?.headers).get('Authorization')).toBe('Bearer test-key');
    }
  });

  test('lists runtime sessions through the remote server contract', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = new RemoteRuntimeClient({
      baseUrl: 'http://localhost:3000/',
      apiKey: 'test-key',
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({
          sessions: [
            {
              id: 'sess_a',
              createdAt: 1,
              lastActivityAt: 3,
              workingDirectory: '/repo-a',
              model: 'default',
              toolMode: 'all',
              approvalMode: 'interactive',
              isRunning: false,
              eventCount: 2,
            },
            {
              id: 'sess_b',
              createdAt: 2,
              lastActivityAt: 4,
              workingDirectory: '/repo-b',
              model: 'default',
              toolMode: 'read-only',
              approvalMode: 'deny',
              isRunning: true,
              eventCount: 5,
            },
          ],
        });
      },
    });

    const sessions = await client.listSessions();

    expect(sessions.map((session) => session.id)).toEqual(['sess_a', 'sess_b']);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).pathname).toBe('/sessions');
    expect(new Headers(calls[0].init?.headers).get('Authorization')).toBe('Bearer test-key');
  });

  test('launches Agent assets through the remote server contract', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = new RemoteRuntimeClient({
      baseUrl: 'http://localhost:3000/',
      apiKey: 'test-key',
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({
          session: {
            id: 'sess_spec',
            createdAt: 1,
            lastActivityAt: 2,
            workingDirectory: '/repo',
            model: 'default',
            toolMode: 'read-only',
            approvalMode: 'deny',
            isRunning: true,
            eventCount: 1,
            metadata: { agent: 'reviewer' },
          },
        });
      },
    });

    const session = await client.launchAgent({ plugin: 'review-installed', agent: 'review:agent:reviewer', prompt: 'Review current changes', session: { workingDirectory: '/repo' } });

    expect(session).toMatchObject({
      id: 'sess_spec',
      metadata: { agent: 'reviewer' },
    });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).pathname).toBe('/agents/launch');
    expect(new Headers(calls[0].init?.headers).get('Authorization')).toBe('Bearer test-key');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      plugin: 'review-installed', agent: 'review:agent:reviewer', prompt: 'Review current changes', session: { workingDirectory: '/repo' },
    });
  });

  test('lists Agent assets through the remote server contract', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = new RemoteRuntimeClient({
      baseUrl: 'http://localhost:3000/',
      apiKey: 'test-key',
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({
          agents: [
            {
              name: 'reviewer',
              id: 'review:agent:reviewer', plugin: 'review-installed', description: 'Review current changes',
            },
          ],
        });
      },
    });

    const specs = await client.listAgents();

    expect(specs).toEqual([
      expect.objectContaining({
        name: 'reviewer',
        id: 'review:agent:reviewer', plugin: 'review-installed', description: 'Review current changes',
      }),
    ]);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).pathname).toBe('/agents');
    expect(new Headers(calls[0].init?.headers).get('Authorization')).toBe('Bearer test-key');
  });

  test('lists and installs AgentPlugins through the remote server contract', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = new RemoteRuntimeClient({
      baseUrl: 'http://localhost:3000/',
      apiKey: 'test-key',
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/agent-plugins/install')) {
          return jsonResponse({
            plugin: {
              id: 'review-pack',
              name: 'Review Pack',
              installedAt: 2,
              status: 'available', resources: [], diagnostics: [],
            },
          });
        }
        return jsonResponse({
          plugins: [
            {
              id: 'review-pack',
              name: 'Review Pack',
              installedAt: 1,
              status: 'available', resources: [], diagnostics: [],
            },
          ],
        });
      },
    });

    const packs = await client.listAgentPlugins();
    const installed = await client.installAgentPlugin({ path: 'review-pack', id: 'review-pack' });

    expect(packs).toEqual([expect.objectContaining({ id: 'review-pack', name: 'Review Pack' })]);
    expect(installed).toMatchObject({ id: 'review-pack', installedAt: 2 });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(['/agent-plugins', '/agent-plugins/install']);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ path: 'review-pack', id: 'review-pack' });
    for (const call of calls) {
      expect(new Headers(call.init?.headers).get('Authorization')).toBe('Bearer test-key');
    }
  });

  test('throws typed remote errors from server error bodies', async () => {
    const client = new RemoteRuntimeClient({
      baseUrl: 'http://localhost:3000',
      apiKey: 'test-key',
      fetch: async () => jsonResponse({
        error: {
          kind: 'error',
          protocolVersion: 1,
          code: 'invalid_workspace',
          message: 'outside root',
          retryable: false,
        },
      }, { status: 400 }),
    });

    await expect(client.createSession({ workingDirectory: '/etc' })).rejects.toBeInstanceOf(RemoteRuntimeError);
    await expect(client.createSession({ workingDirectory: '/etc' })).rejects.toMatchObject({
      status: 400,
      kind: 'invalid_workspace',
    });
  });

});
