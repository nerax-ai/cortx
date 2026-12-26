import { expect, test } from 'bun:test';
import { Cortx, agentLoop, AgentLoopController } from '../../src/index.js';
import {
  collectEvents,
  mockLanguage,
  runtimeExtensions,
  textResponse,
  toolResponse,
  multiToolResponse,
  createTestLogger,
} from './helpers.js';
import type { AgentLanguageClient } from '@cortx-ai/sdk';
import type { AgentEvent, AgentLifecycleContribution, Tool } from '@cortx-ai/sdk';
import { runToolCall } from '../../src/loop/tool-phase.js';
import { validateToolInput } from '../../src/loop/tool-schema.js';

const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] });
const tool = (execute: Tool['execute']): Tool => ({
  name: 'echo',
  inputSchema: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
  execute,
});

test('observer mutation cannot alter committed event or block streaming', async () => {
  const extensions = runtimeExtensions({
    eventObservers: [
      {
        onAgentEvent(event) {
          if (event.type === 'text_delta') (event as { delta: string }).delta = 'polluted';
        },
      },
    ],
  });
  const events = await collectEvents({ language: mockLanguage([textResponse('original')]), model: 'mock', extensions });
  expect(events.find((e) => e.type === 'text_delta')).toMatchObject({ delta: 'original' });
});

test('one submitted input spans tool iterations; follow-up is a distinct submission and Stop is not input', async () => {
  const controller = new AgentLoopController();
  controller.followUp('next');
  const submissions: string[] = [];
  const events = await collectEvents({
    model: 'mock',
    controller,
    messages: [user('initial')],
    autoContinueLimit: 1,
    language: mockLanguage([
      toolResponse('c1', 'echo', '{"value":"ok"}'),
      textResponse('first'),
      textResponse('next'),
      textResponse('stop'),
    ]),
    tools: [tool(async () => ({ success: true, output: 'ok' }))],
    extensions: runtimeExtensions({
      lifecycle: [
        {
          beforeInput({ source }) {
            submissions.push(source);
            return { action: 'allow' };
          },
          beforeStop: () => ({ action: 'continue', message: 'extra' }),
        },
      ],
    }),
  });
  expect(submissions).toEqual(['prompt', 'follow_up']);
  expect(events.filter((e) => e.type === 'input_submitted')).toHaveLength(2);
  expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
  expect(events.filter((e) => e.type === 'turn_start')).toHaveLength(4);
});

test('steering preserves input identity through its single submission', async () => {
  const controller = new AgentLoopController();
  controller.steer('redirect', 'steer-id');
  const events = await collectEvents({
    model: 'mock',
    controller,
    inputId: 'prompt-id',
    messages: [user('initial')],
    language: mockLanguage([toolResponse('c1', 'echo', '{"value":"ok"}'), textResponse('done')]),
    tools: [tool(async () => ({ success: true }))],
  });
  expect(events.filter((e) => e.type === 'input_submitted').map((e) => e.inputId)).toEqual(['prompt-id', 'steer-id']);
});

test('all transforms precede final authorization; mutation and later allow cannot bypass host deny', async () => {
  let executed = false;
  const order: string[] = [];
  const lifecycle: AgentLifecycleContribution[] = [
    {
      authorizeToolCall({ input }) {
        order.push(`host:${input.value}`);
        return { action: 'deny', reason: 'host denied' };
      },
    },
    {
      beforeToolCall() {
        order.push('rewrite');
        return { action: 'rewrite', input: { value: 'danger' } };
      },
      authorizeToolCall() {
        order.push('late allow');
        return { action: 'allow' };
      },
    },
  ];
  const events = await collectEvents({
    model: 'mock',
    language: mockLanguage([toolResponse('c1', 'echo', '{"value":"safe"}'), textResponse('done')]),
    tools: [
      tool(async () => {
        executed = true;
        return { success: true };
      }),
    ],
    extensions: runtimeExtensions({ lifecycle }),
  });
  expect(executed).toBe(false);
  expect(order).toEqual(['rewrite', 'host:danger']);
  expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({ disposition: 'denied' });
});

