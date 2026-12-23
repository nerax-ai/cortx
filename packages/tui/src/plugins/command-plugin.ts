import { displayErrorMessage } from '../display-error.js';
import { formatNumber, translate, type DisplayLocale } from '../display-locale.js';
import { definePlugin } from '@nerax-ai/plugin';
import { RUNTIME_COMMAND, defineContributionBinding, type RuntimeCommand } from '@cortx/sdk';
import type { RuntimeSessionInfo } from '@cortx/runtime';
import type { TuiAgentInfo, TuiAgentPluginInfo } from '../runtime-session.js';
import { executeExtensionCommand, type ExtensionExecutor } from './extension-command.js';
import {
  type TuiPlugin,
  type TuiPluginContext,
} from '../types/tui-plugin.js';

export interface CommandPluginDeps {
  getLocale(): DisplayLocale;
  recovery(args: string): Promise<void>;
  context(args: string): Promise<void>;
  fork(args: string): Promise<void>;
  inputs(args: string): Promise<void>;
  changes(args: string): Promise<void>;
  exit(): void;
  clear(): void;
  steer(message: string): void | Promise<void>;
  resume(): void | Promise<void>;
  recoverCommand(choice: import('@cortx/client').CommandRecoveryChoice): Promise<boolean | void>;
  getConfig(): Record<string, unknown>;
  listAgents(): Promise<TuiAgentInfo[]>;
  launchAgent(identifier: string, prompt: string): void | Promise<void>;
  openAgentPicker(): void | Promise<void>;
  listSessions(): Promise<RuntimeSessionInfo[]>;
  switchSession(sessionId: string): void | Promise<void>;
  createWorkspaceSession(workingDirectory: string): void | Promise<void>;
  listAgentPlugins(): Promise<TuiAgentPluginInfo[]>;
  installAgentPlugin(path: string, id?: string): Promise<TuiAgentPluginInfo>;
  manageAgentPlugin(id: string, change: import('@cortx/sdk').AgentPluginChange): Promise<TuiAgentPluginInfo>;
  updateAgentPlugin(id: string): Promise<TuiAgentPluginInfo>;
  uninstallAgentPlugin(id: string): Promise<{ id: string; cleanupPending: boolean }>;
  createAgentPluginSession(ids: string[]): void | Promise<void>;
  executeExtension: ExtensionExecutor;
  showNotice(message: string): void;
  showError(message: string): void;
  getCommands?(): RuntimeCommand[];
}

const commandMetadata = {
  exit: ['/exit', 'Exit the TUI application'],
  quit: ['/quit', 'Exit the TUI application (alias for /exit)'],
  clear: ['/clear', 'Clear the output and reset conversation state'],
  recovery: ['/recovery', 'Review interrupted calls or abandon RUN confirm'],
  context: ['/context', 'Inspect usage, reductions and originals: before N or show N [page N]'],
  fork: ['/fork', 'Preview completed runs, then /fork RUN and /fork RUN confirm'],
  inputs: ['/inputs', 'Check instructions: steer ID, cancel ID, page N or close'],
  changes: ['/changes', 'Review agent files: session|RUN [#CALL] [page N] or close'],
  config: ['/config', 'Show current configuration'],
  steer: ['/steer', 'Steer the active run with a new instruction'],
  resume: ['/resume', 'Resume the active Runtime or Server session'],
  retry: ['/retry', 'Check an unresolved receipt; new confirm explicitly executes again'],
  sessions: ['/sessions', 'List Runtime or Server sessions'],
  session: ['/session', 'Switch sessions or create one for a workspace'],
  agents: ['/agents', 'List available Agent agents'],
  agent: ['/agent', 'Select a Markdown Agent and provide its task'],
  'plugins': ['/plugins', 'List installed AgentPlugins'],
  'plugin': ['/plugin', 'Install or enable AgentPlugins'],
  extensions: ['/extensions', 'Inspect runtime Extensions (separate from Agent Plugins)'],
  extension: ['/extension', 'Manage runtime Extensions and observe their operations'],
  help: ['/help', 'List all available commands'],
} as const satisfies Record<string, readonly [string, string]>;

type CommandId = keyof typeof commandMetadata;

export function commandDescription(name: string, description: string, locale: DisplayLocale = 'en'): string {
  const match = Object.entries(commandMetadata).find(([, metadata]) => metadata[0] === name && metadata[1] === description);
  return match ? translate(locale, `command.${match[0]}`) : description;
}

