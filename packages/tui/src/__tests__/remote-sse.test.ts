import { describe, expect, test } from 'bun:test';
import { RemoteRuntimeClient } from '../remote-client.js';

function sseResponse(chunks: string[], onCancel?: () => void, keepOpen = false): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        if (!keepOpen) controller.close();
      },
      cancel() {
        onCancel?.();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

function baselineResponse(input: string | URL): Response | undefined {
  const path = new URL(input).pathname;
  if (path.endsWith('/events/history')) return Response.json({
    runtimeIncarnation: 'runtime', retention: { oldestAvailableSequence: 1, lastAvailableSequence: 1 },
    events: [{ sequence: 1, timestamp: 1, sessionId: 'sess', runId: 1, event: { type: 'turn_start', iteration: 1 } }],
  });
  if (path.endsWith('/sess')) return Response.json({ session: { id: 'sess', runtimeIncarnation: 'runtime', projectionAsOfSequence: 1 } });
}

describe('RemoteRuntimeClient header-authenticated SSE', () => {
  test('streams envelopes with Authorization headers and no URL credential', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const events: string[] = [];
    let complete!: () => void;
    const completed = new Promise<void>(resolve => { complete = resolve; });
    const client = new RemoteRuntimeClient({
      baseUrl: 'https://cortx.example.test',
      apiKey: 'secret-key',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init });
        const baseline = baselineResponse(input);
        if (baseline) return baseline;
        return sseResponse([
          ': heartbeat\n\n',
          'data: {"type":"replay-complete","runtimeIncarnation":"runtime","lastSequence":1}\n\n',
          'data: {"type":"stream-frame","frame":{"kind":"frame","offset":1,"afterSequence":1,"runtimeIncarnation":"runtime","timestamp":1,"sessionId":"sess","runId":1,"event":{"type":"text_delta","delta":"hello"}}}\n\n',
          'data: {"type":"stream-frame","frame":{"kind":"frame","offset":1,"afterSequence":1,"runtimeIncarnation":"runtime","timestamp":2,"sessionId":"sess","runId":1,"event":{"type":"text_delta","delta":"duplicate"}}}\n\n',
          'data: {"type":"durable-event","envelope":{"sequence":2,"timestamp":3,"sessionId":"sess","runId":1,"event":{"type":"done"}}}\n\n',
        ], undefined, true);
      },
    });

    const subscription = await client.connectEvents('sess', (event) => {
      events.push(event.type);
      if (event.type === 'done') complete();
    });
    await completed;
    await subscription.close();

    expect(calls).toHaveLength(3);
    expect(calls[2].url).toBe('https://cortx.example.test/sessions/sess/events?format=envelope&protocol=frames&replay=false&after=1');
    for (const call of calls) {
      expect(call.url).not.toContain('secret-key');
      expect(new Headers(call.init?.headers).get('Authorization')).toBe('Bearer secret-key');
    }
    expect(calls[2].url).not.toContain('interaction=');
    expect(events).toEqual(['turn_start', 'text_delta', 'done']);

    await subscription.close();
    await client.close();
  });

  test('close aborts and awaits an open stream', async () => {
    let cancelled = false;
    const client = new RemoteRuntimeClient({
      baseUrl: 'https://cortx.example.test',
      apiKey: 'secret-key',
      fetch: async input => baselineResponse(input) ?? sseResponse([': waiting\n\n'], () => { cancelled = true; }, true),
    });

    const subscription = await client.connectEvents('sess', () => {});
    await subscription.close();

    expect(cancelled).toBe(true);
    await expect(subscription.closed).resolves.toBeUndefined();
  });

  test('rejects credentials embedded in the server URL', () => {
    expect(() => new RemoteRuntimeClient({
      baseUrl: 'https://user:password@cortx.example.test',
      apiKey: 'secret-key',
    })).toThrow('must not contain credentials');
  });
});
