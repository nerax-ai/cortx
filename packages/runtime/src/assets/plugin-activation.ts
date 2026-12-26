import { watch } from 'node:fs';
import { dirname, basename } from 'node:path';
import type { AgentRuntimeExtensions } from '@cortx-ai/sdk';
import type { PluginHookResource } from './agent-plugin.js';
import { createEmptyAgentRuntimeExtensions, snapshotAgentData } from '@cortx-ai/sdk';
import type { CortxHostScope } from '../host-scope.js';
import { createCommandHookRunner, commandHookLifecycles } from './hook-runner.js';
import { compileCommandHook, type HookInput } from './hook-protocol.js';
import { activateMcp, type McpHostPolicy } from './mcp-activation.js';
import {
  installedAuthorizationRevision,
  listInstalledAgentPlugins,
  readAgentPluginInventory,
  resolveAgentPluginReferences,
  observeAgentPluginInventory,
  type InstalledAgentPluginRecord,
  type InstalledHookReference,
} from './agent-plugin-registry.js';

/** Host-owned policy. Plugin manifests cannot inherit process.env or grant themselves permission. */
export interface PluginExecutionHost {
  mcp?: McpHostPolicy;
  env?: Record<string, string>;
  shell?: string;
  authorize?(
    request: Readonly<InstalledHookReference> & {
      sessionId: string;
      principalId?: string;
      workingDirectory: string;
      kind: 'hook' | 'mcp';
    },
  ): boolean;
  onDiagnostic?(diagnostic: { installId: string; resourceId?: string; code: string }): void;
}
export interface PluginActivation {
  extensions: AgentRuntimeExtensions;
  notify(input: HookInput, signal?: AbortSignal, deadline?: number): Promise<void>;
  connections(): PluginConnectionInfo[];
}
export interface PluginConnectionInfo {
  installId: string;
  resourceId: string;
  status: 'ready' | 'failed' | 'closed';
  tools: string[];
}