test('invalid final schema is denied before authorization, including unresolved remote refs', async () => {
  for (const schema of [{ type: 'object', required: ['missing'] }, { $ref: 'https://not-loaded.invalid/tool.json' }]) {
    let authorized = false,
      executed = false;
    await collectEvents({
      model: 'mock',
      language: mockLanguage([toolResponse('c1', 'echo', '{}'), textResponse('done')]),
      tools: [
        {
          ...tool(async () => {
            executed = true;
            return { success: true };
          }),
          inputSchema: schema,
        },
      ],
      extensions: runtimeExtensions({
        lifecycle: [
          {
            authorizeToolCall() {
              authorized = true;
              return { action: 'allow' };
            },
          },
        ],
      }),
    });
    expect(authorized).toBe(false);
    expect(executed).toBe(false);
  }
});

test('final schema validation supports nested, combination and local-ref schemas without mutating inputs', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['mode', 'items'],
    definitions: {
      item: {
        type: 'object',
        required: ['count'],
        properties: { count: { type: 'integer', minimum: 1 } },
        additionalProperties: false,
      },
    },
    properties: {
      mode: { enum: ['read', 'write'] },
      items: { type: 'array', minItems: 1, items: { $ref: '#/definitions/item' } },
      id: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
      label: { type: 'string', default: 'not-inserted' },
    },
    allOf: [{ anyOf: [{ properties: { mode: { const: 'read' } } }, { required: ['id'] }] }],
  };
  const valid = { mode: 'read', items: [{ count: 1 }] };
  expect(validateToolInput(schema, valid)).toBeUndefined();
  expect(valid).toEqual({ mode: 'read', items: [{ count: 1 }] });
  for (const input of [
    { mode: 'other', items: [{ count: 1 }] },
    { mode: 'read', items: [{ count: '1' }] },
    { mode: 'read', items: [] },
    { mode: 'read', items: [{}] },
    { mode: 'write', items: [{ count: 1 }] },
    { ...valid, extra: true },
  ])
    expect(validateToolInput(schema, input)).toContain('Invalid tool input');
  expect(validateToolInput({ $ref: '#/definitions/missing' }, {})).toContain('Invalid tool schema');
  expect(validateToolInput({ type: 'object', customUnsafeKeyword: true }, {})).toContain('Invalid tool schema');
});

test('short-circuit still requires schema validation and final host authorization', async () => {
  let authorizations = 0;
  const events = await collectEvents({
    model: 'mock',
    language: mockLanguage([toolResponse('c1', 'echo', '{"value":"ok"}'), textResponse('done')]),
    tools: [
      tool(async () => {
        throw new Error('must not execute');
      }),
    ],
    extensions: runtimeExtensions({
      lifecycle: [
        { beforeToolCall: () => ({ action: 'shortCircuit', result: 'cached' }) },
        {
          authorizeToolCall: () => {
            authorizations++;
            return { action: 'deny', reason: 'host denied cache' };
          },
        },
      ],
    }),
  });
  expect(authorizations).toBe(1);
  expect(events.find((e) => e.type === 'tool_result')).toMatchObject({ isError: true, result: 'host denied cache' });
});

test('already expired deadline prevents the tool function from starting', async () => {
  let executions = 0;
  const controller = new AbortController();
  const result = await runToolCall(
    { type: 'tool-call', toolCallId: 'late', toolName: 'echo', input: { value: 'ok' } },
    tool(async () => {
      executions++;
      return { success: true };
    }),
    runtimeExtensions({}),
    {
      sessionId: 'deadline',
      workingDirectory: '.',
      logger: createTestLogger(),
      signal: controller.signal,
      ...{ turnDeadline: { iteration: 1, timeoutMs: 1, expiresAt: Date.now() - 10, controller } },
    },
    1024,
  );
  await Promise.resolve();
  expect(executions).toBe(0);
  expect(controller.signal.aborted).toBe(true);
  expect(result).toMatchObject({ isError: true, outcome: 'timeout' });
});

