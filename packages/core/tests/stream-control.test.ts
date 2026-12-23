import { expect, test } from 'bun:test';
import { cancellableStream } from '../src/stream-control.js';
import { Cortx } from '../src/agent.js';
import { mockLanguage, textResponse } from './conformance/helpers.js';

test('async disposal cancels pending next before waiting for generator cleanup', async () => {
  const operation = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const cleaning = Promise.withResolvers<void>();
  let cancelled = 0;
  let finished = false;
  const stream = cancellableStream(
    (async function* () {
      try {
        await operation.promise;
        yield 'cancelled operation';
      } finally {
        cleaning.resolve();
        await cleanup.promise;
        finished = true;
      }
    })(),
    () => {
      cancelled++;
      operation.resolve();
    },
  );

  const pending = stream.next();
  const disposed = stream[Symbol.asyncDispose]();
  expect(cancelled).toBe(1);
  await cleaning.promise;
  expect(finished).toBe(false);
  cleanup.resolve();
  await disposed;
  expect(finished).toBe(true);
  expect(await pending).toEqual({ value: 'cancelled operation', done: false });
  expect(await stream.next()).toEqual({ value: undefined, done: true });
});

test('async disposal of an exhausted stream does not cancel completed work', async () => {
  let cancelled = 0;
  const stream = cancellableStream(
    (async function* () {
      yield 1;
    })(),
    () => cancelled++,
  );
  expect(await stream.next()).toEqual({ value: 1, done: false });
  expect(await stream.next()).toEqual({ value: undefined, done: true });
  await stream[Symbol.asyncDispose]();
  expect(cancelled).toBe(0);
});

test('async disposal propagates generator cleanup failure', async () => {
  const failure = new Error('cleanup failed');
  let cancelled = 0;
  const stream = cancellableStream(
    (async function* () {
      try {
        yield 1;
      } finally {
        throw failure;
      }
    })(),
    () => cancelled++,
  );
  await stream.next();
  await expect(stream[Symbol.asyncDispose]()).rejects.toBe(failure);
  expect(cancelled).toBe(1);
});

test('await using disposes the stream and waits for asynchronous finally', async () => {
  let cancelled = 0;
  let cleaned = 0;
  {
    await using stream = cancellableStream(
      (async function* () {
        try {
          yield 1;
        } finally {
          await Promise.resolve();
          cleaned++;
        }
      })(),
      () => cancelled++,
    );
    expect(await stream.next()).toEqual({ value: 1, done: false });
  }
  expect(cancelled).toBe(1);
  expect(cleaned).toBe(1);
});

test('disposal after early return does not cancel the next owned operation', async () => {
  let current = new AbortController();
  const stream = cancellableStream(
    (async function* () {
      yield 1;
    })(),
    () => current.abort(),
  );
  await stream.next();
  await stream.return(undefined);
  expect(current.signal.aborted).toBe(true);
  current = new AbortController();
  await stream[Symbol.asyncDispose]();
  expect(current.signal.aborted).toBe(false);
});

test('concurrent disposal cancels only once but all callers await cleanup', async () => {
  const cleanup = Promise.withResolvers<void>();
  const cleaning = Promise.withResolvers<void>();
  let cancelled = 0;
  let completed = 0;
  const stream = cancellableStream(
    (async function* () {
      try {
        yield 1;
      } finally {
        cleaning.resolve();
        await cleanup.promise;
      }
    })(),
    () => cancelled++,
  );
  await stream.next();
  const first = stream[Symbol.asyncDispose]().then(() => completed++);
  const second = stream[Symbol.asyncDispose]().then(() => completed++);
  await cleaning.promise;
  expect(cancelled).toBe(1);
  expect(completed).toBe(0);
  cleanup.resolve();
  await Promise.all([first, second]);
  await stream[Symbol.asyncDispose]();
  expect(cancelled).toBe(1);
  expect(completed).toBe(2);
});

test('disposal after next rejects does not cancel the next owned operation', async () => {
  const failure = new Error('operation failed');
  let current = new AbortController();
  const stream = cancellableStream(
    (async function* () {
      throw failure;
    })(),
    () => current.abort(),
  );
  await expect(stream.next()).rejects.toBe(failure);
  current = new AbortController();
  await stream[Symbol.asyncDispose]();
  expect(current.signal.aborted).toBe(false);
});

test('closing an old Cortx.run iterator again does not abort a reused agent', async () => {
  const agent = new Cortx(mockLanguage([textResponse('first'), textResponse('second')]), { model: 'mock' });
  const first = agent.run('first');
  for await (const event of first) {
    if (event.type === 'text_delta') break;
  }
  const events = [];
  for await (const event of agent.run('second')) {
    events.push(event);
    if (event.type === 'text_delta') await first.return(undefined);
  }
  expect(events.filter((event) => event.type === 'text_delta').map((event) => event.delta)).toEqual(['second']);
  expect(events.some((event) => event.type === 'error')).toBe(false);
  expect(events.some((event) => event.type === 'turn_end')).toBe(true);
});
