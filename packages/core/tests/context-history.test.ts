import { expect, test } from 'bun:test';
import { Cortx } from '../src/index.js';
import type { AgentEvent, AgentRunCheckpoint, LanguageMessage } from '@cortx-ai/sdk';
import { mockLanguage, runtimeExtensions, textResponse } from './conformance/helpers.js';

const user = (text: string): LanguageMessage => ({ role: 'user', content: [{ type: 'text', text }] });
const summary = (): LanguageMessage[] => [{ role: 'system', content: [{ type: 'text', text: 'summary' }] }];
const collect = async (events: AsyncIterable<AgentEvent>) => {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
};
const overflow = () => Object.assign(new Error('context length exceeded'), { statusCode: 413 });
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test('only duplicate successful tool text is shortened, preserving the latest decision and original outputs', async () => {
  const payload = 'large exact record'.repeat(600);
  const sent: LanguageMessage[][] = [];
  const agent = new Cortx(mockLanguage([textResponse('done')], req => sent.push(req.messages)), { model: 'mock' });
  const history: LanguageMessage[] = [user('original')];
  for (const id of ['a', 'b']) {
    history.push({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'read', input: '{}' }] });
    history.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'read', output: { type: 'text', value: payload } }] });
  }
  agent.replaceMessages(history);
  const events = await collect(agent.run('do not write'));
  expect(JSON.stringify(sent[0]).split(payload)).toHaveLength(2);
  expect(sent[0]!.at(-1)).toEqual(user('do not write'));
  expect(sent[0]![2]!.content[0]).toMatchObject({ type: 'tool-result', toolCallId: 'a' });
  expect(JSON.stringify(agent.messages).split(payload)).toHaveLength(3);
  expect(events.find(event => event.type === 'context_reduced')).toMatchObject({ count: 1, first: 3, last: 3 });
});

test('history boundaries deeply isolate caller and getter objects', async () => {
  const agent = new Cortx(mockLanguage([textResponse('done')]), { model: 'mock' });
  const initial = user('original');
  agent.replaceMessages([initial]);
  (initial.content[0] as { text: string }).text = 'caller mutation';
  const exposed = agent.messages;
  (exposed[0]!.content[0] as { text: string }).text = 'getter mutation';
  expect(agent.messages).toEqual([user('original')]);
  const input = user('submitted');
  await collect(agent.run(input));
  (input.content[0] as { text: string }).text = 'late input mutation';
  expect(agent.messages[1]).toEqual(user('submitted'));
});

test('deep history snapshots retain URL and binary file content supported by Synax', async () => {
  const agent = new Cortx(mockLanguage([textResponse('done')]), { model: 'mock' });
  const bytes = new Uint8Array([1, 2]);
  const url = new URL('https://example.invalid/fixture');
  const input: LanguageMessage = {
    role: 'user',
    content: [
      { type: 'file', mediaType: 'image/png', data: bytes },
      { type: 'file', mediaType: 'text/plain', data: url },
    ],
  };
  await collect(agent.run(input));
  bytes[0] = 9;
  url.pathname = '/changed';
  const files = agent.messages[0]!.content;
  expect(files[0]).toMatchObject({ data: new Uint8Array([1, 2]) });
  expect(files[1]).toMatchObject({ data: new URL('https://example.invalid/fixture') });
});

test('compaction commits a recoverable projection without replacing original history', async () => {
  let checkpoint: AgentRunCheckpoint | undefined;
  let calls = 0;
  const requests: LanguageMessage[][] = [];
  const language = {
    async *stream(request: { messages: LanguageMessage[] }) {
      requests.push(structuredClone(request.messages));
      if (!calls++) throw Object.assign(new Error('context length exceeded'), { statusCode: 413 });
      yield* textResponse('done');
    },
  };
  const agent = new Cortx(language, {
    model: 'mock',
    sessionId: 'isolated',
    durableStore: {
      loadCheckpoint: () => checkpoint,
      saveCheckpoint: (value) => {
        checkpoint = structuredClone(value);
      },
    },
    extensions: runtimeExtensions({
      lifecycle: [{ handleContextOverflow: () => ({ action: 'recover', through: 1, summary: summary() }) }],
    }),
  });
  agent.replaceMessages([user('original')]);
  for await (const event of agent.run('next')) {
    if (event.type === 'compaction' && event.phase === 'end') {
      expect(checkpoint?.state.compaction).toEqual({ through: 1, summary: summary() });
      expect(checkpoint?.state.messages).toEqual([user('original'), user('next')]);
    }
  }
  expect(agent.messages.slice(0, 2)).toEqual([user('original'), user('next')]);
  expect(requests[1]).toEqual([...summary(), user('next')]);
  expect(checkpoint?.state.compaction).toEqual({ through: 1, summary: summary() });
});

