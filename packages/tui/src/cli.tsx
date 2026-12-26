#!/usr/bin/env bun
import { loadDisplayLocale } from './display-locale.js';
import { render } from 'ink';
import { createLogger } from '@nerax-ai/logger';
import {
  createFilesystemPluginRegistry,
  createFilesystemPluginSecretsBackend,
} from '@nerax-ai/plugin';
import {
  CortxRuntime,
  CortxPluginAdminService,
  ProjectDomain,
  ProjectIdentityStore,
  createRemoteCortxTopology,
  createStandaloneCortxTopology,
  type AsyncCloseable,
} from '@cortx-ai/runtime';
import { join } from 'node:path';
import { HttpPluginAdminClient, type PluginAdminAction } from '@synax-ai/sdk';
import { ensureConfig, getConfigDir, type CortxConfig } from './config.js';
import { createLanguageHost } from './language.js';
import { RemoteRuntimeClient } from './remote-client.js';
import { createLocalRuntimeSession, createRemoteRuntimeSession, type TuiRuntimeMode } from './runtime-session.js';
import { createTuiHost } from './tui-host.js';
import App from './app.js';

const args = process.argv.slice(2);
if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) {
  const { default: { version } } = await import('../package.json', { with: { type: 'json' } });
  console.log(version);
  process.exit(0);
}
if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
  console.log('Usage: cortx [--help | --version]\nStart an interactive local or remote Cortx session. Requires Bun and a terminal.');
  process.exit(0);
}
if (args.length || !process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(args.length ? 'Unknown arguments. Run cortx --help.' : 'Cortx requires an interactive terminal. Run cortx --help.');
  process.exit(1);
}

const log = createLogger({
  appName: 'cortx',
  console: false,
  files: [{ filename: 'cortx-%DATE%.log', level: 'debug' }],
});

function runtimeMode(config: CortxConfig): TuiRuntimeMode {
  const value = process.env.CORTX_TUI_MODE ?? process.env.CORTX_MODE ?? config.runtime?.mode ?? 'local';
  if (value === 'local' || value === 'remote') return value;
  throw new Error(`Unsupported CORTX_TUI_MODE: ${value}`);
}

function remoteOption(config: CortxConfig, key: 'baseUrl' | 'apiKey' | 'sessionId' | 'workingDirectory'): string | undefined {
  const environment: Record<typeof key, string | undefined> = {
    baseUrl: process.env.CORTX_SERVER_URL,
    apiKey: process.env.CORTX_API_KEY,
    sessionId: process.env.CORTX_SESSION_ID,
    workingDirectory: process.env.CORTX_WORKING_DIRECTORY,
  };
  return environment[key] ?? config.runtime?.server?.[key];
}

async function createRemoteComposition(config: CortxConfig, cwd: string) {
  const baseUrl = remoteOption(config, 'baseUrl') ?? 'http://127.0.0.1:3000';
  const apiKey = remoteOption(config, 'apiKey');
  if (!apiKey) throw new Error('Remote TUI requires CORTX_API_KEY or runtime.server.apiKey');
  const client = new RemoteRuntimeClient({ baseUrl, apiKey });
  const lifetime = new AbortController();
  const administration = new HttpPluginAdminClient({ baseUrl, authToken: apiKey, transport: 'cli',
    fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, { ...init,
      // Keep the bound alive while the shared client decodes the response body,
      // not only until fetch has received its headers.
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000), ...(init?.signal ? [init.signal] : [])]) })) as typeof fetch });
  try {
    const session = await createRemoteRuntimeSession({
      client,
      sessionId: remoteOption(config, 'sessionId'),
      create: {
        workingDirectory: remoteOption(config, 'workingDirectory') ?? cwd,
        model: config.model,
        system: config.system,
        maxIterations: config.maxIterations,
        contributions: config.contributions,
      },
    });
    return { session, executeExtension: (action: PluginAdminAction) => administration.execute(action),
      administration: { async close() { lifetime.abort(new Error('TUI administration closed')); } },
      topology: createRemoteCortxTopology({ runtimeClient: client }) };
  } catch (error) {
    lifetime.abort(error);
    await client.close().catch(() => undefined);
    throw error;
  }
}

