import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { PluginStdioTransport } from '../src/assets/mcp-stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CortxHostScope } from '../src/host-scope.js';
import { activateMcp, type McpHostPolicy } from '../src/assets/mcp-activation.js';
import { CortxRuntime } from '../src/runtime.js';
import type { LanguageClient } from '@synax-ai/core';
import {
  installAgentPlugin,
  installedAuthorizationRevision,
  manageAgentPlugin,
} from '../src/assets/agent-plugin-registry.js';
import { createTestLogger } from '../../core/tests/conformance/helpers.js';

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(
  type: 'http' | 'sse',
  options: {
    denyPost?: boolean;
    bad?: 'schema' | 'duplicate' | 'cursor' | 'count';
    pages?: number;
    slowCall?: boolean;
    callError?: boolean;
    silentEndpoint?: boolean;
    readOnlyHint?: boolean;
    toolPolicy?: McpHostPolicy['tool'];
    schemaPolicy?: McpHostPolicy['schema'];
    outputSchema?: { type: 'object'; [key: string]: unknown };
  } = {},
) {
  const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: { listChanged: true } } });
  let valueType: 'string' | 'number' = 'string';
  let present = true;
  let bad = options.bad;
  const calls: unknown[] = [];
  const wireCalls: string[] = [];
  server.setRequestHandler(ListToolsRequestSchema, async (request) => ({
    tools: !present
      ? []
      : [
          {
            name: options.pages ? `echo-${request.params?.cursor ?? '0'}` : 'echo',
            description: 'Fixture echo',
            annotations: { readOnlyHint: options.readOnlyHint ?? false },
            ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
            inputSchema:
              bad === 'schema'
                ? { type: 'object', strangeKeyword: true }
                : {
                    type: 'object',
                    properties: { value: { type: valueType } },
                    required: ['value'],
                    additionalProperties: false,
                  },
          },
          ...(bad === 'duplicate' ? [{ name: 'echo', inputSchema: { type: 'object' as const } }] : []),
          ...(bad === 'count'
            ? Array.from({ length: 256 }, (_, i) => ({ name: `extra-${i}`, inputSchema: { type: 'object' as const } }))
            : []),
        ],
    ...(bad === 'cursor' ? { nextCursor: 'same' } : {}),
    ...(options.pages && Number(request.params?.cursor ?? 0) + 1 < options.pages
      ? { nextCursor: String(Number(request.params?.cursor ?? 0) + 1) }
      : {}),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    calls.push(request.params.arguments);
    wireCalls.push(request.params.name);
    if (options.slowCall) await Bun.sleep(120);
    return {
      content: [{ type: 'text', text: 'WIRE_OK' }],
      structuredContent: { success: true },
      ...(options.callError ? { isError: true } : {}),
    };
  });
  const destinations: string[] = [];
  let deleted = false;
  let disconnect = () => {};
  let url: string;
  if (type === 'http') {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessionclosed: () => {
        deleted = true;
      },
    });
    await server.connect(transport);
    const listener = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => transport.handleRequest(request),
    });
    url = `http://127.0.0.1:${listener.port}/mcp`;
    cleanups.push(async () => {
      await server.close();
      await listener.stop(true);
    });
  } else {
    let transport: SSEServerTransport | undefined;
    const listener = createServer(async (request, response) => {
      if (request.method === 'GET' && request.url === '/sse') {
        disconnect = () => response.end();
        if (options.silentEndpoint) {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' });
          response.write(': keepalive\n\n');
          return;
        }
        transport = new SSEServerTransport('/messages', response);
        await server.connect(transport);
        response.write('retry: 20\n\n');
      } else if (request.method === 'POST' && request.url?.startsWith('/messages'))
        await transport!.handlePostMessage(request, response);
      else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(listener.address() as { port: number }).port}/sse`;
    cleanups.push(async () => {
      await server.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    });
  }
  const root = await mkdtemp(join(tmpdir(), 'cortx-mcp-remote-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(
    join(source, 'plugin.json'),
    JSON.stringify({ name: 'remote', mcpServers: { fixture: { type, url } } }),
  );
  const registryPath = join(root, 'registry.json');
  const installed = await installAgentPlugin({ registryPath, sourcePath: source });
  const trusted = await manageAgentPlugin({
    registryPath,
    id: installed.id,
    change: { trust: { granted: true, fingerprint: installed.fingerprint! } },
  });
  const resource = installed.plugin.resources.find((resource) => resource.kind === 'mcp')!;
  if (resource.kind !== 'mcp') throw new Error('fixture');
  const scope = new CortxHostScope('test', 'session');
  cleanups.push(() => scope.close());
  const diagnostics: string[] = [];
  const activate = () =>
    activateMcp({
      registryPath,
      reference: {
        installId: installed.id,
        resourceId: resource.id,
        contentKey: installed.contentKey!,
        fingerprint: installed.fingerprint!,
        authorizationRevision: installedAuthorizationRevision(trusted),
      },
      resource,
      sessionId: 'fixture',
      cwd: root,
      pluginRoot: installed.plugin.path,
      scope,
      authorize: () => true,
      diagnostic: (code) => diagnostics.push(code),
      policy: {
        tool: options.toolPolicy,
        schema: options.schemaPolicy,
        destination: ({ url: destination, method }) => {
          destinations.push(`${method} ${destination.pathname}`);
          return destination.origin === new URL(url).origin && !(options.denyPost && method === 'POST');
        },
      },
    });
  return {
    activate,
    calls,
    wireCalls,
    destinations,
    diagnostics,
    scope,
    registryPath,
    installed,
    root,
    disconnect: () => disconnect(),
    get deleted() {
      return deleted;
    },
    async change(update: { type?: 'string' | 'number'; present?: boolean; bad?: typeof bad }) {
      if (update.type) valueType = update.type;
      if (update.present !== undefined) present = update.present;
      bad = update.bad;
      await server.notification({ method: 'notifications/tools/list_changed' });
    },
  };
}
test('sse: response headers without endpoint cannot keep activation pending past connection deadline', async () => {
  const f = await fixture('sse', { silentEndpoint: true });
  let outcome = 'pending';
  const activation = f.activate().then(
    () => {
      outcome = 'ready';
    },
    () => {
      outcome = 'failed';
    },
  );
  await Bun.sleep(5_500);
  expect(outcome).toBe('failed');
  await activation;
}, 8_000);

test('sse: clean stream EOF revokes tools and does not reconnect automatically', async () => {
  const f = await fixture('sse');
  const connection = await f.activate();
  const old = connection.tools()[0]!;
  expect((await old.execute({ value: 'before' }, context())).success).toBe(true);
  f.disconnect();
  await Bun.sleep(200);
  expect(connection.status()).toBe('closed');
  expect(connection.tools()).toEqual([]);
  expect((await old.execute({ value: 'after' }, context())).success).toBe(false);
  expect(f.destinations.filter((value) => value === 'GET /sse')).toHaveLength(1);
  expect(f.calls).toHaveLength(1);
});
const context = () => ({
  sessionId: 'fixture',
  toolCallId: 'call',
  workingDirectory: '/',
  logger: createTestLogger(),
  signal: new AbortController().signal,
});
async function until(check: () => boolean) {
  for (let i = 0; !check() && i < 300; i++) await Bun.sleep(10);
  expect(check()).toBe(true);
}

test('MCP host tool policy: remote readOnlyHint never grants read access by itself', async () => {
  const f = await fixture('http', { readOnlyHint: true });
  expect((await f.activate()).tools()[0].sideEffects).toBe('write');
});

for (const type of ['http', 'sse'] as const)
  test(`${type}: MCP host tool policy filters and aliases without changing the wire name`, async () => {
    const admitted: unknown[] = [];
    const f = await fixture(type, {
      pages: 2,
      toolPolicy: (input) => {
        admitted.push(input);
        return input.wireName === 'echo-1' ? { name: 'service_status', sideEffects: 'read' } : false;
      },
    });
    const connection = await f.activate();
    expect(connection.tools()).toHaveLength(1);
    const tool = connection.tools()[0];
    expect(tool.name).toBe('service_status');
    expect(tool.sideEffects).toBe('read');
    expect(admitted).toHaveLength(2);
    expect(admitted[0]).toMatchObject({ installId: f.installed.id, sessionId: 'fixture', wireName: 'echo-0' });
    expect((await tool.execute({ value: 'read' }, context())).success).toBe(true);
    expect(f.wireCalls).toEqual(['echo-1']);
  });

test('MCP host tool policy is reapplied on refresh and excludes stale tool closures', async () => {
  let selected: false | { name: string; sideEffects: 'read' | 'destructive' } = {
    name: 'read_status',
    sideEffects: 'read',
  };
  const f = await fixture('http', { toolPolicy: () => selected });
  const connection = await f.activate();
  const original = connection.tools()[0];
  selected = { name: 'delete_status', sideEffects: 'destructive' };
  await f.change({});
  await until(() => connection.tools()[0] !== original);
  expect(connection.tools()[0]).toMatchObject(selected);
  expect((await original.execute({ value: 'stale' }, context())).success).toBe(false);
  const current = connection.tools()[0];
  expect((await current.execute({ value: 'current' }, context())).success).toBe(true);
  selected = false;
  await f.change({});
  await until(() => connection.tools().length === 0);
  expect((await current.execute({ value: 'removed' }, context())).success).toBe(false);
  expect(f.calls).toHaveLength(1);
});

for (const result of [
  { name: '' },
  { name: 'bad/name' },
  { name: 'x'.repeat(65) },
  { sideEffects: 'unknown' },
  { approval: 'allow' },
  null,
  undefined,
  true,
  [],
  Promise.resolve({}),
] as const)
  test(`MCP host tool policy rejects invalid result ${JSON.stringify(result)}`, async () => {
    const f = await fixture('http', {
      toolPolicy: (() => result) as McpHostPolicy['tool'],
    });
    await expect(f.activate()).rejects.toThrow('MCP activation failed');
    expect(f.calls).toHaveLength(0);
    expect(f.deleted).toBe(true);
  });

test('MCP host tool policy rejects colliding aliases before publishing any tools', async () => {
  const f = await fixture('http', { pages: 2, toolPolicy: () => ({ name: 'same' }) });
  await expect(f.activate()).rejects.toThrow('MCP activation failed');
  expect(f.calls).toHaveLength(0);
});

test('MCP host tool policy can retain default name and conservative write classification', async () => {
  const f = await fixture('http', { toolPolicy: () => ({}) });
  expect((await f.activate()).tools()[0]).toMatchObject({ name: expect.stringMatching(/^mcp_/), sideEffects: 'write' });
});

test('MCP host tool policy inspects isolated schema metadata before exposing the tool', async () => {
  const f = await fixture('http', {
    toolPolicy(input) {
      expect(input.description).toBe('Fixture echo');
      expect(input.inputSchema).toMatchObject({ properties: { value: { type: 'string' } } });
      (input.inputSchema.properties as Record<string, unknown>).value = { type: 'number' };
      return {};
    },
  });
  const tool = (await f.activate()).tools()[0];
  expect(tool.inputSchema).toMatchObject({ properties: { value: { type: 'string' } } });
  expect((await tool.execute({ value: 'unchanged' }, context())).success).toBe(true);
});

test('MCP host tool policy can reject a schema without leaking host diagnostics', async () => {
  const f = await fixture('http', {
    toolPolicy() {
      throw new Error('private-policy-detail');
    },
  });
  await expect(f.activate()).rejects.toThrow('MCP activation failed');
  expect(f.calls).toHaveLength(0);
  expect(f.deleted).toBe(true);
});

for (const kind of ['input', 'output'] as const)
  test(`MCP host schema policy rejects ${kind} before compilation and exposure`, async () => {
    const seen: string[] = [];
    const f = await fixture('http', {
      outputSchema: { type: 'object', properties: { success: { type: 'boolean' } } },
      schemaPolicy(input) {
        seen.push(input.kind);
        return input.kind !== kind;
      },
    });
    await expect(f.activate()).rejects.toThrow('MCP activation failed');
    expect(seen).toContain(kind);
    expect(f.calls).toHaveLength(0);
  });

test('MCP host schema policy receives detached metadata without disabling SDK output validation', async () => {
  const seen: string[] = [];
  const f = await fixture('http', {
    outputSchema: { type: 'object', properties: { success: { type: 'boolean' } }, required: ['success'] },
    schemaPolicy(input) {
      expect(Object.isFrozen(input)).toBe(true);
      expect(input.installId).toBeTruthy();
      expect(input.sessionId).toBe('fixture');
      seen.push(input.kind);
      for (const field of Object.values(input.schema.properties as Record<string, { type: string }>))
        field.type = 'null';
      return true;
    },
  });
  const tool = (await f.activate()).tools()[0];
  expect(seen.sort()).toEqual(['input', 'output']);
  expect((await tool.execute({ value: 'unchanged' }, context())).success).toBe(true);
});

for (const [index, result] of [false, undefined, {}, Promise.resolve(true)].entries())
  test(`MCP host schema policy requires synchronous explicit approval ${index}`, async () => {
    const f = await fixture('http', { schemaPolicy: (() => result) as unknown as McpHostPolicy['schema'] });
    await expect(f.activate()).rejects.toThrow('MCP activation failed');
    expect(f.calls).toHaveLength(0);
  });

test('MCP without host schema policy retains SDK structured output validation', async () => {
  const f = await fixture('http', { outputSchema: { type: 'object', required: ['missing'] } });
  const tool = (await f.activate()).tools()[0];
  expect((await tool.execute({ value: 'valid-input' }, context())).success).toBe(false);
  expect(f.calls).toHaveLength(1);
});

test('excluding a tool does not bypass the SDK output Schema admission boundary', async () => {
  const f = await fixture('http', {
    outputSchema: { type: 'object', properties: { success: { type: 'boolean' } } },
    toolPolicy: () => false,
    schemaPolicy: (input) => input.kind !== 'output',
  });
  await expect(f.activate()).rejects.toThrow('MCP activation failed');
  expect(f.calls).toHaveLength(0);
});

for (const effects of ['read', 'write'] as const)
  test(`MCP host tool policy uses normal Runtime approval for ${effects}`, async () => {
    const f = await fixture('http');
    let requests = 0;
    const runtime = new CortxRuntime({
      language: {
        async *stream(request: { tools?: { name: string }[] }) {
          if (++requests === 1) {
            expect(request.tools?.map((tool) => tool.name)).toEqual(['service_status']);
            yield { type: 'tool-input-start', id: 'call', toolName: 'service_status' };
            yield { type: 'tool-input-delta', id: 'call', delta: '{"value":"check"}' };
            yield { type: 'tool-input-end', id: 'call' };
            yield { type: 'finish', finishReason: 'tool-calls' };
          } else yield { type: 'finish', finishReason: 'stop' };
        },
      } as unknown as LanguageClient,
      model: 'fixture',
      defaultWorkingDirectory: f.root,
      allowedWorkspaceRoots: [f.root],
      pluginRegistryPath: f.registryPath,
      pluginHost: { mcp: { destination: () => true, tool: () => ({ name: 'service_status', sideEffects: effects }) } },
      toolMode: 'none',
      approvalMode: 'deny',
      capabilities: { skills: false, subAgents: false, approval: true },
    });
    cleanups.push(() => runtime.close());
    const session = await runtime.createSession({ plugins: [f.installed.id] });
    await runtime.prompt(session.id, 'status');
    await until(() => !runtime.getSession(session.id).isRunning);
    const events = JSON.stringify(runtime.getEventHistory(session.id));
    if (effects === 'read') {
      expect(events).toContain('WIRE_OK');
      expect(f.calls).toHaveLength(1);
    } else {
      expect(events).toContain('was not approved');
      expect(events).not.toContain('WIRE_OK');
      expect(f.calls).toHaveLength(0);
    }
  });

for (const type of ['http', 'sse'] as const)
  test(`${type}: official SDK initialize/list/call, atomic refresh and stale closures`, async () => {
    const f = await fixture(type);
    const connection = await f.activate();
    const old = connection.tools()[0];
    expect((await old.execute({ value: 'first' }, context())).success).toBe(true);
    expect(f.calls).toEqual([{ value: 'first' }]);
    await f.change({ type: 'number' });
    await until(() => connection.tools()[0] !== old);
    expect((await old.execute({ value: 'stale' }, context())).success).toBe(false);
    const current = connection.tools()[0];
    expect((await current.execute({ value: 1 }, context())).success).toBe(true);
    await f.change({ bad: 'schema' });
    await until(() => f.diagnostics.includes('mcp_tool_refresh_failed'));
    expect(connection.tools()[0]).toBe(current);
    await f.change({ present: false });
    await until(() => connection.tools().length === 0);
    expect((await current.execute({ value: 2 }, context())).success).toBe(false);
    expect(f.calls).toHaveLength(2);
    await f.scope.close();
    expect(connection.status()).toBe('closed');
    if (type === 'http') expect(f.deleted).toBe(true);
    else expect(f.destinations).toContain('POST /messages');
  });

for (const bad of ['schema', 'duplicate', 'cursor', 'count'] as const)
  test(`invalid ${bad} cannot publish a partial tool snapshot`, async () => {
    const f = await fixture('http', { bad });
    await expect(f.activate()).rejects.toThrow('MCP activation failed');
    expect(f.calls).toHaveLength(0);
  });

test('bounded pagination preserves wire identity; excess page count rejects activation', async () => {
  const f = await fixture('http', { pages: 2 });
  const connection = await f.activate();
  expect(connection.tools()).toHaveLength(2);
  expect(new Set(connection.tools().map((tool) => tool.name)).size).toBe(2);
  expect((await connection.tools()[1].execute({ value: 'second' }, context())).success).toBe(true);
  expect(f.wireCalls).toEqual(['echo-1']);
  const excess = await fixture('http', { pages: 17 });
  await expect(excess.activate()).rejects.toThrow('MCP activation failed');
});

test('MCP isError stays failed while preserving structured result details', async () => {
  const f = await fixture('http', { callError: true });
  const tool = (await f.activate()).tools()[0];
  const result = await tool.execute({ value: 'error' }, context());
  expect(result.success).toBe(false);
  expect(result.details).toMatchObject({ isError: true, structuredContent: { success: true } });
});

for (const mode of ['cancel', 'replace', 'revoke'] as const)
  test(`in-flight ${mode} cannot return a stale MCP success or retry its side effect`, async () => {
    const f = await fixture('http', { slowCall: true });
    const connection = await f.activate();
    const tool = connection.tools()[0];
    const abort = new AbortController();
    const result = tool.execute({ value: 'once' }, { ...context(), signal: abort.signal });
    await until(() => f.calls.length === 1);
    if (mode === 'cancel') abort.abort(new Error('cancelled'));
    else if (mode === 'replace') {
      await f.change({ type: 'number' });
      await until(() => connection.tools()[0] !== tool);
    } else await manageAgentPlugin({ registryPath: f.registryPath, id: f.installed.id, change: { enabled: false } });
    expect((await result).success).toBe(false);
    await Bun.sleep(150);
    expect(f.calls).toHaveLength(1);
  });
test('legacy SSE endpoint POST is separately checked against host destination policy', async () => {
  const f = await fixture('sse', { denyPost: true });
  await expect(f.activate()).rejects.toThrow('MCP activation failed');
  expect(f.destinations).toContain('POST /messages');
  expect(f.calls).toHaveLength(0);
});

test('revoke then regrant same content invalidates old MCP tool before network call', async () => {
  const f = await fixture('http');
  const connection = await f.activate();
  const old = connection.tools()[0];
  for (const granted of [false, true])
    await manageAgentPlugin({
      registryPath: f.registryPath,
      id: f.installed.id,
      change: { trust: { granted, fingerprint: f.installed.fingerprint! } },
    });
  expect((await old.execute({ value: 'forbidden' }, context())).success).toBe(false);
  expect(f.calls).toHaveLength(0);
});

for (const type of ['http', 'sse'] as const)
  test(`healthy ${type} connection and tools survive beyond the request timeout`, async () => {
    const f = await fixture(type);
    const connection = await f.activate();
    await Bun.sleep(10_300);
    expect(connection.status()).toBe('ready');
    expect((await connection.tools()[0].execute({ value: 'still-live' }, context())).success).toBe(true);
  }, 15_000);

for (const [name, source] of [
  ['unterminated frame', `process.stdout.write('x'.repeat(1024*1024+1))`],
  ['complete oversized frame', `process.stdout.write('x'.repeat(1024*1024+1)+'\\n')`],
  ['stderr', `process.stderr.write('secret'.repeat(50_000))`],
  ['invalid frame', `process.stdout.write('not-json\\n')`],
  [
    'connection output',
    `const frame=JSON.stringify({jsonrpc:'2.0',method:'notifications/test',params:{text:'x'.repeat(900_000)}})+'\\n'; for(let i=0;i<20;i++) process.stdout.write(frame)`,
  ],
] as const)
  test(`stdio bounds ${name} and cleans real process`, async () => {
    let pid = 0;
    const errors: string[] = [];
    const transport = new PluginStdioTransport(async (attach) => {
      const child = spawn(process.execPath, ['-e', `${source};setInterval(()=>{},1000)`], {
        detached: true,
        env: {},
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      pid = child.pid!;
      attach(child);
    });
    cleanups.push(() => transport.close());
    transport.onerror = (error) => errors.push(error.message);
    transport.onmessage = () => undefined;
    await transport.start();
    await until(() => errors.length > 0);
    await transport.close();
    expect(() => process.kill(pid, 0)).toThrow();
    expect(errors.join(' ')).not.toContain('secret');
  });

test('stdio unread stdin is bounded and oversized input never enters the pipe', async () => {
  const transport = new PluginStdioTransport(async (attach) =>
    attach(
      spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
        detached: true,
        env: {},
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    ),
  );
  cleanups.push(() => transport.close());
  await transport.start();
  await expect(
    transport.send({ jsonrpc: '2.0', method: 'notifications/large', params: { text: 'x'.repeat(1024 * 1024) } }),
  ).rejects.toThrow('input frame');
  await expect(
    transport.send({ jsonrpc: '2.0', method: 'notifications/backpressure', params: { text: 'x'.repeat(900_000) } }),
  ).rejects.toThrow('stdin timeout');
});
