// A separate process: no finally, graceful shutdown or mock persistence.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LanguageClient } from '@synax-ai/core';
import { CortxRuntime, FileDurableRunStore } from '../../src/index';

const [root, stage] = process.argv.slice(2) as [string, string];
const stop = () => process.kill(process.pid, 'SIGKILL');
const store = new FileDurableRunStore(root);
const save = store.saveCheckpoint.bind(store);
store.saveCheckpoint = async checkpoint => {
  if (checkpoint.kind === 'tool_intent' && stage === 'before') stop();
  await save(checkpoint);
  if (checkpoint.kind === 'tool_intent' && stage === 'intent') stop();
  if (checkpoint.kind === 'tool_result' && stage === 'result') stop();
};
const runtime = new CortxRuntime({
  model: 'offline', toolMode: 'none', approvalMode: 'full-access', durableStore: store,
  defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
  language: { stream: async function* () {
    yield { type: 'tool-input-start', id: 'call-1', toolName: 'counter' };
    yield { type: 'tool-input-delta', id: 'call-1', delta: '{}' };
    yield { type: 'tool-input-end', id: 'call-1' };
    yield { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
  } } as unknown as LanguageClient,
  tools: [{ name: 'counter', sideEffects: 'write', inputSchema: {}, execute: async () => {
    appendFileSync(join(root, 'count'), '1');
    if (stage === 'effect') stop();
    return { success: true, output: 'committed receipt' };
  } }],
});
const session = await runtime.createSession({ id: 'crash' });
await runtime.prompt(session.id, 'change once');
setTimeout(() => process.exit(2), 3000);
