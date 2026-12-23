import { TuiDisplayError } from './display-error.js';
import { localizeContextRow, localizeContextTitle, localizeReceipt } from './display-inspection.js';
import { formatNumber, translate, type DisplayLocale } from './display-locale.js';
import type { Logger } from '@nerax-ai/logger';
import type { RuntimeSessionCreateRequest } from '@cortx/runtime';
import type { DeclarativePlugin } from '@nerax-ai/plugin';
import { commandOutcomeUnknown, type ClientCommandIntent, type SessionCommandRecovery, type RecoverableSessionCommand, type CommandRecoveryChoice } from '@cortx/client';
import { contextLog, recoveryLines, readAgentChanges } from '@cortx/client';
import { formatChangeReview } from './change-review.js';
import { commandPlugin } from './plugins/command-plugin.js';
import type { ExtensionExecutor } from './plugins/extension-command.js';
import type {
  TuiAgentInfo,
  TuiSessionAdapter,
  TuiAgentPluginInfo,
} from './runtime-session.js';
import { TuiRegistry } from './tui-registry.js';

export interface TuiHostActions {
  getDisplayLocale(): DisplayLocale;
  exit(): void;
  clear(): void;
  getConfig(): Record<string, unknown>;
  openAgentPicker(): void | Promise<void>;
  inspect(message: string): void;
  showNotice(message: string): void;
  showError(message: string): void;
}

export interface CreateTuiHostOptions {
  session: TuiSessionAdapter;
  logger?: Logger;
  actions?: Partial<TuiHostActions>;
  plugins?: readonly DeclarativePlugin[];
  executeExtension?: ExtensionExecutor;
}

export interface TuiHost {
  readonly runtimeDomainId: string;
  readonly registry: TuiRegistry;
  readonly sessions: TuiSessionAuthority;
  updateActions(actions: Partial<TuiHostActions>): void;
  close(): Promise<void>;
}

type SessionListener = (session: TuiSessionAdapter) => void;

export class TuiSessionAuthority {
  #current: TuiSessionAdapter;
  readonly #listeners = new Set<SessionListener>();
  readonly #degradedCleanup = new Set<TuiSessionAdapter>();
  #closed = false;
  #closeResult?: Promise<void>;
  #commandGeneration = 0;
  #commandRecovery?: SessionCommandRecovery;
  readonly #recoveryListeners = new Set<() => void>();

  constructor(initial: TuiSessionAdapter) {
    this.#current = initial;
  }

  get current(): TuiSessionAdapter {
    return this.#current;
  }

