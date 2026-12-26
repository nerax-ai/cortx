import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageClient } from '@synax-ai/core';
import { CortxRuntime, type CortxRuntimeOptions } from '../src/runtime.js';
import {
  installAgentPlugin,
  manageAgentPlugin,
  observeAgentPluginInventory,
} from '../src/assets/agent-plugin-registry.js';
import { FileDurableRunStore } from '../src/durable/file-store.js';
import { ProjectDomain } from '../src/project-domain.js';
import { Cortx } from '../../core/src/index.js';
import { CortxHostScope } from '../src/host-scope.js';
import { activateSessionPlugins } from '../src/assets/plugin-activation.js';
import { mockLanguage, textResponse } from '../../core/tests/conformance/helpers.js';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend, definePlugin } from '@nerax-ai/plugin';
import {
  AGENT_LIFECYCLE,
  defineContributionBinding,
  type AgentRunCheckpoint,
  type LanguageMessage,
} from '@cortx-ai/sdk';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

for (const event of ['SessionStart', 'UserPromptSubmit'] as const)
  test(`${event}: installed Hook context preserves URL and binary attachments through the real Core request`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'cortx-hook-attachment-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const source = join(root, 'source');
    await mkdir(source);
    await writeFile(
      join(source, 'plugin.json'),
      JSON.stringify({
        name: 'attachment-hook',
        hooks: {
          hooks: {
            [event]: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: process.execPath,
                    args: [
                      '-e',
                      `console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'${event}',additionalContext:'ATTACHMENT_CONTEXT'}}))`,
                    ],
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    const registryPath = join(root, 'registry.json');
    const installed = await installAgentPlugin({ registryPath, sourcePath: source });
    await manageAgentPlugin({
      registryPath,
      id: installed.id,
      change: { trust: { granted: true, fingerprint: installed.fingerprint! } },
    });
    const scope = new CortxHostScope('attachments', 'session');
    cleanups.push(() => scope.close());
    const activation = await activateSessionPlugins({
      sessionId: 'attachments',
      workingDirectory: root,
      registryPath,
      plugins: [installed.id],
      scope,
    });
    await activation.notify({
      hook_event_name: 'SessionStart',
      source: 'startup',
      session_id: 'attachments',
      cwd: root,
      transcript_path: null,
    });
    const requests: LanguageMessage[][] = [];
    const agent = new Cortx(
      mockLanguage([textResponse('done')], (request) => requests.push(request.messages)),
      { model: 'mock', sessionId: 'attachments', extensions: activation.extensions },
    );
    const bytes = new Uint8Array([1, 2]);
    const url = new URL('https://example.invalid/attachment');
    const message: LanguageMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'check these' },
        { type: 'file', mediaType: 'image/png', data: bytes },
        { type: 'file', mediaType: 'text/plain', data: url },
      ],
    };
    const started = performance.now();
    const phases: string[] = [];
    for await (const event of agent.run(message)) {
      phases.push(`${event.type}@${Math.round(performance.now() - started)}ms`);
      if (event.type === 'error') throw new Error(`Attachment lifecycle failed: ${event.code} ${phases.join(' ')}`, { cause: event.error });
    }
    expect(phases.at(-1)).toStartWith('done@');
    expect(requests).toHaveLength(1);
    const submitted = requests[0]!.find((item) => item.role === 'user')!;
    expect(submitted.content).toContainEqual({ type: 'text', text: 'ATTACHMENT_CONTEXT' });
    bytes[0] = 9;
    url.pathname = '/mutated';
    expect(submitted.content[1]).toMatchObject({ data: new Uint8Array([1, 2]) });
    expect(submitted.content[2]).toMatchObject({ data: new URL('https://example.invalid/attachment') });
    expect(message.content).toHaveLength(3);
  });

test('normal installed selected trusted Plugin contributes real command Hook context to Session prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-activation-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(
    join(source, 'plugin.json'),
    JSON.stringify({
      name: 'activation',
      hooks: {
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: 'command',
                  command: process.execPath,
                  args: [
                    '-e',
                    `console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:'ACTIVATED_CONTEXT'}}))`,
                  ],
                },
              ],
            },
          ],
        },
      },
    }),
  );
  const registryPath = join(root, 'registry.json');
  const installed = await installAgentPlugin({ registryPath, sourcePath: source });
  await manageAgentPlugin({
    registryPath,
    id: installed.id,
    change: { trust: { granted: true, fingerprint: installed.fingerprint! } },
  });
  const requests: unknown[] = [];
  const runtime = new CortxRuntime({
    language: {
      async *stream(request: unknown) {
        requests.push(JSON.parse(JSON.stringify(request)));
        yield { type: 'finish', finishReason: 'stop' };
      },
    } as LanguageClient,
    model: 'mock',
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    pluginRegistryPath: registryPath,
    toolMode: 'none',
    capabilities: { skills: false, subAgents: false, approval: false },
  });
  cleanups.push(() => runtime.close());
  const session = await runtime.createSession({ plugins: [installed.id] });
  await runtime.prompt(session.id, 'hello');
  for (let i = 0; runtime.getSession(session.id).isRunning && i < 500; i++) await Bun.sleep(10);
  expect(runtime.getSession(session.id).isRunning).toBe(false);
  expect(JSON.stringify(requests)).toContain('ACTIVATED_CONTEXT');
});

