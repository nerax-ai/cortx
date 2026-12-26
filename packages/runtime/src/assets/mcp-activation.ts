import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@cortx-ai/sdk';
import type { CortxHostScope } from '../host-scope.js';
import type { PluginMcpResource } from './agent-plugin.js';
import { withInstalledResource, type InstalledHookReference } from './agent-plugin-registry.js';
import { PluginStdioTransport } from './mcp-stdio.js';

export interface McpHostPolicy {
  /** Host returns only explicitly allowed environment variables; no implicit process.env. */
  environment?(input: {
    installId: string;
    resourceId: string;
    sessionId?: string;
    declared: Record<string, string>;
    cwd: string;
  }): Record<string, string>;
  /** Every URL, including SSE endpoint POST and cleanup DELETE, is checked. Default denies all network. */
  destination?(input: { installId: string; resourceId: string; sessionId?: string; url: URL; method: string }): boolean;
  /** Called for the exact destination after policy admission. Bind any secret-store lookup to this URL. */
  headers?(input: {
    installId: string;
    resourceId: string;
    sessionId?: string;
    url: URL;
    declared: Record<string, string>;
  }): Promise<Record<string, string>> | Record<string, string>;
  /** Optional transport seam; host owns any custom implementation's resource bounds. */
  createTransport?(input: {
    reference: Readonly<InstalledHookReference>;
    sessionId?: string;
    signal: AbortSignal;
  }): Transport;
  /** Optional synchronous admission before any input or SDK output Schema compilation.
   * A present policy must return true; detached metadata cannot rewrite the wire Schema.
   * SDK discovers output Schemas before tool selection, so all advertised outputs are checked. */
  schema?(
    input: Readonly<{
      installId: string;
      resourceId: string;
      sessionId?: string;
      kind: 'input' | 'output';
      schema: Readonly<Record<string, unknown>>;
    }>,
  ): boolean;
  /** Reapplied to each discovered wire tool on refresh. False excludes it.
   * Only trusted host policy can classify effects; remote annotations never grant access.
   * Omitted policy/fields preserve the stable generated name and conservative write default. */
  tool?(
    input: Readonly<{
      installId: string;
      resourceId: string;
      sessionId?: string;
      wireName: string;
      description?: string;
      /** Detached copy for host validation, not a schema-rewrite grant. */
      inputSchema: Readonly<Record<string, unknown>>;
    }>,
  ): false | { name?: string; sideEffects?: Tool['sideEffects'] };
}
const stringMap = (value: unknown): Record<string, string> => {
  if (value === undefined) return {};
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.values(value).some((v) => typeof v !== 'string')
  )
    throw new Error('Invalid MCP string map');
  if (JSON.stringify(value).length > 64 * 1024) throw new Error('MCP configuration limit exceeded');
  return { ...value } as Record<string, string>;
};
const validator = new Ajv({ strictSchema: true, strictTypes: false, allowUnionTypes: true, addUsedSchema: false });
/** Start under admission without holding its writer lock until I/O completes.
 * Observe rejection immediately: lock release itself crosses asynchronous turns. */