  subscribe(listener: SessionListener): () => void {
    if (this.#closed) throw new TuiDisplayError('host.closed', 'TUI session authority is closed');
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  listSessions() {
    return this.#current.listSessions();
  }

  async switchSession(sessionId: string): Promise<TuiSessionAdapter> {
    return this.#replace(await this.#current.switchSession(sessionId));
  }

  async createSessionForWorkspace(workingDirectory: string): Promise<TuiSessionAdapter> {
    return this.#replace(await this.#current.createSessionForWorkspace(workingDirectory));
  }

  listAgents(): Promise<TuiAgentInfo[]> {
    return this.#current.listAgents();
  }

  async launchAgent(identifier: string, prompt: string): Promise<TuiSessionAdapter> {
    if (!prompt.trim()) throw new TuiDisplayError('host.emptyTask', 'Agent task must be a non-empty string');
    if (this.#closed || this.#listeners.size === 0) throw new TuiDisplayError('host.noAttachment', 'Agent launch requires an attached TUI');
    const origin = this.#current;
    const next = await origin.createAgentSession(identifier);
    if (this.#closed || this.#current !== origin) {
      await next.close();
      throw new TuiDisplayError('host.agentChanged', 'TUI session changed before Agent launch');
    }
    await this.#replace(next);
    await next.awaitInteractionHost(true);
    if (this.#closed || this.#current !== next) throw new TuiDisplayError('host.agentChanged', 'TUI session changed before Agent launch');
    await this.#executeCommand({ action: 'prompt', message: prompt }, {}, next);
    return next;
  }

  listAgentPlugins(): Promise<TuiAgentPluginInfo[]> {
    return this.#current.listAgentPlugins();
  }

  installAgentPlugin(path: string, id?: string): Promise<TuiAgentPluginInfo> {
    return this.#current.installAgentPlugin(path, id);
  }
  manageAgentPlugin(id: string, change: import('@cortx/sdk').AgentPluginChange): Promise<TuiAgentPluginInfo> { return this.#current.manageAgentPlugin(id, change); }
  updateAgentPlugin(id: string): Promise<TuiAgentPluginInfo> { return this.#current.updateAgentPlugin(id); }
  uninstallAgentPlugin(id: string): Promise<{ id: string; cleanupPending: boolean }> { return this.#current.uninstallAgentPlugin(id); }

  async createSession(request?: RuntimeSessionCreateRequest): Promise<TuiSessionAdapter> {
    return this.#replace(await this.#current.createSession(request));
  }

  prompt(message: string, owner = this.#current, running = owner.getInfo().isRunning): Promise<void> {
    return this.#executeCommand({ action: running ? 'follow-up' : 'prompt', message }, {}, owner);
  }

  steer(message: string, owner = this.#current): Promise<void> {
    return this.#executeCommand({ action: 'steer', message }, {}, owner);
  }

  resume(): Promise<void> { return this.#executeCommand({ action: 'resume' }); }

  abort(owner = this.#current): Promise<void> { return this.#executeCommand({ action: 'abort' }, {}, owner); }

  readonly getCommandRecovery = (): SessionCommandRecovery | undefined => this.#commandRecovery;

  readonly subscribeCommandRecovery = (listener: () => void): (() => void) => {
    this.#recoveryListeners.add(listener);
    return () => this.#recoveryListeners.delete(listener);
  };

  #setCommandRecovery(value: SessionCommandRecovery | undefined): void {
    if (value === this.#commandRecovery) return;
    this.#commandRecovery = value;
    for (const listener of this.#recoveryListeners) listener();
  }

  async recoverCommand(choice: CommandRecoveryChoice): Promise<void> {
    const pending = this.#commandRecovery;
    if (!pending || this.#closed || pending.generation !== this.#commandGeneration || pending.sessionId !== this.#current.getInfo().id)
      throw new TuiDisplayError('host.noRecovery', 'No unresolved command for this session; the session or command changed');
    const owner = this.#current;
    this.#setCommandRecovery(undefined);
    if (choice === 'cancel') return;
    if (this.#closed || owner !== this.#current || pending.generation !== this.#commandGeneration) throw new TuiDisplayError('host.recoveryChanged', 'TUI session or command changed before recovery');
    await this.#executeCommand(pending.command, choice === 'new-confirmed' ? { newIntent: true } : {}, owner);
  }

  async #executeCommand(command: RecoverableSessionCommand, intent: ClientCommandIntent = {}, owner = this.#current): Promise<void> {
    if (this.#closed || owner !== this.#current) throw new TuiDisplayError('host.commandChanged', 'TUI session changed before command');
    const generation = ++this.#commandGeneration;
    const info = owner.getInfo();
    const sessionId = info.id;
    if (info.runId !== undefined && (command.action === 'follow-up' || command.action === 'steer')) intent = { ...intent, expectedRunId: info.runId };
    this.#setCommandRecovery(undefined);
    if (this.#closed || owner !== this.#current || generation !== this.#commandGeneration) throw new TuiDisplayError('host.commandChanged', 'TUI session changed before command');
    if (owner.mode === 'remote' && (command.action === 'prompt' || command.action === 'resume')) {
      // A failed UI attachment is a known pre-send failure, not a lost receipt.
      await owner.awaitInteractionHost();
      if (this.#closed || owner !== this.#current || generation !== this.#commandGeneration) throw new TuiDisplayError('host.commandChanged', 'TUI session changed before command');
    }
    try {
      switch (command.action) {
        case 'prompt': await owner.prompt(command.message, intent); break;
        case 'follow-up': await owner.followUp(command.message, intent); break;
        case 'steer': await owner.steer(command.message, intent); break;
        case 'resume': await owner.resume(intent); break;
        case 'abort': await owner.abort('user interrupt', intent); break;
      }
    } catch (error) {
      if (!this.#closed && owner === this.#current && generation === this.#commandGeneration && owner.mode === 'remote' && commandOutcomeUnknown(error)) {
        this.#setCommandRecovery(Object.freeze({ sessionId, generation, command: Object.freeze({ ...command }) }));
        throw new TuiDisplayError('host.resultUnknown', 'Result unknown. Check history and effects first. /retry checks the original receipt; /retry new confirm explicitly executes again and may duplicate effects; /retry cancel dismisses this choice.', { cause: error });
      }
      throw error;
    }
  }

  async retryCleanup(): Promise<void> {
    const failures: unknown[] = [];
    for (const adapter of [...this.#degradedCleanup]) {
      try {
        await adapter.close();
        this.#degradedCleanup.delete(adapter);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'TUI session cleanup retry failed');
  }

  close(): Promise<void> {
    if (this.#closeResult) return this.#closeResult;
    this.#closed = true;
    this.#commandGeneration++;
    this.#listeners.clear();
    this.#closeResult = closeAdapters('TUI session authority', [this.#current, ...this.#degradedCleanup]);
    try { this.#setCommandRecovery(undefined); }
    finally { this.#recoveryListeners.clear(); }
    return this.#closeResult;
  }

  async #replace(next: TuiSessionAdapter): Promise<TuiSessionAdapter> {
    if (this.#closed) {
      await next.close().catch(() => undefined);
      throw new TuiDisplayError('host.closed', 'TUI session authority is closed');
    }
    if (next === this.#current) return next;
    const previous = this.#current;
    this.#commandGeneration++;
    this.#current = next;
    try {
      this.#setCommandRecovery(undefined);
      for (const listener of this.#listeners) listener(next);
    } finally {
      try {
        await previous.close();
      } catch {
        this.#degradedCleanup.add(previous);
      }
    }
    return next;
  }
}

export async function createTuiHost(options: CreateTuiHostOptions): Promise<TuiHost> {
  const registry = new TuiRegistry({ logger: options.logger, projectDomain: options.session.projectDomain });
  const sessions = new TuiSessionAuthority(options.session);
  let actions: Partial<TuiHostActions> = { ...options.actions };
  let closeResult: Promise<void> | undefined;
  let inspection = 0;
  let fork: { owner: TuiSessionAdapter; preview: import('@cortx/client').ForkPreview; request: number } | undefined;

  const action = <TKey extends keyof TuiHostActions>(key: TKey, ...args: Parameters<TuiHostActions[TKey]>) => {
    const handler = actions[key] as ((...input: Parameters<TuiHostActions[TKey]>) => ReturnType<TuiHostActions[TKey]>) | undefined;
    return handler?.(...args);
  };

  const locale = () => action('getDisplayLocale') ?? 'en';
  const t = (key: string, values?: Record<string, string | number>) => translate(locale(), key, values);

  try {
    await registry.registerPlugin(commandPlugin({
      getLocale: locale,
      recovery: async args => {
        const request = ++inspection;
        const owner = sessions.current;
        if (args === 'close') { action('inspect', ''); return; }
        const current = () => sessions.current === owner && request === inspection;
        try {
          const info = owner.inspectInputs ? await owner.inspectInputs() : owner.getInfo();
          if (!current()) return;
          const match = /^abandon (\d+) confirm$/.exec(args);
          if (match && info.recoveryReview && info.runId === Number(match[1])) {
            await owner.abort('Abandon after review', { expectedRunId: info.runId });
            if (current()) action('inspect', t('recovery.abandoned'));
            return;
          }
          const lines = locale() === 'en' ? recoveryLines(info) : !info.recoveryReview
            ? [t(info.resumable ? 'recovery.safe' : 'recovery.noCheckpoint')]
            : [t('recovery.blocked', { run: info.runId ?? '?' }), t('recovery.compare'), ...info.recoveryReview.map(call => [call.tool, call.id, t(({ completed: 'recovery.completed', not_started: 'recovery.notStarted', interrupted: 'recovery.interrupted', unknown: 'recovery.unknown' } as const)[call.status])].join(' · '))];
          if (info.recoveryReview) lines.push('/recovery abandon ' + info.runId + ' confirm · /recovery close');
          action('inspect', lines.map(line => line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')).join('\n'));
        } catch {
          if (current()) action('inspect', t('recovery.unavailable'));
        }
      },
      context: async args => {
        const request = ++inspection;
        const owner = sessions.current;
        if (args === 'close') { action('inspect', ''); return; }
        const match = /^(?:before ([1-9]\d*)|show ([1-9]\d*)(?: page ([1-9]\d*))?)?$/.exec(args);
        if (!match || !owner.changeHistory) {
          action('inspect', owner.changeHistory ? '/context [before N|show N [page N]|close]' : t('context.unavailable'));
          return;
        }
        try {
          const info = owner.inspectInputs ? await owner.inspectInputs() : owner.getInfo();
          const before = match[2] ? Number(match[2]) + 1 : match[1] ? Number(match[1]) : undefined;
          const log = await contextLog(info, owner.changeHistory, before, match[2] ? 1 : 12);
          if (sessions.current !== owner || request !== inspection) return;
          const lines = [localizeContextTitle(log.title, locale()), ...log.rows.map(row => localizeContextRow(row.label, locale()))];
          if (match[2]) {
            const page = Number(match[3] ?? 1);
            const value = log.rows[0]?.original;
            lines.push(value?.slice((page - 1) * 600, page * 600) || t('context.noText'));
            if (value && page * 600 < value.length) lines.push('/context show ' + match[2] + ' page ' + (page + 1));
          }
          if (log.before) lines.push('/context before ' + log.before);
          if (log.truncated) lines.push(t('context.earlierUnavailable'));
          lines.push('/context show N · /context close');
          action('inspect', lines.map(line => line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')).join('\n'));
        } catch {
          if (sessions.current === owner && request === inspection) action('inspect', t('context.retry'));
        }
      },
      fork: async args => {
        const owner = sessions.current;
        const request = ++inspection;
        const pending = fork;
        fork = undefined;
        if (args === 'close') { action('inspect', ''); return; }
        const current = () => sessions.current === owner && request === inspection;
        if (!owner.forkPreviews || !owner.forkAt) { action('inspect', t('fork.unavailable')); return; }
        const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
        try {
          const confirm = /^([1-9]\d*) confirm$/.exec(args);
          if (confirm) {
            if (!pending || pending.request !== request - 1 || pending.owner !== owner || pending.preview.runId !== Number(confirm[1])) {
              action('inspect', t('fork.previewFirst'));
              return;
            }
            const id = await owner.forkAt(pending.preview);
            if (!current()) return;
            await sessions.switchSession(id);
            action('inspect', '');
            return;
          }
          const list = await owner.forkPreviews();
          if (!current()) return;
          if (!list.length) { action('inspect', t('fork.noRuns')); return; }
          const preview = list.find(item => String(item.runId) === args);
          if (preview) {
            fork = { owner, preview, request };
            action('inspect', [
              t('fork.source', { session: clean(owner.getInfo().id), run: preview.runId, sequence: preview.point.throughSequence }),
              clean(preview.prompt), clean(preview.answer), t('fork.workspace'),
              '/fork ' + preview.runId + ' confirm · /fork close',
            ].join('\n'));
          } else {
            const page = Number(/^page ([1-9]\d*)$/.exec(args)?.[1] ?? 1);
            action('inspect', [t('fork.completed'),
              ...list.slice((page - 1) * 6, page * 6).map(item => item.runId + ' · ' + clean(item.prompt.slice(0, 72)))].join('\n'));
          }
        } catch (error) {
          if (current()) action('inspect', t('fork.failed', { reason: clean(error instanceof Error ? error.message : '') }));
        }
      },
      inputs: async args => {
        const request = ++inspection;
        const owner = sessions.current;
        if (args === 'close') { action('inspect', ''); return; }
        const match = /^(?:(steer|cancel)\s+(\S+)|page ([1-9]\d*))?$/.exec(args);
        if (!match || !owner.inspectInputs) {
          action('inspect', owner.inspectInputs ? '/inputs [steer ID|cancel ID|page N|close]' : t('inputs.unavailable'));
          return;
        }
        try {
          const session = await owner.inspectInputs(match[1] ? { action: match[1] === 'steer' ? 'steer' : 'cancel', inputId: match[2] } : undefined);
          if (sessions.current !== owner || request !== inspection) return;
          const list = session.inputReceipts?.slice().reverse();
          const page = Number(match[3] ?? 1);
          const rows = list?.slice((page - 1) * 5, page * 5).map(item =>
            [item.inputId, localizeReceipt(item, locale()), item.message.slice(0, 100)].join('  ').replace(/[\x00-\x1f\x7f-\x9f]/g, ' '));
          action('inspect', [
            '/inputs [steer ID|cancel ID|page N|close]  ' + page + '/' + Math.max(1, Math.ceil((list?.length ?? 0) / 5)),
            ...(rows?.length ? rows : [t(list ? 'inputs.empty' : 'inputs.unavailable')]),
          ].join('\n'));
        } catch {
          if (sessions.current === owner && request === inspection)
            action('inspect', t('inputs.changed'));
        }
      },
      changes: async args => {
        const request = ++inspection;
        const owner = sessions.current;
        if (args === 'close') { action('inspect', ''); return; }
        const match = /^(session|\d+)?(?:\s+#(\d+))?(?:\s+page ([1-9]\d*))?$/.exec(args);
        if (!match || !owner.changeHistory) {
          action('inspect', owner.changeHistory ? '/changes session|RUN [#CALL] [page N]' : t('changes.unavailable'));
          return;
        }
        try {
          const run = match[1] && match[1] !== 'session' ? Number(match[1]) : undefined;
          const review = await readAgentChanges(owner.getInfo().id, owner.changeHistory, run);
          if (sessions.current === owner && request === inspection) action('inspect', formatChangeReview(review, match, locale()));
        } catch {
          if (sessions.current === owner && request === inspection) action('inspect', t('changes.retry'));
        }
      },
      exit: () => action('exit'),
      clear: () => action('clear'),
      getConfig: () => action('getConfig') ?? {},
      openAgentPicker: () => action('openAgentPicker'),
      showNotice: (message) => action('showNotice', message),
      showError: (message) => action('showError', message),
      steer: (message) => sessions.steer(message),
      resume: () => sessions.resume(),
      recoverCommand: async choice => {
        const owner = sessions.current;
        try { await sessions.recoverCommand(choice); }
        catch (error) { if (sessions.current !== owner) return false; throw error; }
        // A late receipt must not display success/error in another Session.
        return sessions.current === owner;
      },
      listSessions: () => sessions.listSessions(),
      switchSession: async (sessionId) => { await sessions.switchSession(sessionId); },
      createWorkspaceSession: async (workingDirectory) => { await sessions.createSessionForWorkspace(workingDirectory); },
      listAgents: () => sessions.listAgents(),
      launchAgent: async (identifier, prompt) => { await sessions.launchAgent(identifier, prompt); },
      executeExtension: options.executeExtension,
      listAgentPlugins: () => sessions.listAgentPlugins(),
      installAgentPlugin: (path, id) => sessions.installAgentPlugin(path, id),
      manageAgentPlugin: (id, change) => sessions.manageAgentPlugin(id, change),
      updateAgentPlugin: (id) => sessions.updateAgentPlugin(id),
      uninstallAgentPlugin: (id) => sessions.uninstallAgentPlugin(id),
      createAgentPluginSession: async (ids) => { await sessions.createSession({ plugins: ids }); },
      getCommands: () => registry.getCommands(),
    }));
    for (const plugin of options.plugins ?? []) await registry.registerPlugin(plugin);
  } catch (error) {
    await closeOwners('TUI Host startup', [sessions, registry]).catch(() => undefined);
    throw error;
  }

  return {
    runtimeDomainId: registry.runtimeDomainId,
    registry,
    sessions,
    updateActions(next) {
      actions = { ...actions, ...next };
    },
    close() {
      closeResult ??= closeOwners('TUI Host', [sessions, registry]);
      return closeResult;
    },
  };
}

async function closeAdapters(label: string, adapters: TuiSessionAdapter[]): Promise<void> {
  const unique = [...new Set(adapters)];
  const failures: unknown[] = [];
  for (const adapter of unique) {
    try { await adapter.close(); }
    catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${label} close failed`);
}

async function closeOwners(label: string, owners: Array<{ close(): Promise<void> }>): Promise<void> {
  const failures: unknown[] = [];
  for (const owner of owners) {
    try { await owner.close(); }
    catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${label} close failed`);
}