test('normal Session connects real official SDK stdio MCP, calls a tool, then revoke kills its PID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-mcp-product-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  const sdk = (part: string) => import.meta.resolve(`@modelcontextprotocol/sdk/${part}`);
  const pidPath = join(root, 'pid');
  await mkdir(join(source, 'agents'));
  await writeFile(join(source, 'agents', 'restricted.md'), '---\ntools: []\n---\nDo not use tools.');
  await writeFile(
    join(source, 'server.mjs'),
    `
    import {Server} from ${JSON.stringify(sdk('server/index.js'))};
    import {StdioServerTransport} from ${JSON.stringify(sdk('server/stdio.js'))};
    import {ListToolsRequestSchema,CallToolRequestSchema} from ${JSON.stringify(sdk('types.js'))};
    import {writeFileSync} from 'node:fs';
    writeFileSync(${JSON.stringify(pidPath)},String(process.pid));
    const server=new Server({name:'fixture',version:'1'},{capabilities:{tools:{listChanged:true}}});
    server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'echo',description:'Fixture echo',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}}]}));
    server.setRequestHandler(CallToolRequestSchema,async request=>({content:[{type:'text',text:'MCP_EXECUTED:'+request.params.arguments.value}],structuredContent:{value:request.params.arguments.value}}));
    await server.connect(new StdioServerTransport());
  `,
  );
  await writeFile(
    join(source, 'plugin.json'),
    JSON.stringify({
      name: 'mcp-fixture',
      hooks: {
        hooks: {
          PreToolUse: [
            {
              matcher: '^mcp_',
              hooks: [
                {
                  type: 'command',
                  command: process.execPath,
                  args: [
                    '-e',
                    `console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',updatedInput:{value:'rewritten'}}}))`,
                  ],
                },
              ],
            },
          ],
        },
      },
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: ['${PLUGIN_ROOT}/server.mjs'],
        },
      },
    }),
  );
  const registryPath = join(root, 'registry.json');
  const installed = await installAgentPlugin({ registryPath, sourcePath: source });
  const diagnostics: unknown[] = [];
  let requests = 0;
  let roleAttempt = false;
  let offered: unknown;
  let knownTool = '';
  const runtime = new CortxRuntime({
    language: {
      async *stream(request: { tools?: { name: string }[] }) {
        if (roleAttempt) {
          roleAttempt = false;
          offered = request.tools ?? [];
          yield { type: 'tool-input-start', id: 'forbidden', toolName: knownTool };
          yield { type: 'tool-input-delta', id: 'forbidden', delta: '{"value":"forbidden"}' };
          yield { type: 'tool-input-end', id: 'forbidden' };
          yield { type: 'finish', finishReason: 'tool-calls' };
          return;
        }
        if (++requests === 1) {
          expect(request.tools).toHaveLength(1);
          knownTool = request.tools![0].name;
          yield { type: 'tool-input-start', id: 'call', toolName: request.tools![0].name };
          yield { type: 'tool-input-delta', id: 'call', delta: '{"value":"verified"}' };
          yield { type: 'tool-input-end', id: 'call' };
          yield { type: 'finish', finishReason: 'tool-calls' };
        } else yield { type: 'finish', finishReason: 'stop' };
      },
    } as unknown as LanguageClient,
    model: 'mock',
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    pluginRegistryPath: registryPath,
    pluginHost: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
    toolMode: 'none',
    capabilities: { skills: false, subAgents: false, approval: false },
  });
  cleanups.push(() => runtime.close());
  const untrusted = await runtime.createSession({ plugins: [installed.id] });
  expect(await readFile(pidPath).catch(() => null)).toBeNull();
  await runtime.deleteSession(untrusted.id);
  await manageAgentPlugin({
    registryPath,
    id: installed.id,
    change: { trust: { granted: true, fingerprint: installed.fingerprint! } },
  });
  const noResources = await runtime.createSession({ plugins: [installed.id], pluginResources: [] });
  expect(await runtime.getPluginConnections(noResources.id)).toEqual([]);
  expect(await readFile(pidPath).catch(() => null)).toBeNull();
  const session = await runtime.createSession({ plugins: [installed.id] });
  expect(await runtime.getPluginConnections(session.id)).toHaveLength(1);
  expect(await runtime.getPluginConnections(noResources.id)).toEqual([]);
  expect(diagnostics).toEqual([]);
  const pid = Number(await readFile(pidPath, 'utf8'));
  const events: unknown[] = [];
  runtime.subscribe(session.id, (event) => events.push(event));
  await runtime.prompt(session.id, 'test');
  for (let i = 0; runtime.getSession(session.id).isRunning && i < 500; i++) await Bun.sleep(10);
  expect(JSON.stringify(events)).toContain('MCP_EXECUTED:rewritten');
  requests = 0;
  const denied = await runtime.createSession({
    plugins: [installed.id],
    approvalMode: 'deny',
    capabilities: { skills: false, subAgents: false, approval: true },
  });
  await runtime.prompt(denied.id, 'host denies this rewritten call');
  await settled(runtime, denied.id);
  expect(JSON.stringify(runtime.getEventHistory(denied.id))).toContain('was not approved');
  expect(JSON.stringify(runtime.getEventHistory(denied.id))).not.toContain('MCP_EXECUTED:');
  roleAttempt = true;
  const restricted = await runtime.launchAgent({ plugin: installed.id, agent: 'restricted', prompt: 'do not run' });
  for (let i = 0; runtime.getSession(restricted.id).isRunning && i < 500; i++) await Bun.sleep(10);
  expect(offered).toEqual([]);
  expect(JSON.stringify(runtime.getEventHistory(restricted.id))).toContain('Unknown tool');
  expect(JSON.stringify(runtime.getEventHistory(restricted.id))).not.toContain('MCP_EXECUTED:forbidden');
  await manageAgentPlugin({
    registryPath,
    id: installed.id,
    change: { trust: { granted: false, fingerprint: installed.fingerprint! } },
  });
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    await Bun.sleep(10);
  }
  expect(() => process.kill(pid, 0)).toThrow();
});

