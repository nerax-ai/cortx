// Offline request replay, no provider credentials, network or billing.
import { strict as assert } from 'node:assert';
import type { LanguageMessage } from '@cortx-ai/sdk';
import { reduceRepeatedOutputs } from '../packages/core/src/context.js';

for (const sample of ['large copies', 'dense tools', 'steering']) {
  const history: LanguageMessage[] = [{ role: 'system', content: 'Never write' }];
  const calls = sample === 'dense tools' ? 100 : 20;
  for (let i = 0; i < calls; ++i) {
    const id = String(i);
    if (sample === 'steering') history.push({ role: 'user', content: 'Keep change ' + i });
    const data = sample === 'dense tools' ? id + 'x'.repeat(2100)
      : (sample === 'steering' ? String(i % 4) : '') + 'a'.repeat(8192);
    history.push({ role: 'assistant', content: [{ type: 'tool-call', toolName: 'read', toolCallId: id, input: '{}' }] });
    history.push({ role: 'tool', content: [{ type: 'tool-result', toolName: 'read', toolCallId: id, output: { type: 'text', value: data } }] });
  }
  history.push({ role: 'user', content: 'Final decision: keep files unchanged' });
  for (const enabled of [false, true]) {
    const ms: number[] = [];
    let chars = 0;
    for (let n = -5; n < 50; ++n) {
      const request = structuredClone(history);
      const start = performance.now();
      if (enabled) reduceRepeatedOutputs(request, 1);
      const payload = JSON.stringify(request);
      const elapsed = performance.now() - start;
      chars = payload.length;
      if (n >= 0) ms.push(elapsed);
      // A deterministic exact-copy reader must reconstruct every recorded
      // output; this checks structure and information, not LLM quality.
      for (const message of request) {
        if (message.role !== 'tool') continue;
        for (const item of message.content) {
          if (item.type !== 'tool-result' || item.output.type !== 'text') continue;
          const ref = /^\[Identical output retained at request message (\d+)\]$/.exec(item.output.value);
          if (!ref) continue;
          const original = request[Number(ref[1]) - 1];
          assert(original?.role === 'tool');
          const retained = original.content[0];
          assert(retained?.type === 'tool-result');
          item.output = retained.output;
        }
      }
      assert.deepEqual(request, history);
    }
    console.log({ sample, enabled, chars, estimatedTokens: Math.ceil(chars / 4),
      medianSerializeMs: ms.sort((a, b) => a - b)[25]!.toFixed(3), fidelity: '50/50' });
  }
}
