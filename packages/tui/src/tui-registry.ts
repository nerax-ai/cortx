import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noopLogger, type Logger } from '@nerax-ai/logger';
import { MemoryPluginSecretsBackend, PluginRegistry, createMemoryPluginRuntimeDomain, normalizeContributionDescriptors,
  type ContributionLease, type DeclarativePlugin } from '@nerax-ai/plugin';
import { CortxHostScope, awaitHostOperation, ProjectDomain } from '@cortx-ai/runtime';
import { RUNTIME_COMMAND, isProjectContributionType, type RuntimeCommand, type RuntimeCommandContext, type JsonObject } from '@cortx-ai/sdk';
import { TUI_RENDERER, TUI_VIEW, isTuiContributionType, type RendererDef, type TuiView,
  type TuiContributionHostContext, type TuiContributionMap, type TuiContributionType } from './types/tui-plugin.js';
import { createBuiltinCommands, type CommandPluginDeps } from './plugins/command-plugin.js';

export interface TuiRegistryOptions {
  logger?: Logger;
  runtimeDomainId?: string;
  root?: string;
  /** Borrow Runtime authority: mixed Extension setup is never repeated in another domain. */
  projectDomain?: ProjectDomain;
}
type TuiLease = ContributionLease<TuiContributionMap[TuiContributionType], TuiContributionHostContext<TuiContributionMap[TuiContributionType]>>;
interface Entry {
  key: string;
  owner: string;
  generation: number;
  scope: CortxHostScope;
  type: TuiContributionType;
  value: TuiContributionMap[TuiContributionType];
}
export interface TuiViewEntry { key: string; owner: string; generation: number; view: TuiView; signal: AbortSignal; }
export interface TuiSnapshot {
  scope: CortxHostScope;
  commands: RuntimeCommand[];
  renderers: RendererDef[];
  views: TuiViewEntry[];
}

/** A live projection over Nerax; owns leases/effects, not installed or enabled state. */
export class TuiRegistry {
  readonly runtimeDomainId: string;
  readonly #project: ProjectDomain;
  readonly #logger: Logger;
  readonly #ownedRoot?: string;
  readonly #hostScope: CortxHostScope;
  readonly #ownsProject: boolean;
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Set<() => void>();
  readonly #errors: Array<{ source: string; error: Error; timestamp: number }> = [];
  #subscription?: Awaited<ReturnType<ProjectDomain['registry']['subscribe']>>;
  #refreshTail: Promise<void> = Promise.resolve();
  #startResult?: Promise<void>;
  #snapshot: TuiSnapshot;
  #closed = false;
  #closeResult?: Promise<void>;
  #builtins: RuntimeCommand[] = [];
  #conflicts: string[] = [];