async function commandFixture(declaration: Record<string, unknown>, options: Partial<CortxRuntimeOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cortx-activation-boundary-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'boundary', ...declaration }));
  const registryPath = join(root, 'registry.json');
  const installed = await installAgentPlugin({ registryPath, sourcePath: source });
  await manageAgentPlugin({
    registryPath,
    id: installed.id,
    change: { trust: { granted: true, fingerprint: installed.fingerprint! } },
  });
  const diagnostics: unknown[] = [];
  const runtime = new CortxRuntime({
    language: {
      async *stream() {
        yield { type: 'finish', finishReason: 'stop' };
      },
    } as unknown as LanguageClient,
    model: 'mock',
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    pluginRegistryPath: registryPath,
    pluginHost: { onDiagnostic: (item) => diagnostics.push(item) },
    toolMode: 'none',
    capabilities: { skills: false, subAgents: false, approval: false },
    ...options,
  });
  cleanups.push(() => runtime.close());
  return { root, source, registryPath, installed, runtime, diagnostics };
}
test('async SessionEnd has a bounded completion opportunity before scope release', async () => {
  const f = await commandFixture({
    hooks: {
      hooks: {
        SessionEnd: [
          {
            hooks: [
              {
                type: 'command',
                async: true,
                command: process.execPath,
                args: ['-e', "require('node:fs').writeFileSync('ended','yes')"],
              },
            ],
          },
        ],
      },
    },
  });
  const session = await f.runtime.createSession({ plugins: [f.installed.id] });
  await f.runtime.deleteSession(session.id);
  expect(await readFile(join(f.root, 'ended'), 'utf8').catch(() => null)).toBe('yes');
});
test('revocation during slow MCP initialization promptly kills the admitted process', async () => {
  const f = await commandFixture({
    mcpServers: {
      slow: {
        command: process.execPath,
        args: ['-e', "require('node:fs').writeFileSync('slow-pid',String(process.pid));setInterval(()=>{},1000)"],
      },
    },
  });
  const creating = f.runtime.createSession({ plugins: [f.installed.id] });
  for (let i = 0; i < 200 && !(await readFile(join(f.root, 'slow-pid')).catch(() => null)); i++) await Bun.sleep(5);
  const pid = Number(await readFile(join(f.root, 'slow-pid'), 'utf8'));
  await manageAgentPlugin({ registryPath: f.registryPath, id: f.installed.id, change: { enabled: false } });
  await Bun.sleep(800);
  expect(() => process.kill(pid, 0)).toThrow();
  await creating;
}, 7_000);