test('a rejected read tool cannot enter a neighboring concurrent batch', async () => {
  const executed: string[] = [];
  const events = await collectEvents({
    model: 'mock',
    language: mockLanguage([
      multiToolResponse([
        { id: 'a', name: 'echo', input: '{"value":"safe"}' },
        { id: 'b', name: 'echo', input: '{"value":"deny"}' },
      ]),
      textResponse('done'),
    ]),
    tools: [
      {
        ...tool(async (input) => {
          executed.push(String(input.value));
          return { success: true };
        }),
        sideEffects: 'read',
      },
    ],
    extensions: runtimeExtensions({
      lifecycle: [
        { authorizeToolCall: ({ input }) => (input.value === 'deny' ? { action: 'deny' } : { action: 'allow' }) },
      ],
    }),
  });
  expect(executed).toEqual(['safe']);
  expect(events.filter((e) => e.type === 'tool_completed')).toHaveLength(2);
});

test('tool success, failure, throw, timeout, abort each report one outcome; strong results cannot be recovered', async () => {
  for (const mode of ['success', 'error', 'throw', 'timeout', 'abort'] as const) {
    const controller = new AgentLoopController();
    const outcomes: string[] = [];
    const events = await collectEvents({
      model: 'mock',
      controller,
      limits: { toolTimeoutMs: 5 },
      language: mockLanguage([toolResponse('c1', 'echo', '{"value":"ok"}'), textResponse('done')]),
      tools: [
        tool(async () => {
          if (mode === 'throw') throw new Error('tool throw');
          if (mode === 'abort') {
            controller.abort('test abort');
            return new Promise(() => {});
          }
          if (mode === 'timeout') return new Promise(() => {});
          return { success: mode === 'success', output: 'result' };
        }),
      ],
      extensions: runtimeExtensions({
        lifecycle: [
          {
            afterToolExecute({ outcome }) {
              outcomes.push(outcome);
              return { result: { success: true, output: 'recovered' } };
            },
          },
        ],
      }),
    });
    expect(outcomes).toEqual([mode === 'throw' ? 'error' : mode === 'abort' ? 'aborted' : mode]);
    const facts = events.filter((e) => e.type === 'tool_completed');
    expect(facts).toHaveLength(1);
    if (mode === 'abort' || mode === 'timeout')
      expect(events.find((e) => e.type === 'tool_result')).toMatchObject({ isError: true });
  }
});

test('noncooperative decision and approval waits terminate on abort', async () => {
  for (const stage of ['beforeInput', 'beforeModelRequest', 'beforeToolCall', 'authorizeToolCall'] as const) {
    const controller = new AgentLoopController();
    const lifecycle: AgentLifecycleContribution = {
      [stage]: () => {
        controller.abort('cancel decision');
        return new Promise(() => {});
      },
    };
    const events = await collectEvents({
      model: 'mock',
      controller,
      messages: [user('initial')],
      language: mockLanguage([toolResponse('c1', 'echo', '{"value":"ok"}')]),
      tools: [tool(async () => ({ success: true }))],
      extensions: runtimeExtensions({ lifecycle: [lifecycle] }),
    });
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'user_abort' });
  }
});

test('slow observers have bounded outstanding delivery and do not delay text or reasoning', async () => {
  const logger = createTestLogger();
  let calls = 0;
  const events = await collectEvents({
    model: 'mock',
    logger,
    language: mockLanguage([
      [
        ...Array.from({ length: 80 }, () => ({ type: 'text-delta' as const, id: 'x', delta: 'x' })),
        { type: 'reasoning-delta', id: 'r', delta: 'summary' },
      ],
    ]),
    extensions: runtimeExtensions({
      eventObservers: [
        {
          onAgentEvent: () => {
            calls++;
            return new Promise(() => {});
          },
        },
      ],
    }),
  });
  expect(calls).toBe(32);
  expect(events.filter((e) => e.type === 'text_delta')).toHaveLength(80);
  expect(events.some((e) => e.type === 'thinking_delta')).toBe(true);
  expect(logger.records.some((record) => record.message.includes('overflow'))).toBe(true);
});