async function createLocalComposition(config: CortxConfig, cwd: string) {
  const identity = new ProjectIdentityStore({ projectRoot: cwd });
  const runtimeDomainId = identity.resolve({ mode: identity.read() ? 'retain' : 'create' }).runtimeDomainId;
  const registry = createFilesystemPluginRegistry({
    appName: 'cortx',
    runtimeDomainId,
    secretsBackend: createFilesystemPluginSecretsBackend({ appName: 'cortx', runtimeDomainId }),
    logger: log.scope('plugins'),
  });
  const projectDomain = new ProjectDomain({
    registry,
    runtimeDomainId,
    logger: log.scope('project-domain'),
  });
  let languageHost: Awaited<ReturnType<typeof createLanguageHost>> | undefined;
  let runtime: CortxRuntime | undefined;
  const administration = new CortxPluginAdminService({ projectDomain });
  try {
    await projectDomain.start();
    for (const source of config.plugins ?? []) await submitPluginSource(projectDomain, source);
    languageHost = await createLanguageHost(config, projectDomain, log);
    runtime = new CortxRuntime({
      language: languageHost.language,
      model: config.model,
      system: config.system,
      maxIterations: config.maxIterations,
      projectDomain,
      contributions: config.contributions,
      defaultWorkingDirectory: cwd,
      allowedWorkspaceRoots: [cwd],
      toolMode: 'none',
      approvalMode: 'interactive',
      logger: log,
    });
    const session = await createLocalRuntimeSession({
      runtime,
      create: {
        workingDirectory: cwd,
        model: config.model,
        system: config.system,
        maxIterations: config.maxIterations,
        contributions: config.contributions,
        toolMode: 'none',
        approvalMode: 'interactive',
      },
    });
    return {
      session,
      executeExtension: (action: PluginAdminAction) => administration.execute(action, {
        principalId: 'local-cli', transport: 'cli', grants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'],
      }),
      administration,
      topology: createStandaloneCortxTopology({ projectDomain, synax: languageHost, runtime }),
    };
  } catch (error) {
    await closeAll('Local TUI startup', [administration, runtime, languageHost, projectDomain]).catch(() => undefined);
    throw error;
  }
}

async function submitPluginSource(projectDomain: ProjectDomain, source: string): Promise<void> {
  try {
    const mutation = await projectDomain.registry.install(source, { enabled: true });
    if (!mutation.accepted) {
      log.warn(`[tui] Plugin desired revision conflict while submitting ${source}`);
      return;
    }
    const result = await mutation.operation.wait();
    if (result.status !== 'succeeded') {
      log.warn(`[tui] Plugin ${source} is ${result.status}; administration remains available for recovery`);
    }
  } catch (error) {
    log.warn(`[tui] Plugin ${source} could not be submitted: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main(): Promise<void> {
  const config = await ensureConfig();
  const displayLocale = await loadDisplayLocale();
  const cwd = config.workingDirectory ?? process.cwd();
  const mode = runtimeMode(config);
  const setupPath = mode === 'local' && !config.groups?.length && !config.providers?.length
    ? join(getConfigDir(), 'cortx.json') : undefined;
  const composition = mode === 'remote'
    ? await createRemoteComposition(config, cwd)
    : await createLocalComposition(config, cwd);
  let host: Awaited<ReturnType<typeof createTuiHost>> | undefined;
  try {
    host = await createTuiHost({ session: composition.session, executeExtension: composition.executeExtension, logger: log.scope('tui') });
    const { waitUntilExit } = render(<App host={host} setupPath={setupPath} initialDisplayLocale={displayLocale} />, {
      exitOnCtrlC: false,
      patchConsole: true,
    });
    await waitUntilExit();
  } finally {
    await closeAll('TUI shutdown', [host, composition.administration, composition.topology, { close: async () => { await log.close(); } }]);
  }
}

async function closeAll(label: string, owners: Array<AsyncCloseable | undefined>): Promise<void> {
  const failures: unknown[] = [];
  for (const owner of owners) {
    if (!owner) continue;
    try { await owner.close(); }
    catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${label} failed`);
}

main().catch(async (error) => {
  log.error(error);
  await log.close().catch(() => undefined);
  console.error(error);
  process.exitCode = 1;
});