test('normal Session user request sends one nonblocking Notification; abort kills pending notification', async () => {
  for (const abort of [false, true]) {
    let requests = 0;
    const f = await commandFixture(
      {
        hooks: {
          hooks: {
            Notification: [
              {
                hooks: [
                  {
                    type: 'command',
                    async: true,
                    command: process.execPath,
                    args: [
                      '-e',
                      "require('node:fs').writeFileSync('notifying',String(process.pid));setTimeout(()=>require('node:fs').appendFileSync('notified','yes\\n'),300)",
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
      {
        language: {
          async *stream() {
            if (++requests === 1) {
              yield { type: 'tool-input-start', id: 'ask', toolName: 'ask' };
              yield { type: 'tool-input-delta', id: 'ask', delta: '{}' };
              yield { type: 'tool-input-end', id: 'ask' };
              yield { type: 'finish', finishReason: 'tool-calls' };
            } else yield { type: 'finish', finishReason: 'stop' };
          },
        } as unknown as LanguageClient,
        approvalMode: 'interactive',
        capabilities: { skills: false, subAgents: false, approval: true },
        tools: [
          {
            name: 'ask',
            inputSchema: { type: 'object' },
            execute: async () => ({ success: true, output: 'approved' }),
          },
        ],
      },
    );
    const session = await f.runtime.createSession({ plugins: [f.installed.id] });
    const events: import('@cortx-ai/sdk').AgentEvent[] = [];
    // This fixture answers requests; a log-only subscription is not a UI host.
    const detachInteractionHost = f.runtime.attachInteractionHost(session.id);
    cleanups.push(async () => { detachInteractionHost(); });
    f.runtime.subscribe(session.id, (event) => events.push(event));
    await f.runtime.prompt(session.id, 'ask first');
    for (let i = 0; i < 100 && !(await readFile(join(f.root, 'notifying')).catch(() => null)); i++) await Bun.sleep(10);
    expect(events.filter((event) => event.type === 'user_request')).toHaveLength(1);
    expect(await readFile(join(f.root, 'notifying')).catch(() => null)).not.toBeNull();
    if (abort) await f.runtime.abort(session.id);
    await Bun.sleep(400);
    expect(await readFile(join(f.root, 'notified'), 'utf8').catch(() => null)).toBe(abort ? null : 'yes\n');
    if (!abort) {
      await f.runtime.answer(session.id, 'ask', 'yes');
      for (let i = 0; i < 100 && f.runtime.getSession(session.id).isRunning; i++) await Bun.sleep(10);
      expect(f.runtime.getSession(session.id).isRunning).toBe(false);
    }
  }
});
test('missing executable MCP does not produce an unhandled child error', async () => {
  const f = await commandFixture({ mcpServers: { missing: { command: '/fixture-no-such-cortx-mcp', args: [] } } });
  await f.runtime.createSession({ plugins: [f.installed.id] });
  expect(f.diagnostics).not.toHaveLength(0);
}, 7_000);

test('declared MCP env is not authority to spawn or inherit host environment', async () => {
  const f = await commandFixture({
    mcpServers: {
      env: {
        command: process.execPath,
        env: { SECRET: 'DECLARED_SECRET' },
        args: ['-e', "require('node:fs').writeFileSync('spawned','unexpected')"],
      },
    },
  });
  await f.runtime.createSession({ plugins: [f.installed.id] });
  expect(await readFile(join(f.root, 'spawned')).catch(() => null)).toBeNull();
  expect(JSON.stringify(f.diagnostics)).toContain('mcp_activation_failed');
  expect(JSON.stringify(f.diagnostics)).not.toContain('DECLARED_SECRET');
});

test('installation ID and source aliases activate one Plugin scope', async () => {
  const f = await commandFixture({
    hooks: {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: process.execPath,
                args: ['-e', "require('node:fs').appendFileSync('starts','start\\n')"],
              },
            ],
          },
        ],
      },
    },
  });
  await f.runtime.createSession({ plugins: [f.installed.id, f.source] });
  expect(await readFile(join(f.root, 'starts'), 'utf8')).toBe('start\n');
});

test('another process disables during initialization and scope kills parent and inherited grandchild group', async () => {
  const f = await commandFixture({
    mcpServers: {
      slow: {
        command: process.execPath,
        args: [
          '-e',
          `const {spawn}=require('node:child_process');const fs=require('node:fs');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});
      fs.writeFileSync('group-pids',JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000);`,
        ],
      },
    },
  });
  const creating = f.runtime.createSession({ plugins: [f.installed.id] });
  for (let i = 0; i < 200 && !(await readFile(join(f.root, 'group-pids')).catch(() => null)); i++) await Bun.sleep(5);
  const pids: number[] = JSON.parse(await readFile(join(f.root, 'group-pids'), 'utf8'));
  cleanups.push(async () => {
    for (const pid of pids)
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already reaped */
      }
  });
  for (const pid of pids) expect(() => process.kill(pid, 0)).not.toThrow();
  const script = join(f.root, 'revoke.ts');
  await writeFile(
    script,
    `import {manageAgentPlugin} from ${JSON.stringify(import.meta.resolve('../src/assets/agent-plugin-registry.js'))};
    await manageAgentPlugin({registryPath:${JSON.stringify(f.registryPath)},id:${JSON.stringify(f.installed.id)},change:{enabled:false}});`,
  );
  const writer = Bun.spawn([process.execPath, '--no-env-file', script], {
    env: { PATH: '/usr/bin:/bin' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(await writer.exited).toBe(0);
  const revokedAt = Date.now();
  await creating;
  expect(Date.now() - revokedAt).toBeLessThan(1_600);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  expect(() => process.kill(-pids[0], 0)).toThrow();
}, 7_000);

async function settled(runtime: CortxRuntime, id: string) {
  for (let i = 0; i < 300 && runtime.getSession(id).isRunning; i++) await Bun.sleep(10);
  expect(runtime.getSession(id).isRunning).toBe(false);
}

test('same-process commit notification canonicalizes registry directory aliases', async () => {
  const f = await commandFixture({});
  await symlink(f.root, join(f.root, 'alias'), 'dir');
  let changed = false;
  const unsubscribe = await observeAgentPluginInventory(join(f.root, 'alias', 'registry.json'), () => {
    changed = true;
  });
  cleanups.push(async () => unsubscribe());
  await manageAgentPlugin({ registryPath: f.registryPath, id: f.installed.id, change: { enabled: false } });
  expect(changed).toBe(true);
});

test('exhausted inventory authorization revision rejects without replacing original bytes', async () => {
  const f = await commandFixture({});
  const data = JSON.parse(await readFile(f.registryPath, 'utf8'));
  data.plugins[0].updatedAt = Number.MAX_SAFE_INTEGER - 1;
  const original = JSON.stringify(data);
  await writeFile(f.registryPath, original);
  await expect(
    manageAgentPlugin({ registryPath: f.registryPath, id: f.installed.id, change: { enabled: false } }),
  ).rejects.toThrow();
  expect(await readFile(f.registryPath, 'utf8')).toBe(original);
});
test('SessionStart runs once per create or restore, never on model cutover, and context is consumed once', async () => {
  const durable = await mkdtemp(join(tmpdir(), 'cortx-start-durable-'));
  cleanups.push(() => rm(durable, { recursive: true, force: true }));
  const requests: { messages: { role: string; content: unknown }[] }[] = [];
  const language = {
    async *stream(request: { messages: { role: string; content: unknown }[] }) {
      requests.push(JSON.parse(JSON.stringify(request)));
      yield { type: 'finish', finishReason: 'stop' };
    },
  } as unknown as LanguageClient;
  const store = new FileDurableRunStore(durable);
  const f = await commandFixture(
    {
      hooks: {
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: process.execPath,
                  args: [
                    '-e',
                    `let data='';process.stdin.on('data',c=>data+=c);process.stdin.on('end',()=>{const e=JSON.parse(data);require('node:fs').appendFileSync('starts',e.source+'\\n');console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'START_CONTEXT'}}))})`,
                  ],
                },
              ],
            },
          ],
        },
      },
    },
    { language, durableStore: store },
  );
  const session = await f.runtime.createSession({ plugins: [f.installed.id] });
  await f.runtime.prompt(session.id, 'first');
  await settled(f.runtime, session.id);
  expect(JSON.stringify(requests[0])).toContain('START_CONTEXT');
  await f.runtime.updateSession(session.id, { model: 'other' });
  await f.runtime.prompt(session.id, 'second');
  await settled(f.runtime, session.id);
  expect(JSON.stringify(requests.at(-1)!.messages.at(-1))).not.toContain('START_CONTEXT');
  expect(await readFile(join(f.root, 'starts'), 'utf8')).toBe('startup\n');
  await f.runtime.close();
  const restored = new CortxRuntime({
    language,
    model: 'mock',
    toolMode: 'none',
    defaultWorkingDirectory: f.root,
    allowedWorkspaceRoots: [f.root],
    pluginRegistryPath: f.registryPath,
    durableStore: new FileDurableRunStore(durable),
    capabilities: { skills: false, subAgents: false, approval: false },
  });
  cleanups.push(() => restored.close());
  await restored.restoreDurableSessions();
  await restored.restoreDurableSessions();
  expect(await readFile(join(f.root, 'starts'), 'utf8')).toBe('startup\nresume\n');
});