test('Core package does not require the concrete Synax implementation', async () => {
  const manifest = await Bun.file(new URL('../package.json', import.meta.url)).json();
  expect(manifest.dependencies['@synax-ai/core']).toBeUndefined();
});

test('a committed compaction checkpoint resumes after a crash without resubmitting input', async () => {
  let checkpoint: AgentRunCheckpoint | undefined;
  const store = {
    saveCheckpoint: (value: AgentRunCheckpoint) => {
      checkpoint = structuredClone(value);
    },
    loadCheckpoint: () => structuredClone(checkpoint),
  };
  const agent = new Cortx(
    {
      async *stream() {
        throw overflow();
      },
    },
    {
      model: 'mock',
      sessionId: 'crash',
      durableStore: store,
      extensions: runtimeExtensions({
        lifecycle: [{ handleContextOverflow: () => ({ action: 'recover', through: 1, summary: summary() }) }],
      }),
    },
  );
  agent.replaceMessages([user('original')]);
  const iterator = agent.run('next');
  while (true) {
    const next = await iterator.next();
    if (next.done) throw new Error('No committed compaction');
    if (next.value.type === 'compaction' && next.value.phase === 'end') break;
  }
  // A new process sees precisely the last durable commit, without needing finally.
  const requests: LanguageMessage[][] = [];
  const restored = new Cortx(
    mockLanguage([textResponse('restored')], (r) => requests.push(structuredClone(r.messages))),
    { model: 'mock', sessionId: 'crash', durableStore: store },
  );
  const events = await collect(restored.continue());
  expect(requests[0]).toEqual([...summary(), user('next')]);
  expect(events.filter((event) => event.type === 'input_submitted')).toHaveLength(0);
  expect(restored.messages.slice(0, 2)).toEqual([user('original'), user('next')]);
  expect(restored.compaction).toEqual({ through: 1, summary: summary() });
  await iterator.return(undefined);
});

test('failed compaction storage never publishes end or changes the active projection', async () => {
  const agent = new Cortx(
    {
      async *stream() {
        throw overflow();
      },
    },
    {
      model: 'mock',
      durableStore: {
        loadCheckpoint: () => undefined,
        saveCheckpoint: (value) => {
          if (value.kind === 'compaction') throw new Error('disk failed');
        },
      },
      extensions: runtimeExtensions({
        lifecycle: [{ handleContextOverflow: () => ({ action: 'recover', through: 1, summary: summary() }) }],
      }),
    },
  );
  agent.replaceMessages([user('original')]);
  const events = await collect(agent.run('next'));
  expect(events.some((event) => event.type === 'compaction' && event.phase === 'end')).toBe(false);
  expect(agent.compaction).toBeUndefined();
  expect(agent.messages.slice(0, 2)).toEqual([user('original'), user('next')]);
});

for (const mode of ['abort', 'replace'] as const) {
  test(`late compaction handler after ${mode} cannot overwrite history`, async () => {
    const entered = deferred(),
      release = deferred();
    const agent = new Cortx(
      {
        async *stream() {
          throw overflow();
        },
      },
      {
        model: 'mock',
        extensions: runtimeExtensions({
          lifecycle: [
            {
              async handleContextOverflow() {
                entered.resolve();
                await release.promise;
                return { action: 'recover', through: 1, summary: summary() };
              },
            },
          ],
        }),
      },
    );
    agent.replaceMessages([user('original')]);
    const running = collect(agent.run('next'));
    await entered.promise;
    if (mode === 'replace') agent.replaceMessages([user('replacement')]);
    else agent.abort('cancelled');
    release.resolve();
    const events = await running;
    expect(events.some((event) => event.type === 'compaction' && event.phase === 'end')).toBe(false);
    expect(agent.compaction).toBeUndefined();
    expect(agent.messages).toEqual([user(mode === 'replace' ? 'replacement' : 'original')]);
  });
}

test('cancellation during a compaction write rolls back before returning', async () => {
  const entered = deferred(),
    release = deferred();
  let checkpoint: AgentRunCheckpoint | undefined;
  const agent = new Cortx(
    {
      async *stream() {
        throw overflow();
      },
    },
    {
      model: 'mock',
      durableStore: {
        loadCheckpoint: () => structuredClone(checkpoint),
        async saveCheckpoint(value) {
          if (value.kind === 'compaction') {
            entered.resolve();
            await release.promise;
          }
          checkpoint = structuredClone(value);
        },
      },
      extensions: runtimeExtensions({
        lifecycle: [{ handleContextOverflow: () => ({ action: 'recover', through: 1, summary: summary() }) }],
      }),
    },
  );
  agent.replaceMessages([user('original')]);
  const running = collect(agent.run('next'));
  await entered.promise;
  agent.abort('cancelled during write');
  release.resolve();
  const events = await running;
  expect(events.some((event) => event.type === 'compaction' && event.phase === 'end')).toBe(false);
  expect(checkpoint?.state.compaction).toBeUndefined();
  expect(agent.compaction).toBeUndefined();
});