/** Resources live only in their existing session Effect. No persistent connection registry. */
export async function activateSessionPlugins(input: {
  sessionId: string;
  workingDirectory: string;
  registryPath: string;
  plugins?: string[];
  pluginResources?: string[];
  principalId?: string;
  scope: CortxHostScope;
  host?: PluginExecutionHost;
  allowUninstalledPluginPaths?: boolean;
}): Promise<PluginActivation> {
  const selection = input.pluginResources === undefined ? undefined : new Set(input.pluginResources);
  const extensions = createEmptyAgentRuntimeExtensions();
  let startContext: string[] = [];
  const notifications: ((event: HookInput, signal: AbortSignal | undefined, deadline: number) => Promise<void>)[] = [];
  const connections: (() => PluginConnectionInfo)[] = [];
  const result: PluginActivation = {
    extensions,
    connections: () => connections.map((connection) => connection()),
    async notify(event, signal, ownerDeadline) {
      const deadline = Math.min(ownerDeadline ?? Infinity, Date.now() + 1_000);
      for (const notify of notifications) await notify(event, signal, deadline);
    },
  };
  extensions.lifecycle.push({
    beforeInput({ message }) {
      if (!startContext.length) return { action: 'allow' };
      const rewritten = snapshotAgentData(message);
      if (rewritten.role === 'user') for (const text of startContext) rewritten.content.push({ type: 'text', text });
      startContext = [];
      return { action: 'rewrite', message: rewritten };
    },
    beforeCompaction: (context) =>
      result.notify(
        {
          session_id: context.sessionId,
          run_id: context.runId,
          cwd: input.workingDirectory,
          transcript_path: null,
          hook_event_name: 'PreCompact',
          trigger: 'auto',
        },
        context.signal,
        context.deadline,
      ),
    afterCompaction: (context) =>
      result.notify(
        {
          session_id: context.sessionId,
          run_id: context.runId,
          cwd: input.workingDirectory,
          transcript_path: null,
          hook_event_name: 'PostCompact',
          trigger: 'auto',
        },
        context.signal,
        context.deadline,
      ),
  });
  if (!input.plugins?.length) return result;
  // Restored/copy prompt snapshots remain readable after uninstall. They do not
  // confer execution authority; only currently resolvable installations activate.
  const selected = (
    await Promise.all(
      input.plugins.map((reference) =>
        resolveAgentPluginReferences([reference], {
          registryPath: input.registryPath,
          requireInstalled: !input.allowUninstalledPluginPaths,
        }).catch(() => []),
      ),
    )
  ).flat();
  const inventory = await listInstalledAgentPlugins(input.registryPath);
  const active = [
    ...new Map(
      selected
        .flatMap((plugin) =>
          inventory.filter((item) => item.status === 'available' && item.plugin.path === plugin.path),
        )
        .map((installation) => [installation.id, installation]),
    ).values(),
  ];
  const revocations = new Map<string, { revision: string; scope: CortxHostScope }>();
  const diagnose = (installId: string, code: string, resourceId?: string) => {
    try {
      input.host?.onDiagnostic?.({ installId, resourceId, code });
    } catch {
      /* diagnostic only */
    }
  };
  // Observe before starting external resources, including slow initialize/list.
  // The map contains only resources this scope owns, not another inventory.
  if (active.length) {
    const invalidate = (records: readonly InstalledAgentPluginRecord[]) => {
      for (const [id, entry] of revocations) {
        const current = records.find((record) => record.id === id);
        if (!current || installedAuthorizationRevision(current) !== entry.revision) {
          revocations.delete(id);
          void entry.scope.close(new Error('Plugin authorization changed')).catch(() => diagnose(id, 'cleanup'));
        }
      }
    };
    const unsubscribe = await observeAgentPluginInventory(input.registryPath, invalidate);
    let checking: Promise<void> | undefined;
    const check = () => {
      if (checking || input.scope.signal.aborted) return;
      checking = (async () => {
        let records: Awaited<ReturnType<typeof readAgentPluginInventory>>;
        try {
          records = await readAgentPluginInventory(input.registryPath);
        } catch {
          records = [];
        }
        invalidate(records);
      })().finally(() => {
        checking = undefined;
      });
    };
    const timer = setInterval(check, 500);
    timer.unref?.();
    const watcher = watch(dirname(input.registryPath), (_event, file) => {
      if (!file || String(file) === basename(input.registryPath)) check();
    });
    watcher.on('error', () => {
      /* periodic recheck survives watch loss/atomic rename */
    });
    watcher.unref();
    input.scope.defer(async () => {
      unsubscribe();
      clearInterval(timer);
      watcher.close();
      await checking;
    }, 'plugin-inventory-observer');
  }
  for (const installation of active) {
    if (
      installation.status !== 'available' ||
      !installation.contentKey ||
      !installation.fingerprint ||
      installation.enabled === false ||
      installation.trust?.fingerprint !== installation.fingerprint
    )
      continue;
    const scope = input.scope.child(`plugin:${installation.id}`, 'session');
    const revision = installedAuthorizationRevision(installation);
    const authorized = (reference: InstalledHookReference, kind: 'hook' | 'mcp') => {
      const decision = input.host?.authorize?.({
        ...reference,
        sessionId: input.sessionId,
        principalId: input.principalId,
        workingDirectory: input.workingDirectory,
        kind,
      });
      return decision ?? installation.creatorPrincipalId === input.principalId;
    };
    revocations.set(installation.id, { revision, scope });
    const runner = createCommandHookRunner({
      registryPath: input.registryPath,
      scope,
      cwd: input.workingDirectory,
      env: input.host?.env ?? {},
      shell: input.host?.shell ?? '/bin/sh',
      authorize: (reference) => authorized(reference, 'hook'),
      onDiagnostic: (diagnostic) => diagnose(installation.id, diagnostic.code, diagnostic.resourceId),
    });
    const supported = {
      ...installation,
      plugin: {
        ...installation.plugin,
        resources: installation.plugin.resources.filter((resource) => {
          if (selection && !selection.has(resource.id)) return false;
          if (resource.kind !== 'hook' || resource.executable) return true;
          diagnose(installation.id, 'unsupported_hook', resource.id);
          return false;
        }),
      },
    };
    for (const hook of commandHookLifecycles(runner, [supported])) {
      extensions.lifecycle.push({
        ...(hook.beforeInput
          ? { beforeInput: (input) => (scope.signal.aborted ? { action: 'allow' as const } : hook.beforeInput!(input)) }
          : {}),
        ...(hook.beforeToolCall
          ? {
              beforeToolCall: (input) =>
                scope.signal.aborted ? { action: 'allow' as const } : hook.beforeToolCall!(input),
            }
          : {}),
        ...(hook.afterToolExecute
          ? {
              afterToolExecute: (input) =>
                scope.signal.aborted ? { result: input.result } : hook.afterToolExecute!(input),
            }
          : {}),
        ...(hook.beforeStop
          ? { beforeStop: (input) => (scope.signal.aborted ? { action: 'stop' as const } : hook.beforeStop!(input)) }
          : {}),
      });
    }
    for (const resource of supported.plugin.resources) {
      if (resource.kind !== 'mcp' || (installation.selection && !installation.selection.includes(resource.id)))
        continue;
      const reference = {
        installId: installation.id,
        resourceId: resource.id,
        contentKey: installation.contentKey,
        fingerprint: installation.fingerprint,
        authorizationRevision: revision,
      };
      try {
        const connection = await activateMcp({
          registryPath: input.registryPath,
          reference,
          resource,
          sessionId: input.sessionId,
          pluginRoot: installation.plugin.path,
          cwd: input.workingDirectory,
          scope,
          policy: input.host?.mcp,
          authorize: () => authorized(reference, 'mcp'),
          diagnostic: (code) => diagnose(installation.id, code, resource.id),
        });
        // Dynamic tool snapshots enter the same Core request/final-schema pipeline.
        extensions.tools.push(...connection.tools());
        connections.push(() => ({
          installId: installation.id,
          resourceId: resource.id,
          status: connection.status(),
          tools: connection.tools().map((tool) => tool.name),
        }));
        extensions.lifecycle.push({
          beforeModelRequest(request) {
            return {
              action: 'rewriteTools',
              tools: [...request.tools.filter((tool) => !connection.owns(tool)), ...connection.tools()],
            };
          },
        });
      } catch {
        connections.push(() => ({
          installId: installation.id,
          resourceId: resource.id,
          status: scope.signal.aborted ? 'closed' : 'failed',
          tools: [],
        }));
        diagnose(installation.id, 'mcp_activation_failed', resource.id);
      }
    }
    notifications.push(async (event, signal, deadline) => {
      if (scope.signal.aborted || signal?.aborted) return;
      const resources = supported.plugin.resources
        .filter(
          (resource): resource is PluginHookResource =>
            resource.kind === 'hook' &&
            resource.event === event.hook_event_name &&
            resource.executable &&
            (!installation.selection || installation.selection.includes(resource.id)),
        )
        .sort((a, b) => a.order - b.order);
      for (const resource of resources) {
        if (resource.kind !== 'hook') continue;
        const reference = {
          installId: installation.id,
          resourceId: resource.id,
          contentKey: installation.contentKey!,
          fingerprint: installation.fingerprint!,
          authorizationRevision: revision,
        };
        try {
          const invocation = { signal, deadline };
          if (compileCommandHook(resource).async) {
            const completion = runner.notify(reference, event, invocation).completion;
            if (event.hook_event_name === 'SessionEnd') await completion;
            else void completion.catch(() => undefined);
          } else {
            const output = await runner.run(reference, event, invocation);
            if (event.hook_event_name === 'SessionStart' && output.action === 'allow' && output.context)
              startContext.push(output.context);
          }
        } catch {
          /* notifications cannot revive, deny, or block final cleanup */
        }
      }
    });
  }
  return result;
}