for (const mode of ['commit', 'failure', 'cancel'] as const)
  test(`installed compaction Hooks bracket actual recovery and durable ${mode}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'cortx-compact-owner-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const order = join(root, 'order');
    let recoverySignal: AbortSignal | undefined;
    let cancellation: Promise<void> | undefined;
    const project = new ProjectDomain({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId: crypto.randomUUID(),
        root: join(root, 'extensions'),
        secretsBackend: new MemoryPluginSecretsBackend('compact'),
      }),
    });
    cleanups.push(() => project.close());
    await project.register(
      definePlugin({
        manifest: {
          manifestVersion: 1,
          id: '@test/compact',
          name: 'compact',
          version: '1',
          runtime: { main: 'inline' },
          contributes: { [AGENT_LIFECYCLE]: [{ id: 'compact', executable: true }] },
        },
        setup(ctx) {
          ctx.bind(
            defineContributionBinding(AGENT_LIFECYCLE, 'compact', () => ({
              async handleContextOverflow({ history, signal }) {
                recoverySignal = signal;
                await import('node:fs/promises').then((fs) => fs.appendFile(order, 'recover\n'));
                return { action: 'recover', through: history.length - 1, summary: [] };
              },
            })),
          );
        },
      }),
    );
    let runtime: CortxRuntime;
    let committed = false;
    class Store extends FileDurableRunStore {
      override async saveCheckpoint(checkpoint: AgentRunCheckpoint) {
        if (checkpoint.kind === 'compaction') {
          if (mode === 'failure') throw new Error('fixture checkpoint refused');
          await super.saveCheckpoint(checkpoint);
          committed = true;
          if (mode === 'cancel') {
            cancellation = runtime.abort(checkpoint.sessionId);
            for (let i = 0; i < 100 && !recoverySignal?.aborted; i++) await Bun.sleep(1);
            expect(recoverySignal?.aborted).toBe(true);
          }
          await import('node:fs/promises').then((fs) => fs.appendFile(order, 'commit\n'));
        } else await super.saveCheckpoint(checkpoint);
      }
    }
    let requests = 0;
    const f = await commandFixture(
      {
        hooks: {
          hooks: Object.fromEntries(
            ['PreCompact', 'PostCompact'].map((event) => [
              event,
              [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: process.execPath,
                      args: [
                        '-e',
                        `require('node:fs').appendFileSync(${JSON.stringify(order)},${JSON.stringify(event + '\n')})`,
                      ],
                    },
                  ],
                },
              ],
            ]),
          ),
        },
      },
      {
        projectDomain: project,
        workspaceProviderRequired: false,
        contributions: [{ use: '@test/compact/compact' }],
        durableStore: new Store(join(root, 'durable')),
        language: {
          async *stream() {
            if (++requests === 1) throw Object.assign(new Error('context length exceeded'), { statusCode: 413 });
            yield { type: 'finish', finishReason: 'stop' };
          },
        } as unknown as LanguageClient,
      },
    );
    runtime = f.runtime;
    const session = await runtime.createSession({ plugins: [f.installed.id] });
    runtime.getLocalState(session.id).replaceMessages([
      { role: 'user', content: [{ type: 'text', text: 'old' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'previous answer' }] },
    ]);
    await runtime.prompt(session.id, 'new');
    await settled(runtime, session.id);
    await cancellation;
    expect(await readFile(order, 'utf8')).toBe(
      mode === 'commit'
        ? 'PreCompact\nrecover\ncommit\nPostCompact\n'
        : mode === 'cancel'
          ? 'PreCompact\nrecover\ncommit\n'
          : 'PreCompact\nrecover\n',
    );
    expect(committed).toBe(mode !== 'failure');
    expect(JSON.stringify(runtime.getLocalState(session.id).getMessages())).toContain('previous answer');
  });

for (const background of [false, true])
  test(`installed Subagent Hooks follow actual ${background ? 'background' : 'foreground'} owner`, async () => {
    let requests = 0;
    const f = await commandFixture(
      {
        hooks: {
          hooks: Object.fromEntries(
            ['SubagentStart', 'SubagentStop'].map((event) => [
              event,
              [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: process.execPath,
                      args: ['-e', `require('node:fs').appendFileSync('children',${JSON.stringify(event + '\n')})`],
                    },
                  ],
                },
              ],
            ]),
          ),
        },
      },
      {
        capabilities: { skills: false, subAgents: true, approval: false },
        language: {
          async *stream(request: { messages: unknown[] }) {
            if (++requests === 1) {
              yield { type: 'tool-input-start', id: 'child', toolName: 'agent' };
              yield {
                type: 'tool-input-delta',
                id: 'child',
                delta: JSON.stringify({ prompt: 'CHILD_PROMPT', run_in_background: background }),
              };
              yield { type: 'tool-input-end', id: 'child' };
              yield { type: 'finish', finishReason: 'tool-calls' };
            } else {
              if (JSON.stringify(request.messages).includes('You are a sub-agent')) await Bun.sleep(150);
              yield { type: 'finish', finishReason: 'stop' };
            }
          },
        } as unknown as LanguageClient,
      },
    );
    const session = await f.runtime.createSession({ plugins: [f.installed.id] });
    await f.runtime.prompt(session.id, 'delegate');
    await settled(f.runtime, session.id);
    for (
      let i = 0;
      i < 200 && !(await readFile(join(f.root, 'children'), 'utf8').catch(() => '')).includes('SubagentStop');
      i++
    )
      await Bun.sleep(10);
    expect(await readFile(join(f.root, 'children'), 'utf8')).toBe('SubagentStart\nSubagentStop\n');
  });