test('a late invalidated compaction transaction cannot overwrite a newer run checkpoint', async () => {
  const entered = deferred(),
    release = deferred();
  let checkpoint: AgentRunCheckpoint | undefined;
  let requests = 0;
  const agent = new Cortx(
    {
      async *stream() {
        if (!requests++) throw overflow();
        yield* textResponse('new result');
      },
    },
    {
      model: 'mock',
      durableStore: {
        loadCheckpoint: () => structuredClone(checkpoint),
        async saveCheckpoint(value) {
          if (value.kind === 'compaction') {
            entered.resolve();
            await release.promise;
          }
          checkpoint = structuredClone(value);
        },
      },
      extensions: runtimeExtensions({
        lifecycle: [{ handleContextOverflow: () => ({ action: 'recover', through: 1, summary: summary() }) }],
      }),
    },
  );
  agent.replaceMessages([user('old')]);
  const old = collect(agent.run('old prompt'));
  await entered.promise;
  agent.replaceMessages([user('replacement')]);
  const fresh = collect(agent.run('new prompt'));
  await Bun.sleep(0);
  release.resolve();
  await Promise.all([old, fresh]);
  expect(checkpoint?.state.messages?.slice(0, 2)).toEqual([user('replacement'), user('new prompt')]);
  expect(checkpoint?.state.terminal).toBe(true);
  expect(checkpoint?.state.compaction).toBeUndefined();
});

for (const separateInstance of [false, true]) {
  test(`an aborted run cannot overwrite a newer ${separateInstance ? 'shared-store instance' : 'same-instance run'} after it settles`, async () => {
    const writing = deferred(),
      releaseWrite = deferred(),
      recordingAbort = deferred(),
      releaseAbort = deferred();
    let checkpoint: AgentRunCheckpoint | undefined;
    let calls = 0;
    const language = {
      async *stream() {
        if (!calls++) throw overflow();
        yield* textResponse('new result');
      },
    };
    const config = {
      model: 'mock',
      sessionId: 'shared',
      durableStore: {
        loadCheckpoint: () => structuredClone(checkpoint),
        async saveCheckpoint(value: AgentRunCheckpoint) {
          if (value.kind === 'compaction') {
            writing.resolve();
            await releaseWrite.promise;
          }
          checkpoint = structuredClone(value);
        },
      },
      recorder: {
        async recordEvent(event: AgentEvent) {
          if (event.type === 'error') {
            recordingAbort.resolve();
            await releaseAbort.promise;
          }
        },
      },
      extensions: runtimeExtensions({
        lifecycle: [{ handleContextOverflow: () => ({ action: 'recover' as const, through: 1, summary: summary() }) }],
      }),
    };
    const agent = new Cortx(language, config);
    agent.replaceMessages([user('old')]);
    const old = collect(agent.run('old prompt'));
    await writing.promise;
    agent.abort('restart');
    const next = separateInstance ? new Cortx(language, config) : agent;
    if (separateInstance) next.restoreContext({ messages: [user('old')] });
    const fresh = collect(next.run('new prompt'));
    releaseWrite.resolve();
    await recordingAbort.promise;
    await fresh;
    releaseAbort.resolve();
    await old;
    expect(checkpoint?.state.messages?.slice(0, 2)).toEqual([user('old'), user('new prompt')]);
    expect(checkpoint?.state.terminal).toBe(true);
    expect(checkpoint?.state.compaction).toBeUndefined();
    expect(next.messages.slice(0, 2)).toEqual([user('old'), user('new prompt')]);
  });
}

for (const clear of [false, true]) {
  test(`${clear ? 'clearHistory' : 'replaceMessages'} blocks a late old checkpoint from continue; restoreContext explicitly allows resume`, async () => {
    const entered = deferred(),
      release = deferred();
    let checkpoint: AgentRunCheckpoint | undefined;
    let calls = 0;
    const agent = new Cortx(
      {
        async *stream() {
          calls++;
          yield* textResponse('resumed');
        },
      },
      {
        model: 'mock',
        durableStore: {
          loadCheckpoint: () => structuredClone(checkpoint),
          async saveCheckpoint(value) {
            if (value.kind === 'turn_start' && !checkpoint) {
              entered.resolve();
              await release.promise;
            }
            checkpoint = structuredClone(value);
          },
        },
      },
    );
    const old = collect(agent.run('old prompt'));
    await entered.promise;
    if (clear) agent.clearHistory();
    else agent.replaceMessages([user('replacement')]);
    release.resolve();
    await old;
    const oldCheckpoint = structuredClone(checkpoint)!;
    const replacement = agent.messages;
    const before = calls;
    await collect(agent.continue());
    expect(calls).toBe(before);
    expect(agent.messages).toEqual(replacement);
    expect(agent.compaction).toBeUndefined();

    checkpoint = oldCheckpoint;
    agent.restoreContext({ messages: checkpoint.state.messages! });
    await collect(agent.continue());
    expect(calls).toBe(before + 1);
    expect(agent.messages[0]).toEqual(user('old prompt'));
  });
}

