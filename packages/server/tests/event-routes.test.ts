import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type {
  CortxRuntime,
  SessionSummaryChange,
  SessionSummaryProjection,
} from '@cortx-ai/runtime';
import { mountEventRoutes } from '../src/routes/event-routes';

describe('event routes', () => {
  test('does not advance replay-complete beyond a session change still queued for delivery', async () => {
    const first = change(1, 'first');
    const second = change(2, 'second');
    const runtime = {
      runtimeIncarnation: 'runtime:test',
      drainPendingSessionSummaryCommits: async () => undefined,
      getSessionSummaryBaseline: () => ({ sessions: [], cursor: 'cursor:2' }),
      subscribeSessionSummaries: (_after: string, callback: (value: SessionSummaryChange) => void) => {
        callback(first);
        queueMicrotask(() => callback(second));
        return () => undefined;
      },
    } as unknown as CortxRuntime;
    const app = new Hono();
    mountEventRoutes(app, {
      runtime,
      authorizeSession: async () => { throw new Error('not used'); },
      canReadSummary: () => true,
      serializeEvent: JSON.stringify,
      serializeEnvelope: JSON.stringify,
      serializeEventData: (event) => JSON.parse(JSON.stringify(event)),
      serializeEnvelopeData: (event) => JSON.parse(JSON.stringify(event)),
      hydrateHistory: async (events) => events,
    });

    const controller = new AbortController();
    const response = await app.request('/sessions/feed?after=cursor:0', { signal: controller.signal });
    const frames = await readFrames(response, 3);
    controller.abort();

    expect(frames.map((frame) => frame.type)).toEqual([
      'session-change',
      'replay-complete',
      'session-change',
    ]);
    expect(frames[1]?.cursor).toBe(frames[0]?.cursor);
  });

  test('rejects a second session feed stream with the portable capacity error envelope', async () => {
    const runtime = {
      runtimeIncarnation: 'runtime:test',
      drainPendingSessionSummaryCommits: async () => undefined,
      getSessionSummaryBaseline: () => ({ sessions: [], cursor: 'cursor:0' }),
      subscribeSessionSummaries: () => () => undefined,
    } as unknown as CortxRuntime;
    const app = new Hono();
    mountEventRoutes(app, {
      runtime,
      authorizeSession: async () => { throw new Error('not used'); },
      canReadSummary: () => true,
      serializeEvent: JSON.stringify,
      serializeEnvelope: JSON.stringify,
      serializeEventData: (event) => JSON.parse(JSON.stringify(event)),
      serializeEnvelopeData: (event) => JSON.parse(JSON.stringify(event)),
      hydrateHistory: async (events) => events,
      limits: { maxConnectionsGlobal: 1, maxConnectionsPerPrincipal: 1, maxConnectionsPerSession: 1 },
    });

    const controller = new AbortController();
    const first = await app.request('/sessions/feed?after=cursor:0', { signal: controller.signal });
    const reader = first.body!.getReader();
    try {
      expect(first.status).toBe(200);
      expect((await reader.read()).done).toBe(false);

      const rejected = await app.request('/sessions/feed?after=cursor:0');
      const body = await rejected.json();

      expect(rejected.status).toBe(429);
      expect(body).toEqual({
        error: {
          kind: 'error',
          protocolVersion: 1,
          code: 'capacity_exceeded',
          message: 'Session feed connection limit reached',
          retryable: true,
        },
      });
      expect(body).not.toHaveProperty('kind');
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  });
});

function change(position: number, id: string): SessionSummaryChange {
  return {
    cursor: `cursor:${position}`,
    type: 'added',
    sessionId: id,
    summary: summary(id, position),
  };
}

function summary(id: string, sequence: number): SessionSummaryProjection {
  return {
    id,
    creatorPrincipalId: 'principal:test',
    workingDirectory: '/workspace',
    createdAt: 1,
    lastActivityAt: sequence,
    model: 'test',
    toolProfile: '@cortx-ai/workspace-tools/none',
    pluginGeneration: 'plugins:test',
    runtimeIncarnation: 'runtime:test',
    projectionAsOfSequence: sequence,
    runPhase: 'idle',
    sessionHealth: 'healthy',
    resumable: false,
    acceptsPrompt: true,
    isRunning: false,
  };
}

async function readFrames(response: Response, count: number): Promise<Array<Record<string, unknown>>> {
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Array<Record<string, unknown>> = [];
  let buffer = '';
  while (frames.length < count) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const data = block.split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trimStart())
        .join('\n');
      if (data) frames.push(JSON.parse(data) as Record<string, unknown>);
    }
  }
  await reader.cancel().catch(() => undefined);
  return frames;
}