function started<T>(operation: Promise<T>): { operation: Promise<T> } {
  void operation.catch(() => undefined);
  return { operation };
}
export async function activateMcp(input: {
  registryPath: string;
  reference: InstalledHookReference;
  resource: PluginMcpResource;
  pluginRoot: string;
  cwd: string;
  sessionId?: string;
  scope: CortxHostScope;
  policy?: McpHostPolicy;
  authorize(): boolean;
  diagnostic(code: string): void;
}): Promise<{ tools(): Tool[]; owns(tool: Tool): boolean; status(): 'ready' | 'closed' }> {
  const scope = input.scope.child(`mcp:${input.resource.id}`, 'session');
  const declaration = input.resource.declaration;
  const replaceRoot = (text: string) => {
    const result = text.replace(/\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CODEX_PLUGIN_ROOT)\}/g, () => input.pluginRoot);
    if (result.includes('${') || result.includes('\0')) throw new Error('Unresolved MCP variable');
    return result;
  };
  const admit = <T>(action: () => T, signal = scope.signal) =>
    withInstalledResource(
      input.registryPath,
      input.reference,
      'mcp',
      () => {
        if (!input.authorize()) throw new Error('Host denied MCP resource');
        return action();
      },
      undefined,
      { signal, deadline: Date.now() + 5_000 },
    );
  let transport: Transport | undefined;
  let closing = false;
  let snapshot: Tool[] = [];
  const owned = new WeakSet<Tool>();
  let snapshotIdentity = {};
  const admitSchema = (kind: 'input' | 'output', schema: Record<string, unknown>) => {
    if (
      input.policy?.schema &&
      input.policy.schema(
        Object.freeze({
          installId: input.reference.installId,
          resourceId: input.reference.resourceId,
          sessionId: input.sessionId,
          kind,
          schema: structuredClone(schema),
        }),
      ) !== true
    )
      throw new Error('Host denied MCP Schema');
  };
  const outputValidator = new AjvJsonSchemaValidator();
  const client = new Client(
    { name: 'cortx', version: '0.2.0' },
    {
      capabilities: {},
      jsonSchemaValidator: {
        getValidator<T>(schema: JsonSchemaType) {
          admitSchema('output', schema as Record<string, unknown>);
          return outputValidator.getValidator<T>(schema);
        },
      },
    },
  );
  scope.defer(async () => {
    closing = true;
    snapshot = [];
    snapshotIdentity = {};
    if (transport instanceof StreamableHTTPClientTransport) {
      try {
        await transport.terminateSession();
      } catch {
        input.diagnostic('mcp_remote_cleanup_unknown');
      }
    }
    // Call transport directly as well: the SDK can clear its pointer after an earlier close failure.
    try {
      await client.close();
    } finally {
      await transport?.close();
    }
  }, 'mcp-connection');
  const revoke = () => {
    snapshot = [];
    snapshotIdentity = {};
    void scope.close(new Error('MCP connection failed')).catch(() => input.diagnostic('mcp_cleanup_failed'));
  };
  client.onerror = () => {
    input.diagnostic('mcp_protocol_error');
    // EventSource retries errors internally unless its owner explicitly closes it.
    if (transport instanceof SSEClientTransport) revoke();
  };
  client.onclose = revoke;
  try {
    const type = declaration.type ?? (declaration.command ? 'stdio' : 'http');
    const allowed = new Set(type === 'stdio' ? ['type', 'command', 'args', 'env'] : ['type', 'url', 'headers']);
    if (
      !['stdio', 'http', 'sse'].includes(String(type)) ||
      Object.keys(declaration).some((key) => !allowed.has(key)) ||
      JSON.stringify(declaration).length > 128 * 1024
    )
      throw new Error('Unsupported MCP declaration');
    if (input.policy?.createTransport)
      transport = await admit(() =>
        input.policy!.createTransport!({
          reference: Object.freeze({ ...input.reference }),
          sessionId: input.sessionId,
          signal: scope.signal,
        }),
      );
    else if ((declaration.type ?? (declaration.command ? 'stdio' : 'http')) === 'stdio') {
      if (process.platform !== 'linux' && process.platform !== 'darwin')
        throw new Error('MCP process groups require POSIX');
      if (
        typeof declaration.command !== 'string' ||
        !declaration.command ||
        (declaration.args !== undefined &&
          (!Array.isArray(declaration.args) || declaration.args.some((arg) => typeof arg !== 'string')))
      )
        throw new Error('Invalid MCP command');
      const declared = stringMap(declaration.env);
      const env = stringMap(
        input.policy?.environment?.({ ...input.reference, sessionId: input.sessionId, declared, cwd: input.cwd }),
      );
      if (Object.keys(declared).some((key) => !(key in env)))
        throw new Error('MCP environment requires explicit host allowlist');
      transport = new PluginStdioTransport(async (attach) => {
        await admit(() => {
          // Establish error/exit/pipe ownership in the synchronous spawn segment,
          // before inventoryTransaction awaits lock release.
          attach(
            spawn(replaceRoot(declaration.command as string), ((declaration.args ?? []) as string[]).map(replaceRoot), {
              cwd: input.cwd,
              env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, replaceRoot(value)])),
              detached: true,
              stdio: ['pipe', 'pipe', 'pipe'],
            }),
          );
        });
      });
    } else {
      if (typeof declaration.url !== 'string') throw new Error('Invalid MCP URL');
      const original = new URL(replaceRoot(declaration.url));
      if (!['http:', 'https:'].includes(original.protocol) || original.username || original.password)
        throw new Error('Invalid MCP destination');
      const declaredHeaders = stringMap(declaration.headers);
      const guardedFetch = async (value: string | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(value);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (
          url.origin !== original.origin ||
          url.username ||
          url.password ||
          input.policy?.destination?.({ ...input.reference, sessionId: input.sessionId, url, method }) !== true
        )
          throw new Error('Host denied MCP destination');
        const headers = new Headers(init?.headers);
        const allowed = stringMap(
          await input.policy?.headers?.({
            ...input.reference,
            sessionId: input.sessionId,
            url,
            declared: declaredHeaders,
          }),
        );
        if (Object.keys(declaredHeaders).some((key) => !(key in allowed)))
          throw new Error('MCP headers require host authorization');
        for (const [key, value] of Object.entries(allowed)) headers.set(key, replaceRoot(value));
        const cleanup = closing && method === 'DELETE' && url.href === original.href;
        if (closing && !cleanup) throw new Error('MCP connection is closing');
        const requestAbort = new AbortController();
        const timer = setTimeout(
          () => requestAbort.abort(new Error('MCP request timed out')),
          cleanup ? 1_000 : 10_000,
        );
        const signal = cleanup
          ? requestAbort.signal
          : AbortSignal.any([scope.signal, requestAbort.signal, ...(init?.signal ? [init.signal] : [])]);
        const release = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', release);
        };
        signal.addEventListener('abort', release, { once: true });
        const start = () => started(fetch(url, { ...init, headers, signal, redirect: 'error' }));
        let response: Response;
        try {
          response = await (cleanup ? start() : await admit(start, signal)).operation;
        } catch (error) {
          release();
          throw error;
        }
        // GET's handshake is bounded, but its established notification stream
        // belongs to the scope. Individual RPCs keep their own SDK deadline.
        if (method === 'GET') release();
        let total = 0;
        let cancelled = false;
        const reader = response.body?.getReader();
        if (!reader) {
          release();
          return response;
        }
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) {
                release();
                // Legacy SSE's EOF otherwise schedules an implicit reconnect,
                // with the old tool snapshot and without a new initialize.
                if (type === 'sse' && method === 'GET') revoke();
                return controller.close();
              }
              total += chunk.value.byteLength;
              if (total > 16 * 1024 * 1024) {
                await reader.cancel();
                throw new Error('MCP response limit exceeded');
              }
              controller.enqueue(chunk.value);
            } catch {
              release();
              if (cancelled) return;
              controller.error(new Error('MCP response failed'));
              revoke();
            }
          },
          cancel: (reason) => {
            cancelled = true;
            release();
            return reader.cancel(reason);
          },
        });
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      };
      if (declaration.type === 'sse')
        transport = new SSEClientTransport(original, { fetch: guardedFetch, eventSourceInit: { fetch: guardedFetch } });
      else if (declaration.type === undefined || declaration.type === 'http')
        transport = new StreamableHTTPClientTransport(original, {
          fetch: guardedFetch,
          reconnectionOptions: {
            maxRetries: 0,
            maxReconnectionDelay: 0,
            initialReconnectionDelay: 0,
            reconnectionDelayGrowFactor: 1,
          },
        });
      else throw new Error('Unsupported MCP transport');
    }
    // SDK Client's request timeout starts only after transport.start resolves.
    // SSE start waits for an endpoint event, not merely HTTP response headers.
    // Bound the whole connect, while established streams remain scope-owned.
    scope.signal.throwIfAborted();
    let abortConnect!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abortConnect = () => reject(new Error('MCP connection cancelled'));
      scope.signal.addEventListener('abort', abortConnect, { once: true });
    });
    const connectionTimer = setTimeout(revoke, 5_000);
    try {
      await Promise.race([
        (async () =>
          (await admit(() => started(client.connect(transport!, { signal: scope.signal, timeout: 5_000 }))))
            .operation)(),
        cancelled,
      ]);
    } finally {
      clearTimeout(connectionTimer);
      scope.signal.removeEventListener('abort', abortConnect);
    }
    let refresh: Promise<void> | undefined;
    let pending = false;
    let refreshCount = 0;
    const load = async () => {
      await admit(() => undefined);
      const wireTools: Awaited<ReturnType<Client['listTools']>>['tools'] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let bytes = 0;
      for (let page = 0; ; page++) {
        if (page >= 16) throw new Error('MCP tool page limit exceeded');
        const result = await (
          await admit(() =>
            started(client.listTools(cursor ? { cursor } : undefined, { signal: scope.signal, timeout: 5_000 })),
          )
        ).operation;
        bytes += JSON.stringify(result).length;
        if (bytes > 1024 * 1024 || wireTools.length + result.tools.length > 256)
          throw new Error('MCP tool list limit exceeded');
        wireTools.push(...result.tools);
        cursor = result.nextCursor;
        if (!cursor) break;
        if (cursors.has(cursor)) throw new Error('MCP tool cursor cycle');
        cursors.add(cursor);
      }
      const identity = {};
      const names = new Set<string>();
      const exposedNames = new Set<string>();
      const next = wireTools.flatMap((wire) => {
        if (!wire.name || names.has(wire.name) || JSON.stringify(wire.inputSchema).length > 262_144)
          throw new Error('Invalid MCP tool definition');
        names.add(wire.name);
        const selection = input.policy?.tool
          ? input.policy.tool(
              Object.freeze({
                installId: input.reference.installId,
                resourceId: input.reference.resourceId,
                sessionId: input.sessionId,
                wireName: wire.name,
                description: wire.description,
                inputSchema: structuredClone(wire.inputSchema),
              }),
            )
          : {};
        if (selection === false) return [];
        if (
          !selection ||
          typeof selection !== 'object' ||
          (Object.getPrototypeOf(selection) !== Object.prototype && Object.getPrototypeOf(selection) !== null) ||
          Object.keys(selection).some((key) => key !== 'name' && key !== 'sideEffects') ||
          (selection.name !== undefined &&
            (typeof selection.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(selection.name))) ||
          (selection.sideEffects !== undefined &&
            !['none', 'read', 'write', 'destructive'].includes(selection.sideEffects))
        )
          throw new Error('Invalid MCP host tool policy');
        admitSchema('input', wire.inputSchema);
        const validate = validator.compile(wire.inputSchema);
        const suffix = createHash('sha256')
          .update(JSON.stringify([input.reference.installId, input.reference.resourceId, wire.name]))
          .digest('hex');
        const name = selection.name ?? `mcp_${suffix.slice(0, 60)}`;
        if (exposedNames.has(name)) throw new Error('Duplicate MCP tool alias');
        exposedNames.add(name);
        const tool: Tool = {
          name,
          description: wire.description,
          inputSchema: structuredClone(wire.inputSchema),
          sideEffects: selection.sideEffects ?? 'write',
          async execute(args, context) {
            const signal = AbortSignal.any([scope.signal, ...(context.signal ? [context.signal] : [])]);
            try {
              if (!validate(args)) throw new Error('Invalid MCP tool input');
              const { operation } = await admit(() => {
                if (snapshotIdentity !== identity || closing) throw new Error('MCP tool snapshot was replaced');
                return started(
                  client.callTool({ name: wire.name, arguments: args }, undefined, { signal, timeout: 10_000 }),
                );
              }, signal);
              const value = await operation;
              await admit(() => {
                if (snapshotIdentity !== identity) throw new Error('MCP tool result snapshot is stale');
              }, signal);
              if (JSON.stringify(value).length > 1024 * 1024) throw new Error('MCP tool result limit exceeded');
              if (
                !Array.isArray(value.content) ||
                value.content.some(
                  (part) =>
                    !part ||
                    typeof part !== 'object' ||
                    !['text', 'image', 'audio', 'resource', 'resource_link'].includes(String(part.type)),
                )
              )
                throw new Error('Unsupported MCP result shape');
              return {
                success: value.isError !== true,
                output: value.content
                  .map((part) => (part.type === 'text' ? String(part.text) : JSON.stringify(part)))
                  .join('\n'),
                details: structuredClone(value),
                ...(value.isError ? { error: 'MCP tool reported failure' } : {}),
              };
            } catch {
              return { success: false, error: 'MCP tool failed or authorization expired' };
            }
          },
        };
        owned.add(tool);
        return [tool];
      });
      await admit(() => {
        snapshotIdentity = identity;
        snapshot = next;
      });
    };
    const refreshTools = () => {
      if (closing || scope.signal.aborted) return;
      if (refresh) {
        pending = true;
        return;
      }
      if (++refreshCount > 64) {
        input.diagnostic('mcp_refresh_limit');
        revoke();
        return;
      }
      refresh = load()
        .catch(() => input.diagnostic('mcp_tool_refresh_failed'))
        .finally(() => {
          refresh = undefined;
          if (pending) {
            pending = false;
            refreshTools();
          }
        });
    };
    refresh = load();
    client.setNotificationHandler(ToolListChangedNotificationSchema, refreshTools);
    await refresh;
    refresh = undefined;
    if (pending) {
      pending = false;
      refreshTools();
    }
    return {
      tools: () => (closing || scope.signal.aborted ? [] : snapshot.slice()),
      owns: (tool) => owned.has(tool),
      status: () => (closing || scope.signal.aborted ? 'closed' : 'ready'),
    };
  } catch {
    await scope.close(new Error('MCP activation failed')).catch(() => input.diagnostic('mcp_cleanup_failed'));
    throw new Error('MCP activation failed');
  }
}
