import { appendFileSync } from 'node:fs';

// A local deterministic provider for the real CLI process. It records actual
// model entry/abort, never replaces command parsing, App, Host or Runtime.
export function createLanguage(recordPath) {
  return {
    async generate() { throw new Error('Streaming is required'); },
    async models() { return [{ id: 'controlled', name: 'Controlled', limits: { context: 10000, output: 1000 }, capabilities: { streaming: true } }]; },
    async *stream(request) {
      const input = JSON.stringify(request.messages.at(-1)?.content);
      const label = input.match(/[A-Z][A-Z_]+/)?.[0] ?? 'UNLABELLED';
      appendFileSync(recordPath, JSON.stringify({ type: 'start', input }) + '\n');
      yield { type: 'text-delta', id: 'answer', delta: `CLI STREAM START ${label}` };
      if (input.includes('HOLD')) {
        await new Promise(resolve => {
          if (request.abortSignal?.aborted) return resolve();
          request.abortSignal?.addEventListener('abort', resolve, { once: true });
        });
        appendFileSync(recordPath, JSON.stringify({ type: 'abort', input }) + '\n');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
      yield { type: 'text-delta', id: 'answer', delta: ` CLI COMPLETE ${label}` };
      yield { type: 'finish', finishReason: 'stop', usage: {
        inputTokens: { total: 1 }, outputTokens: { total: 1 },
      } };
      appendFileSync(recordPath, JSON.stringify({ type: 'finish', input }) + '\n');
    },
  };
}
