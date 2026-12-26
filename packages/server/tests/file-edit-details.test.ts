import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentEvent, RuntimeAgentEventEnvelope } from '@cortx-ai/sdk';
import { hydrateHistoricalFileEditDetails } from '../src/file-edit-details.js';

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-edit-history-'))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function history(...events: AgentEvent[]): RuntimeAgentEventEnvelope[] {
  return events.map((event, index) => ({ sequence: index + 1, timestamp: 100 + index, sessionId: 'session', runId: 1, event }));
}
function use(id: string, name: string, input: unknown): AgentEvent {
  return { type: 'tool_use', toolCall: { type: 'tool-call', toolCallId: id, toolName: name, input } };
}
function result(id: string, extra: Partial<Extract<AgentEvent, { type: 'tool_result' }>> = {}): AgentEvent {
  return { type: 'tool_result', toolCallId: id, result: 'ok', ...extra };
}

test('history reconstructs edits from prior writes without mutating stored envelopes', async () => {
  const original = history(
    use('write', 'fs.write', { path: 'notes.txt', content: 'before\n' }), result('write'),
    use('edit', 'fs:edit', JSON.stringify({ path: 'notes.txt', oldText: 'before', newText: 'after' })), result('edit'),
  );
  const snapshot = structuredClone(original);
  const hydrated = await hydrateHistoricalFileEditDetails(original, root);
  expect(hydrated).not.toBe(original);
  expect(original).toEqual(snapshot);
  expect(hydrated[0]).toBe(original[0]);
  expect(hydrated[3]).toMatchObject({ sequence: 4, timestamp: 103, sessionId: 'session', runId: 1,
    event: { details: { kind: 'file_edit', path: 'notes.txt', removedLines: 1, addedLines: 1,
      lines: [{ kind: 'remove', text: 'before' }, { kind: 'add', text: 'after' }] } } });
});

test('history links successive stored edit fragments without reading the current file', async () => {
  await writeFile(join(root, 'notes.txt'), 'other content\n');
  const hydrated = await hydrateHistoricalFileEditDetails(history(
    use('a', 'edit', { path: 'notes.txt', oldText: 'first', newText: 'second' }), result('a'),
    use('b', 'edit', { path: 'notes.txt', oldText: 'second', newText: 'third' }), result('b'),
  ), root);
  expect(hydrated[1]).toMatchObject({ event: { details: { lines: [{ kind: 'remove', text: 'first' }, { kind: 'add', text: 'second' }] } } });
  expect(hydrated[3]).toMatchObject({ event: { details: { lines: [{ kind: 'remove', text: 'second' }, { kind: 'add', text: 'third' }] } } });
});

test('ambiguous, missing, malformed and failed edits never invent details', async () => {
  await writeFile(join(root, 'ambiguous.txt'), 'after after');
  const original = history(
    use('a', 'edit', { path: 'ambiguous.txt', oldText: 'before', newText: 'after' }), result('a'),
    use('b', 'edit', { path: 'missing.txt', oldText: 'before', newText: 'after' }), result('b'),
    use('c', 'edit', '{'), result('c'),
    use('d', 'edit', { path: 'ambiguous.txt', oldText: 'before', newText: 'after after' }), result('d', { isError: true }),
    use('e', 'read', { path: 'ambiguous.txt' }), result('e'),
  );
  expect(await hydrateHistoricalFileEditDetails(original, root)).toBe(original);
});

test('existing details and write barriers are preserved during reverse reconstruction', async () => {
  await writeFile(join(root, 'notes.txt'), 'after');
  const details = { kind: 'custom', opaque: { nested: true } };
  const original = history(
    use('edit', 'edit', { path: 'notes.txt', oldText: 'before', newText: 'after' }), result('edit', { details }),
    use('write', 'write', { path: 'notes.txt', content: 'after' }), result('write'),
  );
  expect(await hydrateHistoricalFileEditDetails(original, root)).toBe(original);
  expect(original[1]).toMatchObject({ event: { details } });
});

test('reverse reconstruction cannot read outside the workspace or follow an escaping symlink', async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'cortx-edit-outside-')));
  try {
    const path = join(outside, 'secret.txt');
    await writeFile(path, 'secret-after');
    await symlink(path, join(root, 'escape.txt'));
    const original = history(
      use('a', 'edit', { path, oldText: 'before', newText: 'after' }), result('a'),
      use('b', 'edit', { path: 'escape.txt', oldText: 'before', newText: 'after' }), result('b'),
    );
    expect(await hydrateHistoricalFileEditDetails(original, root)).toBe(original);
  } finally { await rm(outside, { recursive: true, force: true }); }
});

test('reading history cannot include subsequent manual edits as historical context', async () => {
  await writeFile(join(root, 'notes.txt'), 'later user content\nafter\n');
  const original = history(
    use('edit', 'edit', { path: 'notes.txt', oldText: 'before', newText: 'after' }), result('edit'),
  );
  expect(JSON.stringify(await hydrateHistoricalFileEditDetails(original, root))).not.toContain('later user content');
});
