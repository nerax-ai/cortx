import { expect, test } from 'bun:test';
import { agentLoop } from '../../src/loop.js';
import { createEmptyAgentRuntimeExtensions, type Tool } from '@cortx-ai/sdk';

test('duplicate tool names across host and extensions fail before any provider request or execution', async () => {
  let requested = 0,
    executed = 0;
  const tool: Tool = {
    name: 'inspect',
    inputSchema: {},
    execute: async () => {
      executed++;
      return { success: true };
    },
  };
  const extensions = createEmptyAgentRuntimeExtensions();
  extensions.tools.push({ ...tool });
  const loop = agentLoop({
    model: 'mock',
    language: {
      async *stream() {
        requested++;
      },
    },
    tools: [tool],
    extensions,
  });
  await expect(loop.next()).rejects.toThrow('Duplicate tool name: inspect');
  expect(requested).toBe(0);
  expect(executed).toBe(0);
});
