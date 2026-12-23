import { expect, test } from 'bun:test';
import { CortxApiClient } from '../src/session/api-client.js';
import { SessionController } from '../src/session/controller.js';

test('a failed resource catalog is visible instead of pretending the installation is empty', async () => {
  const api = new CortxApiClient('test-key', 'http://localhost', (async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path === '/sessions') return Response.json({ sessions: [] });
    if (path === '/models') return Response.json({ models: [] });
    if (path === '/tool-profiles') return Response.json({ toolProfiles: [] });
    if (path === '/agents') return Response.json({ agents: [] });
    if (path === '/sessions/feed/baseline') return Response.json({ runtimeIncarnation: 'test', cursor: 'test:0', sessions: [] });
    if (path === '/sessions/feed') return new Response('', { headers: { 'content-type': 'text/event-stream' } });
    return Response.json({ error: { message: 'Plugin catalog unavailable' } }, { status: 503 });
  }) as typeof fetch);
  const controller = new SessionController({ api, createInitialSession: false, activateInitialSession: false });
  try {
    await expect(controller.start()).rejects.toThrow('Plugin catalog unavailable');
    expect(controller.getSnapshot()).toMatchObject({ phase: 'failed', error: expect.stringContaining('Plugin catalog unavailable') });
  } finally { controller.close(); }
});