  constructor(options: TuiRegistryOptions = {}) {
    this.runtimeDomainId = options.projectDomain?.runtimeDomainId ?? options.runtimeDomainId ?? `cortx-tui:${crypto.randomUUID()}`;
    this.#logger = options.logger ?? noopLogger;
    this.#ownsProject = !options.projectDomain;
    this.#ownedRoot = options.projectDomain || options.root ? undefined : mkdtempSync(join(tmpdir(), 'cortx-tui-plugin-domain-'));
    this.#project = options.projectDomain ?? new ProjectDomain({ registry: new PluginRegistry({ domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: this.runtimeDomainId, root: options.root ?? this.#ownedRoot!,
      secretsBackend: new MemoryPluginSecretsBackend(`memory:${this.runtimeDomainId}`), logger: this.#logger.scope('plugins'),
    }) }), logger: this.#logger });
    this.#hostScope = new CortxHostScope(`tui-host:${this.runtimeDomainId}`, 'tui');
    this.#snapshot = { scope: this.#hostScope, commands: [], renderers: [], views: [] };
  }

  async start(): Promise<void> {
    this.#assertOpen();
    this.#startResult ??= (async () => {
      await this.#project.start();
      this.#subscription = await this.#project.registry.subscribe();
      if (this.#closed) { await this.#subscription.return(); return; }
      void this.#watch(); await this.#refresh();
    })();
    return this.#startResult;
  }
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  getSnapshot = (): TuiSnapshot => this.#snapshot;
  getCommands(): RuntimeCommand[] { return this.#snapshot.commands; }
  getRenderers(eventType?: string): RendererDef[] { return eventType ? this.#snapshot.renderers.filter(item => item.eventType === eventType) : this.#snapshot.renderers; }
  rendererKey(renderer: RendererDef): string | undefined {
    const entry = [...this.#entries.values()].find(item => item.type === TUI_RENDERER && item.value === renderer && !item.scope.signal.aborted);
    return entry ? `${entry.key}@${entry.generation}` : undefined;
  }
  getErrors() { return this.#errors as ReadonlyArray<{ source: string; error: Error; timestamp: number }>; }

  // Built-ins capture this host's session and actions. They have no restorable artifact.
  async registerBuiltinCommands(deps: Partial<CommandPluginDeps>): Promise<void> {
    await this.start();
    this.#assertOpen();
    if (this.#builtins.length) throw new Error('Built-in commands already registered');
    this.#builtins = createBuiltinCommands(deps, this.#logger).map(command => this.#guard(command, this.#hostScope));
    this.#publish();
    if (this.#conflicts.length) throw new Error(this.#conflicts.join('; '));
  }

  async registerPlugin(plugin: DeclarativePlugin): Promise<void> {
    this.#assertOpen();
    if (plugin.manifest.id === '@cortx/tui-commands') throw new Error('The built-in TUI command identity is reserved');
    const normalized = normalizeContributionDescriptors(plugin.manifest.contributes ?? {});
    if (!normalized.ok || !normalized.descriptors) throw new Error('Invalid TUI contribution descriptors');
    const unsupported = normalized.descriptors.find(item => !isProjectContributionType(item.type) && !isTuiContributionType(item.type));
    if (unsupported) throw new Error(`Unsupported TUI contribution type: ${unsupported.type}`);
    await this.start();
    const installed = await this.#project.registry.getCatalogEntry(plugin.manifest.id);
    if (installed) throw new Error(`Extension already installed in Runtime: ${plugin.manifest.id}`);
    await this.#project.register(plugin); await this.#refresh();
    if (this.#conflicts.length) throw new Error(this.#conflicts.join('; '));
  }

  async unregisterPlugin(id: string): Promise<void> {
    this.#assertOpen();
    const mutation = await this.#project.registry.uninstall(id);
    if (!mutation.accepted) throw new Error('TUI Extension revision conflict');
    const result = await mutation.operation.wait();
    if (result.status !== 'succeeded') throw new Error(result.diagnostic?.message ?? `TUI Extension settled as ${result.status}`);
    await this.#refresh();
  }

  async configure(entry: TuiViewEntry, configuration: JsonObject): Promise<void> {
    this.#assertOpen(); entry.signal.throwIfAborted();
    const snapshot = await this.#project.registry.snapshot();
    entry.signal.throwIfAborted();
    if (!this.#snapshot.views.includes(entry)) throw new Error('TUI view generation unavailable');
    const result = await this.#project.registry.configure(entry.owner, configuration, { expectedRevision: snapshot.desiredRevision });
    if (!result.accepted) throw new Error('Extension configuration revision conflict');
    const settled = await result.operation.wait();
    if (settled.status !== 'succeeded') throw new Error('Extension configuration rejected');
    await this.#refresh();
  }

  async executeCommand(name: string, args: string, context: RuntimeCommandContext): Promise<boolean> {
    this.#assertOpen();
    const command = this.#snapshot.commands.find(item => item.name === name);
    if (!command) return false;
    try { await command.handler(args, context); }
    catch (error) { this.#logError(`command:${name}`, error); }
    return true;
  }

  close(): Promise<void> {
    if (this.#closeResult) return this.#closeResult;
    this.#closed = true; this.#hostScope.abort(new Error('TUI host closed')); this.#publish();
    this.#closeResult = (async () => {
      const errors: unknown[] = [];
      for (const operation of [
        async () => { await this.#startResult; await this.#subscription?.return(); await this.#refreshTail; },
        () => this.#hostScope.close(),
        () => this.#ownsProject ? this.#project.close() : Promise.resolve(),
      ]) try { await operation(); } catch (error) { errors.push(error); }
      this.#builtins = []; this.#entries.clear(); this.#listeners.clear();
      if (this.#ownedRoot) rmSync(this.#ownedRoot, { recursive: true, force: true });
      if (errors.length) throw new AggregateError(errors, 'TUI host cleanup failed');
    })();
    return this.#closeResult;
  }

  async #watch() {
    try { for await (const _event of this.#subscription!) { if (this.#closed) return; await this.#refresh(); } }
    catch (error) { if (!this.#closed) this.#logError('subscription', error); }
  }
  #refresh(): Promise<void> {
    const next = this.#refreshTail.then(() => this.#closed ? undefined : this.#reconcile());
    this.#refreshTail = next.catch(error => this.#logError('refresh', error));
    return next;
  }

  async #reconcile(): Promise<void> {
    const snapshot = await this.#project.registry.snapshot();
    const keep = new Set<string>();
    const factories: Promise<void>[] = [];
    const additions = new Map<string, Entry>();
    // The desired catalog may describe a failed replacement, not the active bindings.
    // Discover from the existing runtime snapshot; each factory still needs a live lease.
    for (const [owner, plugin] of Object.entries(snapshot.plugins)) {
      if (plugin.state !== 'active') continue;
      for (const descriptor of plugin.contributions ?? []) {
        if (!isTuiContributionType(descriptor.type)) continue;
        const type = descriptor.type;
        const key = `${descriptor.type}:${owner}/${descriptor.id}`;
        keep.add(key);
        factories.push((async () => {
        try {
          const lease = await this.#project.registry.resolveContribution(owner, descriptor.type, descriptor.id) as TuiLease;
          const existing = this.#entries.get(key);
          if (existing?.generation === lease.generation && !existing.scope.signal.aborted) return;
          if (existing) { this.#entries.delete(key); void existing.scope.close().catch(error => this.#logError(key, error)); }
          const scope = this.#hostScope.child(`${key}@${lease.generation}`, 'tui');
          const revoke = () => { scope.abort(new Error('Extension lease revoked')); this.#publish(); void scope.close().catch(error => this.#logError(key, error)); };
          lease.signal.addEventListener('abort', revoke, { once: true });
          scope.defer(() => lease.signal.removeEventListener('abort', revoke), 'lease-listener');
          try {
            let value = await awaitHostOperation(descriptor.type === RUNTIME_COMMAND
              ? this.#project.createCommands([{ use: lease.canonicalId }], scope, { instanceId: scope.name }).then(values => values[0])
              : lease.invoke({}, { instanceId: scope.name, scopeKind: 'tui', signal: scope.signal, logger: this.#logger,
                abort: reason => scope.abort(reason), dispose: (_value, reason) => scope.close(reason),
                defer: (dispose, label) => scope.defer(dispose, label), acquire: (acquire, dispose, label) => scope.acquire(acquire, dispose, label),
              }), scope.signal);
            validate(type, value);
            if (descriptor.type === RUNTIME_COMMAND) value = this.#guard(value as RuntimeCommand, scope);
            scope.signal.throwIfAborted(); lease.signal.throwIfAborted(); this.#assertOpen();
            const entry = { key, owner, generation: lease.generation, scope, type, value };
            additions.set(key, entry);
            scope.defer(() => { if (this.#entries.get(key) === entry) { this.#entries.delete(key); this.#publish(); } }, 'projection-entry');
          } catch (error) { await scope.close(error).catch(cleanup => this.#logError(key, cleanup)); throw error; }
        } catch (error) { this.#logError(key, error); }
        })());
      }
    }
    await Promise.all(factories);
    for (const [key, entry] of additions) if (!entry.scope.signal.aborted) this.#entries.set(key, entry);
    for (const [key, entry] of this.#entries) if (!keep.has(key)) { this.#entries.delete(key); await entry.scope.close().catch(error => this.#logError(key, error)); }
    this.#publish();
  }

  #guard(command: RuntimeCommand, scope: CortxHostScope): RuntimeCommand {
    const guarded: RuntimeCommand = { name: command.name, description: command.description, handler: async (args, context) => {
      scope.signal.throwIfAborted();
      if (!this.#snapshot.commands.includes(guarded)) throw new Error('Command generation unavailable or conflicting');
      const signal = context.signal ? AbortSignal.any([scope.signal, context.signal]) : scope.signal;
      await awaitHostOperation(Promise.resolve(command.handler(args, { ...context, signal })), signal);
    } };
    return guarded;
  }

  #publish() {
    const entries = this.#closed ? [] : [...this.#entries.values()].filter(entry => !entry.scope.signal.aborted);
    const commands = entries.filter(entry => entry.type === RUNTIME_COMMAND).map(entry => entry.value as RuntimeCommand);
    if (!this.#closed) commands.push(...this.#builtins);
    const renderers = entries.filter(entry => entry.type === TUI_RENDERER).map(entry => entry.value as RendererDef);
    const unique = <T,>(items: T[], match: (value: T) => string) => items.filter(item => items.filter(other => match(other) === match(item)).length === 1);
    const commandValues = unique(commands, item => item.name).sort((a, b) => a.name.localeCompare(b.name));
    const rendererValues = unique(renderers, item => `${item.eventType}:${item.toolName ?? '*'}`);
    const duplicates = new Set(commands.filter(command => !commandValues.includes(command)).map(command => command.name));
    this.#conflicts = [...duplicates].map(name => {
      const owners = entries.filter(entry => entry.type === RUNTIME_COMMAND && (entry.value as RuntimeCommand).name === name)
        .map(entry => entry.key.slice(RUNTIME_COMMAND.length + 1));
      if (this.#builtins.some(command => command.name === name)) owners.push('TUI built-in');
      return `Duplicate command ${name}: ${owners.sort().join(', ')}`;
    });
    if (rendererValues.length !== renderers.length) this.#conflicts.push('Conflicting TUI renderer matches are unavailable');
    const views = entries.filter(entry => entry.type === TUI_VIEW).map(entry => this.#snapshot.views.find(existing => existing.key === entry.key && existing.generation === entry.generation && existing.view === entry.value)
      ?? { key: entry.key, owner: entry.owner, generation: entry.generation, signal: entry.scope.signal, view: entry.value as TuiView });
    const equal = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((value, index) => value === b[index]);
    if (equal(commandValues, this.#snapshot.commands) && equal(rendererValues, this.#snapshot.renderers) && equal(views, this.#snapshot.views)) return;
    if (this.#conflicts.length) this.#logError('conflict', new Error(this.#conflicts.join('; ')));
    this.#snapshot = { scope: this.#hostScope, commands: commandValues, renderers: rendererValues,
      views,
    };
    for (const listener of this.#listeners) try { listener(); } catch { /* isolate rendering consumers */ }
  }
  #assertOpen() { if (this.#closed) throw new Error('TUI registry is closed'); }
  #logError(source: string, value: unknown) {
    const error = value instanceof Error ? value : new Error(String(value));
    this.#errors.push({ source, error, timestamp: Date.now() });
    if (this.#errors.length > 100) this.#errors.shift();
    this.#logger.scope('TuiRegistry').error(source, error);
  }
}

function validate(type: TuiContributionType, value: unknown): void {
  if (!value || typeof value !== 'object') throw new Error('Invalid TUI contribution');
  const item = value as Record<string, unknown>;
  if (type === TUI_RENDERER && (typeof item.eventType !== 'string' || !item.eventType || typeof item.render !== 'function' ||
      (item.toolName !== undefined && (typeof item.toolName !== 'string' || !item.toolName || !['tool_use', 'tool_result', 'tool_progress'].includes(item.eventType))))) throw new Error('Invalid TUI renderer');
  if (type === TUI_VIEW && (typeof item.title !== 'string' || !item.title || typeof item.render !== 'function' ||
      !['application', 'session'].includes(String(item.scope)) || !['view', 'panel', 'settings'].includes(String(item.kind)))) throw new Error('Invalid TUI view');
}