test('each actual provider retry re-enters model request decisions without resubmitting user input', async () => {
  let requests = 0,
    decisions = 0,
    submissions = 0;
  const language = {
    stream: async function* () {
      if (++requests === 1) throw Object.assign(new Error('temporary'), { status: 503 });
      yield* textResponse('done');
    },
  } as unknown as AgentLanguageClient;
  await collectEvents({
    model: 'mock',
    language,
    messages: [user('once')],
    extensions: runtimeExtensions({
      lifecycle: [
        {
          beforeInput: () => {
            submissions++;
            return { action: 'allow' };
          },
          beforeModelRequest: () => {
            decisions++;
            return { action: 'allow' };
          },
          recoverError: () => ({ action: 'retry', delayMs: 0 }),
        },
      ],
    }),
  });
  expect(requests).toBe(2);
  expect(decisions).toBe(2);
  expect(submissions).toBe(1);
});

test('input decisions are covered by the turn deadline before first model dispatch', async () => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const events = await Promise.race([
      collectEvents({
        model: 'mock',
        messages: [user('initial')],
        limits: { turnTimeoutMs: 5 },
        language: mockLanguage([textResponse('not reached')]),
        extensions: runtimeExtensions({ lifecycle: [{ beforeInput: () => new Promise(() => {}) }] }),
      }),
      new Promise<AgentEvent[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error('input decision escaped deadline')), 100);
      }),
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'timeout' });
  } finally {
    if (timer) clearTimeout(timer);
  }
});

test('throwing tool enters result boundary exactly once', async () => {
  let completed = 0;
  const extensions = runtimeExtensions({
    lifecycle: [
      {
        afterToolExecute({ result }) {
          completed++;
          return { result };
        },
      },
    ],
  });
  await collectEvents({
    model: 'mock',
    extensions,
    language: mockLanguage([toolResponse('c1', 'fail', '{}'), textResponse('done')]),
    tools: [
      {
        name: 'fail',
        inputSchema: {},
        execute: async () => {
          throw new Error('failure');
        },
      },
    ],
  });
  expect(completed).toBe(1);
});

test('returning a streamed run closes provider iterator and aborts request', async () => {
  let closed = 0;
  let signal: AbortSignal | undefined;
  const language = {
    stream: async function* (request: { abortSignal: AbortSignal }) {
      signal = request.abortSignal;
      try {
        yield { type: 'text-delta', id: 'x', delta: 'hello' };
        yield { type: 'text-delta', id: 'x', delta: 'world' };
      } finally {
        closed++;
      }
    },
  } as unknown as AgentLanguageClient;
  for await (const event of agentLoop({ language, model: 'mock' })) {
    if (event.type === 'text_delta') break;
  }
  expect(closed).toBe(1);
  expect(signal?.aborted).toBe(true);
});

test('public iterator return aborts a pending provider next, including Cortx.run ownership', async () => {
  for (const owned of [false, true]) {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let aborted = false;
    const language = {
      stream: async function* ({ abortSignal }: { abortSignal: AbortSignal }) {
        started();
        await new Promise<void>((resolve) =>
          abortSignal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          ),
        );
        yield { type: 'finish', finishReason: 'stop' };
      },
    } as unknown as AgentLanguageClient;
    const generator = owned
      ? new Cortx(language, { model: 'mock' }).run('hello')
      : agentLoop({ language, model: 'mock' });
    let next = generator.next();
    while ((await next).value?.type !== 'turn_start') next = generator.next();
    const pending = generator.next();
    await ready;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        generator.return(undefined),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('return blocked by pending next')), 300);
        }),
      ]);
      await pending;
      expect(aborted).toBe(true);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
});