export function formatAgentList(specs: TuiAgentInfo[], locale: DisplayLocale = 'en'): string {
  if (specs.length === 0) return translate(locale, 'list.agentsEmpty');
  const sorted = [...specs].sort((a, b) => a.name.localeCompare(b.name) || a.plugin.localeCompare(b.plugin));
  const maxNameLen = Math.max(...sorted.map((spec) => spec.name.length));
  return [
    translate(locale, 'list.agents'),
    ...sorted.map((spec) => {
      return `  ${spec.name.padEnd(maxNameLen)}  - ${spec.plugin}/${spec.id}\n      ${spec.description ?? ''}`;
    }),
  ].join('\n');
}

export function formatAgentPluginList(packs: TuiAgentPluginInfo[], locale: DisplayLocale = 'en'): string {
  if (packs.length === 0) return translate(locale, 'list.pluginsEmpty');
  const sorted = [...packs].sort((a, b) => a.id.localeCompare(b.id));
  const maxIdLen = Math.max(...sorted.map((pack) => pack.id.length));
  return [
    translate(locale, 'list.plugins'),
    translate(locale, 'list.inventoryDisclaimer'),
    ...sorted.map((pack) => {
      const name = pack.name && pack.name !== pack.id ? ` · ${pack.name}` : '';
      const version = pack.version ? ` @ ${pack.version}` : '';
      const skills = pack.resources.filter((resource) => resource.kind === 'skill').length;
      const agents = pack.resources.filter((resource) => resource.kind === 'agent').length;
      const selected = pack.selection === undefined ? translate(locale, 'list.all') : pack.selection.length ? pack.selection.join(', ') : translate(locale, 'list.none');
      return [`  ${pack.id.padEnd(maxIdLen)}  - ${translate(locale, 'list.pluginCounts', { skills: formatNumber(locale, skills), agents: formatNumber(locale, agents) })}${name}${version} (${pack.status}, ${translate(locale, pack.enabled === false ? 'list.disabled' : 'list.enabled')}, ${translate(locale, pack.trusted ? 'list.trusted' : 'list.untrusted')})`,
        `      ${pack.fingerprint ?? translate(locale, 'list.historical')}`,
        `      ${translate(locale, 'list.selected', { selection: selected })}`,
        `      ${pack.resources.map(resource => resource.id).join(', ')}`,
        ...pack.diagnostics.map(diagnostic => `      ${diagnostic.code}: ${diagnostic.message}`),
      ].join('\n');
    }),
  ].join('\n');
}

export function parseAgentPluginSessionIds(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function compactPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length === 0 ? path || '/' : parts.slice(-2).join('/');
}

export function formatRuntimeSessionList(sessions: RuntimeSessionInfo[], locale: DisplayLocale = 'en'): string {
  if (sessions.length === 0) return translate(locale, 'list.sessionsEmpty');
  const sorted = [...sessions].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const maxIdLen = Math.max(...sorted.map((session) => session.id.length));
  return [
    translate(locale, 'list.sessions'),
    ...sorted.map((session) => {
      const id = session.id.padEnd(maxIdLen);
      const state = translate(locale, session.isRunning ? 'list.running' : 'list.ready');
      return `  ${id}  - ${state} · ${compactPath(session.workingDirectory)} · ${session.toolMode}/${session.approvalMode}`;
    }),
  ].join('\n');
}

