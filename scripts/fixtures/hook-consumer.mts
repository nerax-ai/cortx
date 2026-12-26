import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentLoop } from '@cortx-ai/core';
import { createEmptyAgentRuntimeExtensions, type AgentLifecycleContribution } from '@cortx-ai/sdk';
import {
  CortxHostScope,
  CortxRuntime,
  createCommandHookRunner,
  commandHookLifecycles,
  installAgentPlugin,
  manageAgentPlugin,
  type CommandHookRunnerOptions,
  type HookInput,
  type McpHostPolicy,
} from '@cortx-ai/runtime';

function typeContracts(options: CommandHookRunnerOptions) {
  const { authorize: _authorize, ...withoutAuthorization } = options;
  // @ts-expect-error A host permission boundary is mandatory.
  createCommandHookRunner(withoutAuthorization);
  const pathAuthorization: Parameters<ReturnType<typeof createCommandHookRunner>['run']>[0] = {
    // @ts-expect-error Parser path bypasses are not part of execution authorization.
    path: '/plugin',
    allowUninstalledPluginPaths: true,
  };
  // @ts-expect-error Tool input requires the actual tool-call identity and candidate.
  const invalidInput: HookInput = { hook_event_name: 'PreToolUse', session_id: 's', cwd: '/', transcript_path: null };
  const invalidMcp: McpHostPolicy = {
    // @ts-expect-error An egress decision must be an explicit synchronous boolean.
    destination: () => 'allow',
    // @ts-expect-error Environment values must be strings, not arbitrary manifest data.
    environment: () => ({ TOKEN: 1 }),
  };
  const validMcp: McpHostPolicy = {
    destination: ({ sessionId, url }) => sessionId === 'owned' && url.origin === 'https://mcp.example.test',
  };
  return [pathAuthorization, invalidInput, invalidMcp, validMcp];
}
void typeContracts;
const root = await mkdtemp(join(tmpdir(), 'cortx-packed-hook-'));
const scope = new CortxHostScope('packed-hooks', 'session');
try {
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(
    join(source, 'plugin.json'),
    JSON.stringify({
      name: 'packed',
      hooks: {
        hooks: {
          PreToolUse: [
            {
              matcher: '^echo$',
              hooks: [
                {
                  type: 'command',
                  command: process.execPath,
                  args: ['${PLUGIN_ROOT}/hook.cjs'],
                },
              ],
            },
          ],
        },
      },
    }),
  );
  await writeFile(
    join(source, 'hook.cjs'),
    `let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>console.log(JSON.stringify({hookSpecificOutput:{hookEventName:JSON.parse(s).hook_event_name,updatedInput:{value:'packed'}}})));`,
  );
  const registryPath = join(root, 'registry.json');
  const installed = await installAgentPlugin({ registryPath, sourcePath: source });
  const trusted = await manageAgentPlugin({
    registryPath,
    id: installed.id,
    change: { trust: { granted: true, fingerprint: installed.fingerprint! } },
  });
  const runner = createCommandHookRunner({
    registryPath,
    scope,
    cwd: root,
    env: {},
    shell: '/bin/sh',
    authorize: () => true,
  });
  const lifecycle: AgentLifecycleContribution[] = commandHookLifecycles(runner, [trusted]);
  let executed = 0,
    authorized = 0;
  lifecycle.push({
    authorizeToolCall(input) {
      authorized++;
      assert.deepEqual(input.input, { value: 'packed' });
      return { action: 'deny', reason: 'host deny' };
    },
  });
  const extensions = createEmptyAgentRuntimeExtensions();
  extensions.lifecycle = lifecycle;
  let calls = 0;
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, reasoning: 0 },
  };
  const language = {
    async *stream() {
      if (calls++ === 0) {
        yield { type: 'tool-input-start' as const, id: 'c', toolName: 'echo' };
        yield { type: 'tool-input-delta' as const, id: 'c', delta: '{"value":"original"}' };
        yield { type: 'tool-input-end' as const, id: 'c' };
        yield {
          type: 'finish' as const,
          finishReason: 'tool-calls' as const,
          usage,
        };
      } else {
        yield { type: 'text-delta' as const, id: 't', delta: 'done' };
        yield {
          type: 'finish' as const,
          finishReason: 'stop' as const,
          usage,
        };
      }
    },
  };
  const events = [];
  for await (const event of agentLoop({
    language,
    model: 'mock',
    extensions,
    tools: [
      {
        name: 'echo',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        execute: async () => {
          executed++;
          return { success: true };
        },
      },
    ],
  }))
    events.push(event);
  assert.equal(executed, 0);
  assert.equal(authorized, 1);
  assert(events.some((event) => event.type === 'tool_completed' && event.disposition === 'denied'));
  calls = 0;
  let productInput: unknown;
  const runtime = new CortxRuntime({
    language: language as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'],
    model: 'mock',
    pluginRegistryPath: registryPath,
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    toolMode: 'none',
    capabilities: { skills: false, approval: false, subAgents: false },
    tools: [
      {
        name: 'echo',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        execute: async (value) => {
          productInput = value;
          return { success: true };
        },
      },
    ],
  });
  try {
    const session = await runtime.createSession({ plugins: [installed.id] });
    await runtime.prompt(session.id, 'run installed hook');
    for (let i = 0; runtime.getSession(session.id).isRunning && i < 500; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(runtime.getSession(session.id).isRunning, false);
    assert.deepEqual(productInput, { value: 'packed' });
  } finally {
    await runtime.close();
  }
  console.log('isolated-hook-package-ok: trusted argv + worker regex + Core final authorization + declarations');
  console.log('isolated-runtime-activation-ok: installed Plugin -> real Session -> rewritten tool effect');

  // Resolve the official SDK from Runtime's own published dependency closure.
  const runtimeRequire = createRequire(import.meta.resolve('@cortx-ai/runtime'));
  const sdkModule = (path: string) => pathToFileURL(runtimeRequire.resolve(`@modelcontextprotocol/sdk/${path}`)).href;
  const mcpSource = join(root, 'mcp');
  await mkdir(mcpSource);
  await writeFile(
    join(mcpSource, 'plugin.json'),
    JSON.stringify({
      name: 'packed-mcp',
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: ['${PLUGIN_ROOT}/server.mjs'],
        },
      },
    }),
  );
  await writeFile(
    join(mcpSource, 'server.mjs'),
    `
    import {Server} from ${JSON.stringify(sdkModule('server/index.js'))};
    import {StdioServerTransport} from ${JSON.stringify(sdkModule('server/stdio.js'))};
    import {ListToolsRequestSchema,CallToolRequestSchema} from ${JSON.stringify(sdkModule('types.js'))};
    import {writeFileSync} from 'node:fs';
    writeFileSync('mcp-pid',String(process.pid));
    const server=new Server({name:'packed',version:'1'},{capabilities:{tools:{}}});
    server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'check',inputSchema:{type:'object'}}]}));
    server.setRequestHandler(CallToolRequestSchema,async()=>({content:[{type:'text',text:'PACKAGED_MCP_OK'}]}));
    await server.connect(new StdioServerTransport());
  `,
  );
  const mcpPlugin = await installAgentPlugin({ registryPath, sourcePath: mcpSource });
  await manageAgentPlugin({
    registryPath,
    id: mcpPlugin.id,
    change: { trust: { granted: true, fingerprint: mcpPlugin.fingerprint! } },
  });
  let mcpCalls = 0;
  const mcpRuntime = new CortxRuntime({
    language: {
      async *stream(request: { tools: { name: string }[] }) {
        if (++mcpCalls === 1) {
          assert.equal(request.tools.length, 1);
          yield { type: 'tool-input-start', id: 'mcp-call', toolName: request.tools[0].name };
          yield { type: 'tool-input-delta', id: 'mcp-call', delta: '{}' };
          yield { type: 'tool-input-end', id: 'mcp-call' };
          yield {
            type: 'finish',
            finishReason: 'tool-calls',
            usage,
          };
        } else
          yield {
            type: 'finish',
            finishReason: 'stop',
            usage,
          };
      },
    } as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'],
    model: 'mock',
    pluginRegistryPath: registryPath,
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    toolMode: 'none',
    capabilities: { skills: false, subAgents: false, approval: false },
  });
  let mcpPid: number | undefined;
  try {
    const session = await mcpRuntime.createSession({ plugins: [mcpPlugin.id] });
    mcpPid = Number(await readFile(join(root, 'mcp-pid'), 'utf8'));
    await mcpRuntime.prompt(session.id, 'execute packaged MCP');
    for (let i = 0; mcpRuntime.getSession(session.id).isRunning && i < 500; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(mcpRuntime.getSession(session.id).isRunning, false);
    assert(JSON.stringify(mcpRuntime.getEventHistory(session.id)).includes('PACKAGED_MCP_OK'));
  } finally {
    await mcpRuntime.close();
  }
  assert.throws(() => process.kill(mcpPid!, 0));
  console.log('isolated-mcp-package-ok: Runtime dependency SDK -> real stdio initialize/list/call -> PID cleanup');
} finally {
  await scope.close();
  await rm(root, { recursive: true, force: true });
}
