import { expect, test } from 'bun:test';
import { CortxApiClient } from '../src/session/api-client';
import { SessionController } from '../src/session/controller';
import { FetchSseTransport, type SseHandlers } from '../src/session/sse-transport';
import type { WebRuntimeSessionInfo, WebUpdateSessionRequest } from '../src/session/contracts';

for (const outcome of ['success', 'failure', 'switch'] as const) test(`update waits for authoritative readback when SSE overtakes its response: ${outcome}`, async () => {
  const readback = Promise.withResolvers<WebRuntimeSessionInfo>();
  const staleRead = Promise.withResolvers<WebRuntimeSessionInfo>();
  let summary!: SseHandlers;
  let updating = false;
  let reads = 0;
  let writes = 0;
  const original: WebRuntimeSessionInfo = {
    id: 'a', createdAt: 1, lastActivityAt: 1, workingDirectory: '/fixture', model: 'model', toolMode: 'none',
    approvalMode: 'interactive', runtimeIncarnation: 'fixture', projectionAsOfSequence: 0,
    eventRetention: { oldestAvailableSequence: 0, lastAvailableSequence: 0 }, runPhase: 'idle', sessionHealth: 'healthy',
    resumable: false, acceptsPrompt: true, pendingInteraction: null, queuedInputs: [], isRunning: false, eventCount: 0, plugins: [],
  };
  let latest = original;
  class Api extends CortxApiClient {
    override async getSession(id: string) {
      if (id !== 'a') return { ...original, id };
      if (!updating) return latest;
      return ++reads === 1 ? staleRead.promise : reads === 2 ? readback.promise : latest;
    }
    override async getSessionBaseline() { return { sessions: [], cursor: 'fixture', runtimeIncarnation: 'fixture' }; }
    override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
    override async updateSession(_id: string, request: WebUpdateSessionRequest) {
      writes++; updating = true; latest = { ...latest, plugins: request.plugins };
      summary.onFrame({ type: 'session-change', sessionId: 'a', changeType: 'updated' });
      return latest;
    }
  }
  class Transport extends FetchSseTransport {
    override connect(path: string, handlers: SseHandlers) {
      if (!path.includes('/events?')) summary = handlers;
      return { close() {}, ready: Promise.resolve(), done: Promise.resolve() };
    }
  }
  const controller = new SessionController({ api: new Api(), transport: new Transport() });
  try {
    await controller.activate('a');
    let settled = false;
    const operation = controller.updateActiveSession({ plugins: ['first'] }).then(value => { settled = true; return value; }, error => { settled = true; return error as Error; });
    await Bun.sleep(5);
    expect(settled).toBe(false);
    expect(controller.getSnapshot().session?.plugins).toEqual([]);
    if (outcome === 'switch') await controller.activate('b');
    if (outcome === 'failure') readback.reject(new Error('readback offline'));
    else readback.resolve(latest);
    const result = await operation;
    if (outcome === 'failure') {
      expect(result).toBeInstanceOf(Error);
      expect(String(result)).toContain('update succeeded');
      expect(String(result)).toContain('readback offline');
    } else if (outcome === 'switch') {
      expect(controller.getSnapshot().session?.id).toBe('b');
      expect(controller.getSnapshot().session?.plugins).toEqual([]);
    } else {
      expect(controller.getSnapshot().session?.plugins).toEqual(['first']);
      // A later choice now composes from the accepted first choice.
      updating = false;
      await controller.updateActiveSession({ plugins: [...controller.getSnapshot().session!.plugins!, 'second'] });
      expect(latest.plugins).toEqual(['first', 'second']);
    }
    expect(writes).toBe(outcome === 'success' ? 2 : 1);
  } finally { staleRead.resolve(original); readback.resolve(latest); controller.close(); }
});
