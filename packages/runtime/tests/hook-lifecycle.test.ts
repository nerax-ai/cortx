import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CortxHostScope } from '../src/host-scope.js';
import { installAgentPlugin, manageAgentPlugin } from '../src/assets/agent-plugin-registry.js';
import { createCommandHookRunner, commandHookLifecycles } from '../src/assets/hook-runner.js';
import {
  collectEvents,
  mockLanguage,
  runtimeExtensions,
  textResponse,
  toolResponse,
  textOfMessage,
} from '../../core/tests/conformance/helpers.js';
import type { AgentEvent, Tool, LanguageMessage } from '@cortx-ai/sdk';
import { agentLoop, AgentLoopController } from '../../core/src/index.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture(events: Record<string, string[]>) {
  const root = await mkdtemp(join(tmpdir(), 'cortx-hook-compose-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  const hooks: Record<string, unknown> = {};
  for (const [event, scripts] of Object.entries(events)) {
    hooks[event] = [
      {
        hooks: scripts.map((script) => ({
          type: 'command',
          command: process.execPath,
          args: ['-e', script],
          ...(event === 'Notification' ? { async: true } : {}),
        })),
      },
    ];
  }
  await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'fixture', hooks: { hooks } }));
  const registryPath = join(root, 'inventory.json');
  const installation = await installAgentPlugin({ registryPath, sourcePath: source });
  const trusted = await manageAgentPlugin({
    registryPath,
    id: installation.id,
    change: { trust: { granted: true, fingerprint: installation.fingerprint! } },
  });
  const scope = new CortxHostScope('composition', 'session');
  cleanups.push(() => scope.close());
  const diagnostics: string[] = [];
  const runner = createCommandHookRunner({
    registryPath,
    scope,
    cwd: root,
    env: {},
    shell: '/bin/sh',
    authorize: () => true,
    onDiagnostic: (d) => diagnostics.push(d.code),
  });
  return {
    root,
    runner,
    scope,
    installation,
    trusted,
    diagnostics,
    lifecycle: commandHookLifecycles(runner, [trusted]),
  };
}
const output = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value))})`;
const rewrite = (value: unknown) =>
  output({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { value } } });
const user = (text: string): LanguageMessage => ({ role: 'user', content: [{ type: 'text', text }] });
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

test('real installed command rewrite is checked against final schema and host authorization', async () => {
  for (const invalid of [true, false]) {
    const f = await fixture({ PreToolUse: [rewrite(invalid ? 3 : 'rewritten')] });
    let calls = 0;
    const authorized: unknown[] = [];
    const events = await collectEvents({
      model: 'mock',
      maxIterations: 1,
      language: mockLanguage([toolResponse('c1', 'echo', '{"value":"original"}')]),
      tools: [
        tool(async () => {
          calls++;
          return { success: true, output: 'done' };
        }),
      ],
      extensions: runtimeExtensions({
        lifecycle: [
          ...f.lifecycle,
          {
            authorizeToolCall(input) {
              authorized.push(input.input);
              return { action: 'deny', reason: 'host denied final candidate' };
            },
          },
        ],
      }),
    });
    expect(calls).toBe(0);
    expect(authorized).toEqual(invalid ? [] : [{ value: 'rewritten' }]);
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      disposition: invalid ? 'invalid_input' : 'denied',
    });
    expect(events.filter((e) => e.type === 'error' && e.code === 'max_iterations')).toHaveLength(1);
  }
});
test('invalid synchronous command output fails closed before external tool effects', async () => {
  for (const script of ["console.log('{bad')", "console.log('{}');process.exit(1)", output({ hookSpecificOutput: { hookEventName: 'Stop' } })]) {
    const f = await fixture({ PreToolUse: [script] });
    let effects = 0;
    await collectEvents({ model: 'mock', maxIterations: 1,
      language: mockLanguage([toolResponse('c1', 'echo', '{"value":"original"}')]),
      tools: [tool(async () => { effects++; return { success: true }; })],
      extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
    });
    expect(effects).toBe(0);
    expect(f.diagnostics).toHaveLength(1);
  }
});
test('declaration order is preserved beyond lexicographic resource order; one deny stops later handlers', async () => {
  const scripts = Array.from(
    { length: 12 },
    (_, i) =>
      `let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',updatedInput:{value:JSON.parse(s).tool_input.value+'-${i}'}}})));`,
  );
  const f = await fixture({ PreToolUse: scripts });
  const inputs: unknown[] = [];
  await collectEvents({
    model: 'mock',
    maxIterations: 1,
    language: mockLanguage([toolResponse('c1', 'echo', '{"value":"start"}')]),
    tools: [
      tool(async (input) => {
        inputs.push(input);
        return { success: true, output: 'done' };
      }),
    ],
    extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
  });
  expect(inputs).toEqual([{ value: 'start-0-1-2-3-4-5-6-7-8-9-10-11' }]);
  const denied = await fixture({
    PreToolUse: [
      output({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } }),
      `require('fs').writeFileSync('forbidden','yes');${rewrite('escape')}`,
    ],
  });
  let calls = 0;
  await collectEvents({
    model: 'mock',
    maxIterations: 1,
    language: mockLanguage([toolResponse('c1', 'echo', '{"value":"start"}')]),
    tools: [
      tool(async () => {
        calls++;
        return { success: true };
      }),
    ],
    extensions: runtimeExtensions({ lifecycle: denied.lifecycle }),
  });
  expect(calls).toBe(0);
  expect(await readFile(join(denied.root, 'forbidden')).catch(() => null)).toBeNull();
});
test('input context uses the submitted message seam once, without modifying existing history', async () => {
  const f = await fixture({
    UserPromptSubmit: [
      output({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'hook context' } }),
    ],
  });
  const history = [
    user('old'),
    { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'old answer' }] },
    user('new'),
  ];
  const before = structuredClone(history);
  const observed: LanguageMessage[][] = [];
  const events = await collectEvents({
    model: 'mock',
    messages: history,
    language: mockLanguage([textResponse('done')], (r) => observed.push(structuredClone(r.messages))),
    extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
  });
  expect(history.slice(0, 2)).toEqual(before.slice(0, 2));
  expect(textOfMessage(observed[0]![0]!)).toBe('old');
  expect(textOfMessage(observed[0]!.at(-1)!)).toBe('newhook context');
  expect(events.filter((e) => e.type === 'input_submitted')).toHaveLength(1);
});
test('Stop block and exit 2 share Core continuation budget and never resubmit user input', async () => {
  for (const script of [
    output({ decision: 'block', reason: 'one more' }),
    "process.stderr.write('one more');process.exit(2)",
  ]) {
    const f = await fixture({ Stop: [script] });
    let requests = 0;
    const events = await collectEvents({
      model: 'mock',
      messages: [user('initial')],
      autoContinueLimit: 2,
      language: mockLanguage([textResponse('done')], () => requests++),
      extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
    });
    expect(requests).toBe(3);
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'input_submitted')).toHaveLength(1);
  }
});
test('post tool hooks split real success/failure and context preserves committed tool facts', async () => {
  for (const success of [true, false]) {
    const f = await fixture({
      PostToolUse: [
        `require('fs').appendFileSync('success','1');${output({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'post success' } })}`,
      ],
      PostToolUseFailure: [
        `require('fs').appendFileSync('failure','1');${output({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: 'post failure' } })}`,
      ],
    });
    let calls = 0;
    const events = await collectEvents({
      model: 'mock',
      maxIterations: 1,
      language: mockLanguage([toolResponse('c1', 'echo', '{"value":"ok"}')]),
      tools: [
        tool(async () => {
          calls++;
          return { success, output: { original: 42 }, details: { privateHostFact: 1 } };
        }),
      ],
      extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
    });
    expect(calls).toBe(1);
    expect(await readFile(join(f.root, success ? 'success' : 'failure'), 'utf8')).toBe('1');
    expect(await readFile(join(f.root, success ? 'failure' : 'success')).catch(() => null)).toBeNull();
    const terminal = events.find((e) => e.type === 'tool_result');
    expect(JSON.stringify(terminal)).toContain('original');
    expect(JSON.stringify(terminal)).toContain(success ? 'post success' : 'post failure');
  }
});
test('invalid post-tool output reports failure without undoing an already executed tool', async () => {
  const f = await fixture({ PostToolUse: [output({ decision: 'block', reason: 'too late' })] });
  let calls = 0;
  const events = await collectEvents({
    model: 'mock',
    maxIterations: 1,
    language: mockLanguage([toolResponse('c1', 'echo', '{"value":"ok"}')]),
    tools: [
      tool(async () => {
        calls++;
        return { success: true, output: 'committed' };
      }),
    ],
    extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
  });
  expect(calls).toBe(1);
  expect(f.diagnostics).toEqual(['protocol']);
  expect(JSON.stringify(events.find((e) => e.type === 'tool_result'))).toContain('committed');
});
test('actual tool timeout reports failure through live run; whole-run cancellation never spawns notification', async () => {
  for (const abortRun of [false, true]) {
    const f = await fixture({
      PostToolUseFailure: ["require('fs').writeFileSync('failure-observed','yes')"],
    });
    const controller = new AgentLoopController();
    let toolCalls = 0;
    let modelCalls = 0;
    const events = await collectEvents({
      model: 'mock',
      controller,
      limits: { toolTimeoutMs: 20 },
      language: mockLanguage(
        [toolResponse('c1', 'echo', '{"value":"ok"}'), textResponse('continued after timeout')],
        () => modelCalls++,
      ),
      tools: [
        tool(async () => {
          toolCalls++;
          if (abortRun) controller.abort('cancel whole run');
          return new Promise<never>(() => {});
        }),
      ],
      extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
    });
    expect(toolCalls).toBe(1);
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      disposition: 'executed',
      outcome: abortRun ? 'aborted' : 'timeout',
    });
    expect(f.diagnostics).toEqual(abortRun ? ['aborted'] : []);
    expect(await readFile(join(f.root, 'failure-observed'), 'utf8').catch(() => null)).toBe(abortRun ? null : 'yes');
    expect(modelCalls).toBe(abortRun ? 1 : 2);
    expect(events.filter((e) => e.type === 'error' && e.code === 'user_abort')).toHaveLength(abortRun ? 1 : 0);
  }
});
test('cancelled Core turn cannot be revived by a pending Stop command', async () => {
  const f = await fixture({
    Stop: [
      `require('fs').writeFileSync('started','yes');setTimeout(()=>${output({ decision: 'block', reason: 'revive' })},500)`,
    ],
  });
  const controller = new AgentLoopController();
  let requests = 0;
  const events: AgentEvent[] = [];
  const running = (async () => {
    for await (const event of agentLoop({
      model: 'mock',
      controller,
      language: mockLanguage([textResponse('done')], () => requests++),
      extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
    }))
      events.push(event);
  })();
  for (let i = 0; i < 200; i++) {
    if (await readFile(join(f.root, 'started')).catch(() => null)) break;
    await Bun.sleep(3);
  }
  controller.abort('cancel hook');
  await running;
  await f.scope.close();
  expect(requests).toBe(1);
  expect(events.filter((e) => e.type === 'error' && e.code === 'user_abort')).toHaveLength(1);
  expect(events.filter((e) => e.type === 'done')).toHaveLength(0);
});
test('Core turn deadline cancels a pending Stop process without a second continuation loop', async () => {
  const f = await fixture({
    Stop: [
      `require('fs').writeFileSync('pid',String(process.pid));setTimeout(()=>${output({ decision: 'block', reason: 'revive' })},500)`,
    ],
  });
  let requests = 0;
  const events = await collectEvents({
    model: 'mock',
    limits: { turnTimeoutMs: 80 },
    language: mockLanguage([textResponse('done')], () => requests++),
    extensions: runtimeExtensions({ lifecycle: f.lifecycle }),
  });
  await f.scope.close();
  const pid = Number(await readFile(join(f.root, 'pid'), 'utf8'));
  expect(requests).toBe(1);
  expect(events.filter((e) => e.type === 'error' && e.code === 'timeout')).toHaveLength(1);
  expect(() => process.kill(pid, 0)).toThrow();
});
test('a pending async notification does not block text/reasoning streaming or start another run', async () => {
  const f = await fixture({ Notification: [`setTimeout(()=>console.log('observed'),500)`] });
  const resource = f.installation.plugin.resources.find((r) => r.kind === 'hook')!;
  let completion: Promise<unknown> | undefined,
    settled = false,
    requests = 0;
  const events = await collectEvents({
    model: 'mock',
    language: mockLanguage(
      [
        [
          { type: 'reasoning-start', id: 'r' },
          { type: 'reasoning-delta', id: 'r', delta: 'summary' },
          { type: 'reasoning-end', id: 'r' },
          ...textResponse('streamed'),
        ],
      ],
      () => requests++,
    ),
    extensions: runtimeExtensions({
      eventObservers: [
        {
          onAgentEvent(event) {
            if (event.type !== 'turn_start' || completion) return;
            completion = f.runner.notify(
              {
                installId: f.installation.id,
                resourceId: resource.id,
                contentKey: f.installation.contentKey!,
                fingerprint: f.installation.fingerprint!,
              },
              {
                session_id: 'actual-observer-session',
                run_id: 1,
                cwd: f.root,
                transcript_path: null,
                hook_event_name: 'Notification',
                notification_type: 'status',
                message: 'working',
              },
            ).completion;
            void completion.then(
              () => {
                settled = true;
              },
              () => {
                settled = true;
              },
            );
            return completion.then(() => undefined);
          },
        },
      ],
    }),
  });
  expect(completion).toBeDefined();
  expect(settled).toBe(false);
  expect(requests).toBe(1);
  expect(events.some((e) => e.type === 'text_delta')).toBe(true);
  expect(events.some((e) => e.type === 'thinking_delta')).toBe(true);
  expect(await completion).toEqual({ action: 'allow', message: 'observed' });
  expect(settled).toBe(true);
});
