import { expect, test } from 'bun:test';
import { AgentLoopController } from '../../src/index.js';
import { collectEvents, mockLanguage, runtimeExtensions, textResponse, toolResponse } from './helpers.js';

test('request tool snapshot is the executed tool snapshot, with final schema and authorization', async () => {
  let executed = 0;
  const events = await collectEvents({
    model: 'mock',
    language: mockLanguage([toolResponse('a', 'dynamic', '{"value":"ok"}'), textResponse('done')]),
    extensions: runtimeExtensions({
      lifecycle: [
        {
          beforeModelRequest: ({ tools }) => ({
            action: 'rewriteTools',
            tools: [
              ...tools,
              {
                name: 'dynamic',
                inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
                execute: async () => {
                  executed++;
                  return { success: true };
                },
              },
            ],
          }),
        },
      ],
    }),
  });
  expect(executed).toBe(1);
  expect(events.some((event) => event.type === 'tool_completed' && event.disposition === 'executed')).toBe(true);
});

test('tool timeout notification retains live run signal; global abort never revives it', async () => {
  for (const abortRun of [false, true]) {
    const controller = new AgentLoopController();
    let notificationAborted: boolean | undefined;
    await collectEvents({
      model: 'mock',
      controller,
      limits: { toolTimeoutMs: 5, turnTimeoutMs: 100 },
      language: mockLanguage([toolResponse('a', 'slow', '{}'), textResponse('done')]),
      tools: [
        {
          name: 'slow',
          inputSchema: { type: 'object' },
          execute: async () => {
            if (abortRun) controller.abort('stop');
            return new Promise(() => {});
          },
        },
      ],
      extensions: runtimeExtensions({
        lifecycle: [
          {
            afterToolExecute: (input) => {
              notificationAborted = input.signal.aborted;
              return { result: input.result };
            },
          },
        ],
      }),
    });
    expect(notificationAborted).toBeDefined();
    expect(notificationAborted).toBe(abortRun);
  }
});