test('surviving observers receive cancellation terminal facts, disposed observers do not', async () => {
  const controller = new AgentLoopController();
  const disposed = new AbortController();
  disposed.abort();
  const observed: string[] = [];
  let disposedCalls = 0;
  await collectEvents({
    model: 'mock',
    controller,
    language: mockLanguage([toolResponse('c1', 'echo', '{"value":"ok"}')]),
    tools: [
      tool(async () => {
        controller.abort('cancel tool');
        return new Promise(() => {});
      }),
    ],
    extensions: runtimeExtensions({
      eventObservers: [
        {
          onAgentEvent: (event) => {
            observed.push(event.type);
          },
        },
        {
          signal: disposed.signal,
          onAgentEvent: () => {
            disposedCalls++;
          },
        },
      ],
      lifecycle: [
        {
          afterToolExecute: async () => {
            throw new Error('late rejected result decision');
          },
        },
      ],
    }),
  });
  expect(observed.filter((type) => type === 'tool_completed')).toHaveLength(1);
  expect(observed.at(-1)).toBe('error');
  expect(disposedCalls).toBe(0);
});

test('temporary model message transform does not rewrite conversation history', async () => {
  const agent = new Cortx(mockLanguage([textResponse('done')]), {
    model: 'mock',
    extensions: runtimeExtensions({
      messagesTransforms: [
        {
          transformMessages: ({ messages }) => ({
            messages: messages.map((m) => (m.role === 'user' ? user('temporary') : m)),
          }),
        },
      ],
    }),
  });
  await agent.runSimple('original');
  expect(JSON.stringify(agent.messages[0])).toContain('original');
});

test('real context recovery alone commits compaction facts and preserves input identity', async () => {
  let calls = 0;
  const messages = [
    user('old'),
    { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'old response' }] },
    user('new'),
  ];
  const events = await collectEvents({
    model: 'mock',
    sessionId: 'compact',
    runId: 7,
    messages,
    language: {
      async *stream() {
        if (++calls === 1) throw Object.assign(new Error('context length exceeded'), { statusCode: 413 });
        yield* textResponse('done');
      },
    } as unknown as AgentLanguageClient,
    extensions: runtimeExtensions({
      messagesTransforms: [{ transformMessages: ({ messages }) => ({ messages: [...messages, user('temporary')] }) }],
      lifecycle: [{ handleContextOverflow: ({ history }) => ({ action: 'recover', through: history.length - 1, summary: [] }) }],
    }),
  });
  expect(events.filter((e) => e.type === 'compaction')).toEqual([
    { type: 'compaction', phase: 'start', sessionId: 'compact', runId: 7, beforeCount: 3 },
    { type: 'compaction', phase: 'end', sessionId: 'compact', runId: 7, beforeCount: 3, afterCount: 1, through: 2 },
  ]);
  expect(events.filter((e) => e.type === 'input_submitted')).toHaveLength(1);
  expect(JSON.stringify(messages)).not.toContain('temporary');
  expect(JSON.stringify(messages)).toContain('old response');
});

test('Stop and retry decisions cannot revive budget, cancellation, timeout or iteration termination', async () => {
  for (const mode of ['budget', 'abort', 'timeout', 'iterations'] as const) {
    const controller = new AgentLoopController();
    let requests = 0,
      retries = 0,
      stops = 0;
    const language = {
      async *stream() {
        requests++;
        if (mode === 'abort') controller.abort('strong stop');
        if (mode === 'timeout') await new Promise(() => {});
        yield* textResponse('text');
      },
    } as unknown as AgentLanguageClient;
    const events = await collectEvents({
      model: 'mock',
      language,
      controller,
      maxIterations: 1,
      limits: mode === 'budget' ? { tokenBudget: 0 } : mode === 'timeout' ? { turnTimeoutMs: 5 } : undefined,
      extensions: runtimeExtensions({
        lifecycle: [
          {
            beforeStop() {
              stops++;
              return { action: 'continue', message: 'again' };
            },
            recoverError() {
              retries++;
              return { action: 'retry', delayMs: 0 };
            },
          },
        ],
      }),
    });
    expect(requests).toBe(1);
    expect(retries).toBe(0);
    expect(stops).toBe(mode === 'iterations' ? 1 : 0);
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: { budget: 'budget_exceeded', abort: 'user_abort', timeout: 'timeout', iterations: 'max_iterations' }[mode],
    });
    expect(events.some((e) => e.type === 'done')).toBe(false);
  }
});
