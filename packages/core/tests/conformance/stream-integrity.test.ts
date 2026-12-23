import { test, expect } from 'bun:test';
import { collectEvents, lengthResponse, mockLanguage, textResponse, type StreamParts } from './helpers';

const base = { model: 'test', messages: [{ role: 'user' as const, content: 'continue' }] };
const stop = textResponse('x').at(-1)!;
test('protocol violations cannot become successful runs or repeated requests', async () => {
  const cases: StreamParts[] = [[], [{ type: 'error', error: new Error('bad') }], [stop, stop],
    [{ type: 'tool-input-start', id: 'open', toolName: 'echo' }, stop],
    [{ type: 'tool-input-end', id: 'missing' }, stop],
    ...(['content-filter', 'sensitive-content', 'other', 'error', null] as const).map(finishReason =>
      [{ ...stop, finishReason }] as StreamParts)];
  for (const parts of cases) {
    let attempts = 0;
    const events = await collectEvents({ ...base, language: mockLanguage([parts], () => attempts++) });
    expect(events.at(-1)?.type).toBe('error');
    expect(attempts).toBe(1);
  }
});

test('a transport failure after output is never replayed', async () => {
  let attempts = 0;
  const events = await collectEvents({ ...base, language: { async *stream() {
    attempts++;
    yield { type: 'text-delta', id: 'x', delta: 'first' };
    throw Object.freeze(new Error('disconnect'));
  } } });
  expect(attempts).toBe(1);
  expect(events.at(-1)?.type).toBe('error');
});

test('continuations accumulate visible text and run totals without duplicating model history', async () => {
  const seen: string[] = [];
  const language = mockLanguage([lengthResponse('A'), lengthResponse('B'), textResponse('C')], ({ messages }) => seen.push(JSON.stringify(messages)));
  const events = await collectEvents({ ...base, language, autoContinueLimit: 2 });
  expect(events.filter(e => e.type === 'text').at(-1)).toMatchObject({ content: 'ABC' });
  expect(events.filter(e => e.type === 'text_delta').map(e => e.delta)).toEqual(['A', 'B', 'C']);
  expect(seen[2]).not.toContain('AB');
  expect(events.at(-1)).toMatchObject({ type: 'done', usage: { inputTokens: 12, outputTokens: 7, lastRequest: { inputTokens: 10, outputTokens: 5 } } });
});

test('run-wide budget and continuation limit are terminal', async () => {
  const events = await collectEvents({ ...base, language: mockLanguage([lengthResponse('A'), textResponse('B')]), limits: { tokenBudget: 16 } });
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'budget_exceeded' });
  const limited = await collectEvents({ ...base, language: mockLanguage([lengthResponse('A')]), autoContinueLimit: 0 });
  expect(limited.at(-1)?.type).toBe('error');
});

test('a missing earlier usage does not erase the latest request or fabricate a run total', async () => {
  const first = lengthResponse('A');
  first[first.length - 1] = { type: 'finish', finishReason: 'length',
    usage: { inputTokens: { total: undefined }, outputTokens: { total: undefined } } } as StreamParts[number];
  const events = await collectEvents({ ...base, language: mockLanguage([first, textResponse('B')]), autoContinueLimit: 1 });
  const done = events.at(-1);
  expect(done).toMatchObject({ type: 'done', context: { requestInputTokens: 10, requestOutputTokens: 5 } });
  expect(done?.type === 'done' && done.usage).toBeUndefined();
});
