import { expect, test } from 'bun:test';
import type { AgentEvent, RuntimeAgentEventEnvelope } from '@cortx-ai/sdk';
import { readAgentChanges } from '../src/changes/agent-changes.js';

function row(sequence: number, event: AgentEvent, runId = 1): RuntimeAgentEventEnvelope {
  return { sessionId: 's', sequence, timestamp: 0, event, runId };
}
function edit(sequence: number, before: string | null, after: string | null, runId = 1) {
  return row(sequence, { type: 'tool_result', toolCallId: 'call-' + sequence, result: 'edited',
    details: { kind: 'file_edit', path: 'a.ts', before, after, complete: true } }, runId);
}
const load = (events: RuntimeAgentEventEnvelope[]) => readAgentChanges('s', async () => ({ events }));

test('net history follows complete content across a page boundary, including undo and deletion', async () => {
  const review = await readAgentChanges('s', async before => before === undefined
    ? { events: [edit(3, 'b', 'a'), edit(4, 'a', null, 2)], hasMoreBefore: true }
    : { events: [edit(1, null, 'a'), edit(2, 'a', 'b')] });
  expect(review.files[0]).toMatchObject({ path: 'a.ts', status: 'unchanged', additions: 0, deletions: 0 });
  expect(review.files[0].calls.map(call => call.id)).toEqual(['call-1','call-2','call-3','call-4']);
  expect(review.runs).toEqual([2, 1]);
  expect((await readAgentChanges('s', async () => ({ events: [edit(1, null, 'a'), edit(2, 'a', null, 2)] }), 2))
    .files[0]).toMatchObject({ status: 'deleted', deletions: 1 });
  expect((await load([edit(1, 'a', 'b'), edit(2, 'b', 'a')])).files[0].status).toBe('unchanged');
});

test('foreign edits, truncated details, binary and failed writes cannot be attributed as net changes', async () => {
  expect((await load([edit(1, 'a', 'b'), edit(2, 'manual', 'c')])).files[0].status).toBe('partial');
  const result = await load([
    row(1, { type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: 'w', toolName: 'write', input: '{"path":"x","content":"private"}' } }),
    row(2, { type: 'tool_result', toolCallId: 'w', isError: true, result: 'access denied' }),
    row(3, { type: 'tool_result', toolCallId: 'e', result: 'ok', details: { kind: 'file_edit', path: 'y', truncated: true, lines: [{ kind: 'add', text: 'fragment' }] } }),
    edit(4, null, 'a\0b'),
  ]);
  expect(result.files.map(f => f.status)).toEqual(['failed', 'partial', 'partial']);
  expect(result.files[1].calls[0].lines).toEqual(['+fragment']);
  expect(JSON.stringify(result)).not.toContain('private');
});

test('read never combines different sessions or runtime generations', async () => {
  await expect(load([{ ...edit(1, 'a', 'b'), sessionId: 'other' }])).rejects.toThrow();
  await expect(readAgentChanges('s', async before => before
    ? { events: [edit(1, 'a', 'b')], runtimeIncarnation: 'old' }
    : { events: [edit(2, 'b', 'c')], hasMoreBefore: true, runtimeIncarnation: 'new' })).rejects.toThrow();
});
