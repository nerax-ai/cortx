import { expect, test } from 'bun:test';
import { Cortx } from '../src/agent.js';
import { mockLanguage, textResponse, toolResponse } from './conformance/helpers.js';

test('public headless Core reports unavailable instead of waiting for an absent UI', async () => {
  let output: unknown;
  const cortx = new Cortx(mockLanguage([toolResponse('ask-1', 'ask', '{}'), textResponse('done')]), {
    model: 'fixture', tools: [{ name: 'ask', inputSchema: { type: 'object', properties: {} }, execute: async (_input, ctx) => {
      try { output = await ctx.askUser!('Continue?'); }
      catch (error) { output = (error as Error).message; }
      return { success: true, output };
    } }],
  });
  const run = (async () => { for await (const _event of cortx.run('ask')) {} })();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([run, new Promise<void>(resolve => { timeout = setTimeout(resolve, 100); })]);
    expect(output).toBe('UI interaction unavailable');
  } finally { clearTimeout(timeout); cortx.abort('Fixture finished'); await run; }
});