export function commandPlugin(deps: Partial<CommandPluginDeps> = {}): TuiPlugin {
  let fallbackLogger: TuiPluginContext['logger'] | undefined;
  const locale = () => deps.getLocale?.() ?? 'en';
  const t = (key: string, values?: Record<string, string | number>) => translate(locale(), key, values);
  const exit = deps.exit ?? (() => {});
  const clear = deps.clear ?? (() => {});
  const steer = deps.steer ?? (() => {});
  const resume = deps.resume ?? (() => {});
  const showNotice = deps.showNotice ?? ((message) => fallbackLogger?.info(message));
  const showError = deps.showError ?? ((message) => fallbackLogger?.error(message));

  return definePlugin({
    manifest: {
      manifestVersion: 1,
      id: '@cortx/tui-commands',
      name: 'TUI Built-in Commands',
      version: '1.0.0',
      runtime: { main: 'inline' },
      description: 'Core slash commands for the Cortx TUI',
      contributes: {
        [RUNTIME_COMMAND]: Object.entries(commandMetadata).map(([id, [displayName, description]]) =>
          ({ id, displayName, description, executable: true }),
        ),
      },
    },
    setup(ctx: TuiPluginContext): void {
      fallbackLogger = ctx.logger;
      const bind = (id: CommandId, handler: RuntimeCommand['handler']) => {
        const [name, description] = commandMetadata[id];
        ctx.bind(defineContributionBinding(RUNTIME_COMMAND, id, () => ({ name, description, handler })));
      };

      bind('recovery', async args => { await deps.recovery?.(args.trim()); });
      bind('context', async args => { await deps.context?.(args.trim()); });
      bind('fork', async args => { await deps.fork?.(args.trim()); });
      bind('inputs', async args => { await deps.inputs?.(args.trim()); });
      bind('changes', async args => { await deps.changes?.(args.trim()); });
      bind('exit', () => exit());
      bind('quit', () => exit());
      bind('clear', () => clear());
      bind('config', () => ctx.logger.info(JSON.stringify(deps.getConfig?.() ?? {}, null, 2)));
      bind('steer', async (args) => {
        const message = args.trim();
        if (message) await steer(message);
      });
      bind('resume', async () => {
        try {
          await resume();
          showNotice(t('notice.resume'));
        } catch (error) {
          showError(t('error.resume', { reason: displayErrorMessage(error, locale()) }));
        }
      });
      bind('retry', async args => {
        const input = args.trim();
        if (!['', 'new confirm', 'cancel'].includes(input)) return showError(t('error.retryUsage'));
        if (!deps.recoverCommand) return showError(t('error.recoveryUnavailable'));
        try {
          if (await deps.recoverCommand(input === 'new confirm' ? 'new-confirmed' : input === 'cancel' ? 'cancel' : 'retry') === false) return;
          showNotice(input === 'cancel' ? t('notice.recoveryDismissed') : t('notice.commandAcknowledged'));
        } catch (error) { showError(displayErrorMessage(error, locale())); }
      });
      bind('sessions', async () => {
        if (!deps.listSessions) return showError(t('error.sessionsUnavailable'));
        try { showNotice(formatRuntimeSessionList(await deps.listSessions(), locale())); }
        catch (error) { showError(t('error.sessionsFailed', { reason: displayErrorMessage(error, locale()) })); }
      });
      bind('session', async (args) => {
        const [action, ...rest] = args.trim().split(/\s+/).filter(Boolean);
        if (!action) return showError(t('error.sessionUsage'));
        if (action === 'new') {
          const workingDirectory = rest.join(' ').trim();
          if (!deps.createWorkspaceSession) return showError(t('error.sessionCreateUnavailable'));
          if (!workingDirectory) return showError(t('error.sessionNewUsage'));
          try {
            await deps.createWorkspaceSession(workingDirectory);
            showNotice(t('notice.sessionStarted', { path: workingDirectory }));
          } catch (error) { showError(t('error.sessionCreateFailed', { reason: displayErrorMessage(error, locale()) })); }
          return;
        }
        if (!deps.switchSession) return showError(t('error.sessionSwitchUnavailable'));
        try {
          await deps.switchSession(action);
          showNotice(t('notice.sessionSwitched', { id: action }));
        } catch (error) { showError(t('error.sessionSwitchFailed', { reason: displayErrorMessage(error, locale()) })); }
      });
      bind('agents', async () => {
        if (!deps.listAgents) return showError(t('error.agentsUnavailable'));
        try { showNotice(formatAgentList(await deps.listAgents(), locale())); }
        catch (error) { showError(t('error.agentsFailed', { reason: displayErrorMessage(error, locale()) })); }
      });
      bind('agent', async (args) => {
        const input = args.trim();
        const separator = input.search(/\s/);
        const identifier = separator < 0 ? input : input.slice(0, separator);
        const prompt = separator < 0 ? '' : input.slice(separator).trim();
        try {
          if (identifier) {
            if (!prompt.trim()) return showError(t('error.agentUsage'));
            if (!deps.launchAgent) return showError(t('error.agentLaunchUnavailable'));
            await deps.launchAgent(identifier, prompt);
            showNotice(t('notice.agentLaunched', { id: identifier }));
          } else if (deps.openAgentPicker) {
            await deps.openAgentPicker();
          } else {
            showError(t('error.agentPickerUnavailable'));
          }
        } catch (error) { showError(t('error.agentLaunchFailed', { reason: displayErrorMessage(error, locale()) })); }
      });
      bind('plugins', async () => {
        if (!deps.listAgentPlugins) return showError(t('error.pluginsUnavailable'));
        try { showNotice(formatAgentPluginList(await deps.listAgentPlugins(), locale())); }
        catch (error) { showError(t('error.pluginsFailed', { reason: displayErrorMessage(error, locale()) })); }
      });
      for (const id of ['extensions', 'extension'] as const) bind(id, async args => {
        if (!deps.executeExtension) return showError(t('error.extensionUnavailable'));
        try { showNotice(await executeExtensionCommand(id === 'extensions' ? 'list' : args, deps.executeExtension, locale())); }
        catch (error) { showError(t('error.extensionFailed', { reason: displayErrorMessage(error, locale()) })); }
      });
      bind('plugin', async (args) => {
        const [action, ...rest] = args.trim().split(/\s+/).filter(Boolean);
        if (['enable', 'disable', 'select', 'trust', 'revoke', 'update', 'uninstall'].includes(action!)) {
          const [id, value] = rest;
          if (!id) return showError(t('error.pluginId'));
          try {
            if (action === 'update') { if (!deps.updateAgentPlugin) return showError(t('error.pluginManage')); await deps.updateAgentPlugin(id); showNotice(t('notice.pluginUpdated', { id })); }
            else if (action === 'uninstall') { if (!deps.uninstallAgentPlugin) return showError(t('error.pluginManage')); const result = await deps.uninstallAgentPlugin(id); showNotice(t('notice.pluginRemoved', { id, pending: result.cleanupPending ? t('notice.cleanupPending') : '' })); }
            else {
              if (!deps.manageAgentPlugin) return showError(t('error.pluginManage'));
              if ((action === 'trust' || action === 'revoke') && !value) return showError(t('error.pluginFingerprint'));
              if (action === 'select' && value === undefined) return showError(t('error.pluginSelect'));
              const change: import('@cortx/sdk').AgentPluginChange = action === 'enable' || action === 'disable' ? { enabled: action === 'enable' }
                : action === 'select' ? { selection: value === 'all' ? null : value === 'none' ? [] : value!.split(',') }
                : { trust: { fingerprint: value!, granted: action === 'trust' } };
              await deps.manageAgentPlugin(id, change);
              showNotice(t('notice.pluginUpdated', { id }));
            }
          } catch (error) { showError(t('error.pluginFailed', { reason: displayErrorMessage(error, locale()) })); }
          return;
        }
        if (action === 'install') {
          const [path, id] = rest;
          if (!deps.installAgentPlugin) return showError(t('error.pluginInstallUnavailable'));
          if (!path) return showError(t('error.pluginInstallUsage'));
          try { showNotice(t('notice.pluginInstalled', { id: (await deps.installAgentPlugin(path, id)).id })); }
          catch (error) { showError(t('error.pluginInstallFailed', { reason: displayErrorMessage(error, locale()) })); }
          return;
        }
        if (action === 'session') {
          const ids = parseAgentPluginSessionIds(rest.join(' '));
          if (!deps.createAgentPluginSession) return showError(t('error.pluginSessionUnavailable'));
          if (ids.length === 0) return showError(t('error.pluginSessionUsage'));
          try {
            await deps.createAgentPluginSession(ids);
            showNotice(t('notice.pluginSession', { ids: ids.join(', ') }));
          } catch (error) { showError(t('error.pluginSessionFailed', { reason: displayErrorMessage(error, locale()) })); }
          return;
        }
        showError(t('error.pluginUsage'));
      });
      bind('help', () => {
        const commands = deps.getCommands?.();
        if (!commands?.length) return ctx.logger.info(t('palette.available') + ' ' + Object.values(commandMetadata).map(([name]) => name).join(', '));
        const maxNameLen = Math.max(...commands.map((command) => command.name.length));
        ctx.logger.info([t('palette.available'), ...commands.slice().sort((a, b) => a.name.localeCompare(b.name)).map((command) =>
          `  ${command.name.padEnd(maxNameLen)}  - ${commandDescription(command.name, command.description, locale())}`,
        )].join('\n'));
      });
    },
  });
}
