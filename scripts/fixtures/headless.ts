import assert from 'node:assert/strict';
import { Cortx } from '@cortx-ai/core';
import { createEmptyAgentRuntimeExtensions } from '@cortx-ai/sdk';
import type { AgentEvent, AgentLanguageClient, AgentRunCheckpoint } from '@cortx-ai/sdk';
import { createDiagnosticAgent } from './headless-diagnostic.js';
import { validateInteraction, type InteractionInput } from '@cortx-ai/sdk/ui';

// @ts-expect-error The installed headless consumer must not acquire the DOM lib.
type NoDomCanary = HTMLElement;

const headlessInteraction: InteractionInput = { kind: 'confirm', prompt: 'No DOM required' };
validateInteraction(headlessInteraction);

const collect = async (stream: AsyncIterable<AgentEvent>) => {
  const result: AgentEvent[] = [];
  for await (const event of stream) result.push(event);
  return result;
};
const usage = {
  inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, reasoning: undefined },
};
let requests = 0;
const language: AgentLanguageClient = {
  async *stream() {
    if (!requests++) {
      yield { type: 'tool-input-start', id: 'read', toolName: 'runtime_version' };
      yield { type: 'tool-input-delta', id: 'read', delta: '{}' };
      yield { type: 'tool-input-end', id: 'read' };
      yield { type: 'finish', finishReason: 'tool-calls', usage };
    } else {
      yield { type: 'text-delta', id: 'answer', delta: 'diagnosed' };
      yield { type: 'finish', finishReason: 'stop', usage };
    }
  },
};
const diagnostic = createDiagnosticAgent(language);
const events = await collect(diagnostic.run('diagnose'));
assert(events.some((event) => event.type === 'tool_completed' && event.outcome === 'success'));
assert.equal(await diagnostic.runSimple('again'), 'diagnosed');
assert.equal(diagnostic.messages.filter((message) => message.role === 'user').length, 2);

let checkpoint: AgentRunCheckpoint | undefined;
const extensions = createEmptyAgentRuntimeExtensions();
extensions.lifecycle.push({
  handleContextOverflow: () => ({
    action: 'recover',
    through: 1,
    summary: [{ role: 'system', content: [{ type: 'text', text: 'saved summary' }] }],
  }),
});
const store = {
  loadCheckpoint: () => structuredClone(checkpoint),
  saveCheckpoint: (value: AgentRunCheckpoint) => {
    checkpoint = structuredClone(value);
  },
};
const compacting = new Cortx(
  {
    async *stream() {
      throw Object.assign(new Error('context length exceeded'), { statusCode: 413 });
    },
  },
  { model: 'mock', sessionId: 'resume', durableStore: store, extensions },
);
compacting.replaceMessages([{ role: 'user', content: [{ type: 'text', text: 'original' }] }]);
const interrupted = compacting.run('next');
while (true) {
  const next = await interrupted.next();
  assert(!next.done);
  if (next.value.type === 'compaction' && next.value.phase === 'end') break;
}
const recovered = new Cortx(language, { model: 'mock', sessionId: 'resume', durableStore: store });
await collect(recovered.continue());
assert.deepEqual(recovered.messages[0]?.content, [{ type: 'text', text: 'original' }]);
assert.equal(recovered.compaction?.through, 1);
await interrupted.return(undefined);

let started!: () => void;
const ready = new Promise<void>((resolve) => {
  started = resolve;
});
let observedAbort = false;
const cancelled = new Cortx(
  {
    async *stream(request) {
      started();
      await new Promise<void>((resolve) =>
        request.abortSignal?.addEventListener(
          'abort',
          () => {
            observedAbort = true;
            resolve();
          },
          { once: true },
        ),
      );
    },
  },
  { model: 'mock' },
);
const pending = collect(cancelled.run('cancel'));
await ready;
cancelled.abort('fixture cancellation');
assert((await pending).some((event) => event.type === 'error' && event.code === 'user_abort'));
assert(observedAbort);
console.log('headless-ok: published declarations, read-only tool, multi-turn, compaction recovery, cancellation');