test('a current checkpoint commit re-enables same-instance durable continue after replacement', async () => {
  let checkpoint: AgentRunCheckpoint | undefined;
  const requests: LanguageMessage[][] = [];
  const agent = new Cortx(
    mockLanguage([textResponse('resumed')], (request) => requests.push(structuredClone(request.messages))),
    {
      model: 'mock',
      durableStore: {
        loadCheckpoint: () => structuredClone(checkpoint),
        saveCheckpoint: (value) => {
          checkpoint = structuredClone(value);
        },
      },
    },
  );
  agent.replaceMessages([user('replacement')]);
  const run = agent.run('new prompt');
  while (true) {
    const next = await run.next();
    if (next.done) throw new Error('No checkpoint committed');
    if (next.value.type === 'turn_start') break;
  }
  await run.return(undefined);
  await collect(agent.continue());
  expect(requests[0]?.slice(0, 2)).toEqual([user('replacement'), user('new prompt')]);
});

test('repeated compaction sees the old summary, advances history boundary and survives new runs', async () => {
  let calls = 0;
  const seen: LanguageMessage[][] = [];
  const requests: LanguageMessage[][] = [];
  const agent = new Cortx(
    {
      async *stream(request) {
        requests.push(structuredClone(request.messages));
        if (calls++ < 2) throw overflow();
        yield* textResponse('done');
      },
    },
    {
      model: 'mock',
      extensions: runtimeExtensions({
        lifecycle: [
          {
            handleContextOverflow: (input) => {
              seen.push(input.messages);
              return { action: 'recover', through: seen.length, summary: summary() };
            },
          },
        ],
      }),
    },
  );
  agent.replaceMessages([user('one'), user('two')]);
  await collect(agent.run('three'));
  expect(seen[1]).toEqual([...summary(), user('two'), user('three')]);
  await collect(agent.run('four'));
  expect(requests.at(-1)?.[0]).toEqual(summary()[0]);
  expect(JSON.stringify(agent.messages)).not.toContain('summary');
  const snapshot = { messages: agent.messages, compaction: agent.compaction };
  const fork = new Cortx(mockLanguage([textResponse('fork')]), { model: 'mock' });
  fork.restoreContext(snapshot);
  snapshot.compaction!.summary.push(user('pollution'));
  expect(fork.compaction?.summary).toEqual(summary());
  agent.clearHistory();
  expect(agent.compaction).toBeUndefined();
  expect(fork.compaction).toBeDefined();
});

test('compaction rejects a boundary between a tool call and its result', async () => {
  const agent = new Cortx(
    {
      async *stream() {
        throw overflow();
      },
    },
    {
      model: 'mock',
      extensions: runtimeExtensions({
        lifecycle: [{ handleContextOverflow: () => ({ action: 'recover', through: 1, summary: summary() }) }],
      }),
    },
  );
  agent.replaceMessages([
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call', toolName: 'read', input: '{}' }] },
    {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'call', toolName: 'read', output: { type: 'text', value: 'ok' } }],
    },
  ]);
  const events = await collect(agent.run('next'));
  expect(events.some((event) => event.type === 'compaction')).toBe(false);
  expect(agent.compaction).toBeUndefined();
});

for (const failure of ['throw', 'drop-decision']) {
  test('overflow preserves latest decision and fails closed: ' + failure, async () => {
    let attempts = 0;
    const agent = new Cortx({ async *stream() { attempts++; throw overflow(); } }, {
      model: 'mock', extensions: runtimeExtensions({ lifecycle: [{
        handleContextOverflow({ history }) {
          if (failure === 'throw') throw new Error('unavailable');
          return { action: 'recover', through: history.length, summary: [] };
        },
      }] }),
    });
    agent.replaceMessages([user('old decision')]);
    const events = await collect(agent.run('do not modify files'));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'context_overflow' });
    expect(attempts).toBe(1);
    expect(agent.messages.at(-1)).toEqual(user('do not modify files'));
    expect(agent.compaction).toBeUndefined();
  });
}
