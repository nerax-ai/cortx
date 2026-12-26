/** Browser-only author/host leaf. Never re-export this module from the client root. */
import { validUiId, validateUiItems, validateUiHostPath, type UiDirectory, type UiItem, type UiProjection, type WebExtensionDescriptor } from '@cortx-ai/sdk/ui';
import type { JsonObject } from '@cortx-ai/sdk';
import { authenticatedFetch, type HttpConnection } from './http/http-client.js';
import { FetchSseTransport, type SseSubscription } from './session/sse-transport.js';
import { CortxApiError } from './session/api-client.js';

export interface WebMount {
  update?(projection: Readonly<UiProjection>): void | Promise<void>;
  dispose(): void | Promise<void>;
}
export interface WebMountContext {
  element: HTMLElement;
  signal: AbortSignal;
  projection: Readonly<UiProjection>;
  command(name: string, args?: string): Promise<void>;
  configure(configuration: JsonObject): Promise<void>;
  asset(id: string): Promise<string>;
}
export type WebMountFactory = (context: WebMountContext) => WebMount | Promise<WebMount>;
export interface WebExtensionApi {
  readonly signal: AbortSignal;
  register(id: string, factory: WebMountFactory): void;
  defer(disposer: () => void | Promise<void>): void;
}
export interface WebExtensionModule {
  activate(host: WebExtensionApi): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
}
export interface WebUiContribution { key: string; descriptor: WebExtensionDescriptor; item: UiItem; }
export interface WebUiSnapshot {
  connected: boolean;
  items: readonly WebUiContribution[];
  commands: UiDirectory['commands'];
  diagnostics: UiDirectory['diagnostics'];
}
/** Deployment-owned routing; never populated from an Extension's descriptor. */
export interface WebExtensionHostOptions {
  basePath?: string;
  configurePath?: string;
}
interface Activated {
  descriptor: WebExtensionDescriptor;
  scope: BrowserScope;
  factories: Map<string, WebMountFactory>;
}

/** Owns registered effects, not ESM caches or arbitrary top-level code. */
class BrowserScope {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly #cleanup = new Set<() => void | Promise<void>>();
  #closing?: Promise<void>;
  constructor(parent?: BrowserScope, readonly report: (error: unknown) => void = parent?.report ?? (() => {})) {
    if (parent) {
      const detach = parent.defer(() => this.close());
      const abort = () => this.controller.abort(new Error('UI parent revoked'));
      parent.signal.addEventListener('abort', abort, { once: true });
      if (parent.signal.aborted) abort();
      this.defer(() => { detach(); parent.signal.removeEventListener('abort', abort); });
    }
  }
  defer(disposer: () => void | Promise<void>) {
    if (this.signal.aborted) { void bounded(Promise.resolve().then(disposer), undefined, 3000).catch(this.report); return () => {}; }
    this.#cleanup.add(disposer);
    return () => { this.#cleanup.delete(disposer); };
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.controller.abort(new Error('UI scope revoked'));
    this.#closing = (async () => {
      const errors: unknown[] = [];
      const disposers = [...this.#cleanup].reverse(); this.#cleanup.clear();
      // Each cleanup is bounded and independent; a stuck root cannot suppress other cleanup.
      await Promise.all(disposers.map(async dispose => { try { await bounded(Promise.resolve().then(dispose), undefined, 3000); } catch (error) { errors.push(error); this.report(error); } }));
      if (errors.length) throw new AggregateError(errors, 'UI cleanup failed');
    })();
    return this.#closing;
  }
}

const EMPTY: WebUiSnapshot = freezeProjection({ connected: false, items: [], commands: [], diagnostics: [] });
const MAX_BYTES = 4 * 1024 * 1024;

export class WebExtensionRuntime {
  readonly #root = new BrowserScope(undefined, () => this.#diagnostic('UI resource cleanup failed or timed out'));
  #session = new BrowserScope(this.#root);
  readonly #active = new Map<string, Activated>();
  readonly #activating = new Map<string, { scope: BrowserScope; descriptor: WebExtensionDescriptor }>();
  readonly #listeners = new Set<() => void>();
  #snapshot: WebUiSnapshot = EMPTY;
  #projection: UiProjection = {};
  #subscription?: SseSubscription;
  readonly #streams = new Set<SseSubscription>();
  #refreshing: Promise<void> = Promise.resolve();
  #epoch = 0;
  #retry?: ReturnType<typeof setTimeout>;
  #retryAttempts = 0;
  #stopped = false;
  #liveUpdates = true;
  #streamGeneration = 0;

  readonly #basePath: string;
  readonly #configurePath: string;
  constructor(readonly connection: HttpConnection, readonly projectId: string, options: WebExtensionHostOptions = {}) {
    if (options.basePath !== undefined) validateUiHostPath(options.basePath);
    if (options.configurePath !== undefined) validateUiHostPath(options.configurePath);
    this.#basePath = options.basePath ?? `/projects/${encodeURIComponent(projectId)}/ui`;
    this.#configurePath = options.configurePath ?? '/api/plugins/actions';
  }
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  getSnapshot = (): WebUiSnapshot => this.#snapshot;

  start(): void {
    if (!this.#liveUpdates || this.#subscription || this.#root.signal.aborted || this.#stopped) return;
    const generation = ++this.#streamGeneration;
    const current = () => generation === this.#streamGeneration && this.#liveUpdates && !this.#root.signal.aborted;
    const transport = new FetchSseTransport(this.connection.apiKey, this.connection.baseUrl, this.connection.fetch as typeof fetch);
    const subscription = transport.connect(`${this.#path()}/events`, {
      onOpen: () => { if (current()) void this.refresh(); },
      onFrame: () => { if (current()) { this.#retryAttempts = 0; void this.refresh(); } },
      onDisconnect: error => {
        if (!current()) return;
        this.#streamGeneration++;
        this.#epoch++;
        for (const pending of this.#activating.values()) void pending.scope.close().catch(() => undefined);
        this.#activating.clear();
        this.#publish({ ...this.#snapshot, connected: false });
        this.#subscription?.close(); this.#subscription = undefined;
        const rejected = error instanceof CortxApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
        if (rejected || this.#retryAttempts >= 5) {
          this.#stopped = true;
          this.#diagnostic(rejected ? 'UI event access rejected; reconnect stopped' : 'UI event recovery exhausted; retry the connection');
          return;
        }
        this.#retry = setTimeout(() => this.start(), Math.min(1000 * 2 ** this.#retryAttempts++, 8000));
      },
    });
    this.#subscription = subscription;
    this.#streams.add(subscription);
    void subscription.done.finally(() => this.#streams.delete(subscription));
  }

  async refresh(): Promise<void> {
    const epoch = ++this.#epoch;
    const refresh = this.#refreshing.then(async () => {
      if (this.#root.signal.aborted || epoch !== this.#epoch) return;
      try {
        const { response, bytes } = await fetchBounded(this.connection, this.#path(), { signal: this.#root.signal, redirect: 'error' }, MAX_BYTES);
        if (!response.ok) throw new Error('UI directory unavailable');
        const directory = JSON.parse(new TextDecoder().decode(bytes)) as UiDirectory;
        validateDirectory(directory, this.#path());
        if (epoch !== this.#epoch || this.#root.signal.aborted) return;
        const byKey = new Map(directory.extensions.map(descriptor => [identity(descriptor), descriptor]));
        for (const [key, activated] of this.#active) {
          const incoming = byKey.get(key);
          if (!incoming || JSON.stringify(incoming) !== JSON.stringify(activated.descriptor)) {
            this.#active.delete(key); void activated.scope.close().catch(() => undefined);
          }
        }
        // Directory is authoritative; stale item handles disappear before asynchronous imports.
        const connected = this.#subscription?.isOpen === true;
        this.#publish({ connected, commands: directory.commands, diagnostics: directory.diagnostics, items: this.#items() });
        for (const [key, pending] of this.#activating) if (JSON.stringify(byKey.get(key)) !== JSON.stringify(pending.descriptor)) {
          this.#activating.delete(key); void pending.scope.close().catch(() => undefined);
        }
        if (!connected) return;
        for (const descriptor of directory.extensions) {
          if (this.#active.has(identity(descriptor)) || this.#activating.has(identity(descriptor))) continue;
          void this.#activate(descriptor).then(() => {
            if (!this.#root.signal.aborted) this.#publish({ ...this.#snapshot, items: this.#items() });
          }).catch(() => this.#diagnostic('UI bundle failed to activate', descriptor));
        }
        if (epoch === this.#epoch && !this.#root.signal.aborted) this.#publish({ connected: this.#subscription?.isOpen === true, commands: directory.commands, diagnostics: directory.diagnostics, items: this.#items() });
      } catch {
        if (!this.#root.signal.aborted && epoch === this.#epoch) {
          const message = 'UI directory unavailable; retry the connection';
          const diagnostics = this.#snapshot.diagnostics.filter(item => !(item.owner === 'host' && item.contributionId === 'ui' && item.message === message));
          this.#publish({ ...this.#snapshot, connected: false, diagnostics: [...diagnostics.slice(-49), { owner: 'host', contributionId: 'ui', message }] });
        }
      }
    });
    this.#refreshing = refresh.catch(() => undefined);
    return refresh;
  }

  setLiveUpdates(enabled: boolean): void {
    if (this.#root.signal.aborted || this.#liveUpdates === enabled) return;
    this.#liveUpdates = enabled;
    if (enabled) { this.#stopped = false; this.#retryAttempts = 0; this.start(); return; }
    clearTimeout(this.#retry);
    this.#streamGeneration++;
    this.#epoch++;
    this.#subscription?.close(); this.#subscription = undefined;
    for (const pending of this.#activating.values()) void pending.scope.close().catch(() => undefined);
    this.#activating.clear();
    this.#publish({ ...this.#snapshot, connected: false });
  }

  /** An explicit retry still uses the authenticated stream and directory. */
  retry(): void {
    if (!this.#liveUpdates || this.#root.signal.aborted) return;
    this.setLiveUpdates(false);
    this.setLiveUpdates(true);
  }

  setProjection(projection: UiProjection): void {
    if (projection.sessionId !== this.#projection.sessionId) {
      void this.#session.close().catch(() => undefined);
      this.#session = new BrowserScope(this.#root);
    }
    this.#projection = structuredClone(projection);
  }

  async mount(contribution: WebUiContribution, element: HTMLElement, projection: UiProjection, onFailure: () => void, signal?: AbortSignal): Promise<WebMount> {
    const active = this.#active.get(identity(contribution.descriptor));
    // Only handles from the current visible projection can mount. A factory
    // may be declared/registered yet suppressed; stale handles grant no access.
    if (!active || !this.#snapshot.connected || active.descriptor !== contribution.descriptor ||
        !active.descriptor.items.some(item => item === contribution.item)) throw new Error('UI contribution unavailable');
    // Child effects can run before the Provider's projection effect. Establish
    // the requested session scope before attaching any new session mount.
    if (projection.sessionId !== this.#projection.sessionId) this.setProjection({ sessionId: projection.sessionId });
    const factory = active.factories.get(contribution.item.id);
    if (!factory) throw new Error('UI factory unavailable');
    const scope = new BrowserScope(active.scope);
    const revoke = () => { void scope.close().catch(() => undefined); };
    signal?.addEventListener('abort', revoke, { once: true });
    scope.defer(() => signal?.removeEventListener('abort', revoke));
    if (signal?.aborted) revoke();
    if (contribution.item.scope === 'session') {
      const detach = this.#session.defer(() => scope.close());
      scope.defer(detach);
    }
    scope.defer(() => element.replaceChildren());
    const assert = () => { scope.signal.throwIfAborted(); this.#assertActive(active); };
    let value: WebMount;
    try {
      assert();
      const mounting = Promise.resolve().then(() => factory({ element, signal: scope.signal, projection: structuredClone(projection),
        command: (name, args = '') => { assert(); return this.command(name, args, scope.signal); },
        configure: async configuration => {
          assert();
          const { response, bytes } = await fetchBounded(this.connection, this.#configurePath, { method: 'POST', signal: scope.signal, redirect: 'error',
            headers: { 'X-Cortx-UI-Contribution': `${active.descriptor.owner}/${active.descriptor.contributionId}`, 'X-Cortx-UI-Generation': String(active.descriptor.generation) },
            body: JSON.stringify({ type: 'plugin.configure', pluginId: active.descriptor.owner, configuration }) }, MAX_BYTES);
          const result = JSON.parse(new TextDecoder().decode(bytes)) as { ok?: boolean };
          if (!response.ok || !result.ok) throw new Error('Extension configuration rejected');
          // Configure may invalidate this scope. Never permit another write from it.
          await this.refresh();
        },
        asset: async id => {
          assert();
          const { bytes, mediaType } = await this.#fetchAsset(active.descriptor, id, scope.signal);
          assert();
          const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
          scope.defer(() => URL.revokeObjectURL(url)); return url;
        },
      })).then(mounted => {
        if (!mounted || typeof mounted.dispose !== 'function') throw new Error('UI mount must return a disposer');
        scope.defer(() => mounted.dispose()); return mounted;
      });
      value = await bounded(mounting, scope.signal);
      assert();
    } catch (error) { await scope.close().catch(() => undefined); onFailure(); throw error; }
    return {
      update: async next => {
        try { assert(); await bounded(Promise.resolve(value.update?.(structuredClone(next))), scope.signal); assert(); }
        catch { await scope.close().catch(() => undefined); onFailure(); }
      },
      dispose: () => scope.close(),
    };
  }

  async command(target: string | WebUiSnapshot['commands'][number], args = '', signal: AbortSignal = this.#root.signal): Promise<void> {
    signal.throwIfAborted();
    this.#root.signal.throwIfAborted();
    if (!this.#snapshot.connected) throw new Error('UI host is disconnected');
    // Author calls resolve a current name. Rendered host controls must retain
    // the exact identity they displayed, not redirect a stale click by name.
    const command = this.#snapshot.commands.find(candidate => typeof target === 'string'
      ? candidate.name === target
      : candidate.name === target.name && candidate.owner === target.owner &&
        candidate.contributionId === target.contributionId && candidate.generation === target.generation);
    if (!command) throw new Error('Command unavailable');
    const { response } = await fetchBounded(this.connection, `${this.#path()}/commands`, { method: 'POST', signal, redirect: 'error',
      body: JSON.stringify({ reference: `${command.owner}/${command.contributionId}`, generation: command.generation, args }) }, MAX_BYTES);
    if (!response.ok) throw new Error('Command rejected');
  }

  async close(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#retry);
    const streams = [...this.#streams];
    for (const stream of streams) stream.close();
    this.#subscription = undefined; this.#epoch++;
    try { await Promise.all([this.#root.close(), ...streams.map(stream => stream.done)]); }
    finally { this.#active.clear(); this.#activating.clear(); this.#publish(EMPTY); this.#listeners.clear(); }
  }

  #path() { return this.#basePath; }
  #items(): WebUiContribution[] {
    return [...this.#active.values()].flatMap(active => active.scope.signal.aborted ? [] : active.descriptor.items.filter(item => active.factories.has(item.id)).map(item => ({ key: `${identity(active.descriptor)}/${item.id}`, descriptor: active.descriptor, item })))
      .sort((a, b) => (a.item.order ?? 0) - (b.item.order ?? 0) || a.key.localeCompare(b.key));
  }
  #publish(snapshot: WebUiSnapshot) { this.#snapshot = freezeProjection(snapshot); for (const listener of this.#listeners) try { listener(); } catch { /* isolate consumers */ } }
  #diagnostic(message: string, descriptor?: WebExtensionDescriptor) {
    if (this.#root.signal.aborted) return;
    this.#publish({ ...this.#snapshot, diagnostics: [...this.#snapshot.diagnostics.slice(-49), { owner: descriptor?.owner ?? 'host', contributionId: descriptor?.contributionId ?? 'ui', message }] });
  }
  #assertActive(active: Activated) {
    active.scope.signal.throwIfAborted();
    if (!this.#snapshot.connected || this.#active.get(identity(active.descriptor)) !== active) throw new Error('UI generation unavailable');
  }
  async #activate(descriptor: WebExtensionDescriptor) {
    validateUiItems(descriptor.items);
    const scope = new BrowserScope(this.#root);
    const key = identity(descriptor);
    this.#activating.set(key, { scope, descriptor });
    const factories = new Map<string, WebMountFactory>();
    const current = () => { scope.signal.throwIfAborted(); if (this.#activating.get(key)?.scope !== scope || !this.#snapshot.connected) throw new Error('UI activation superseded'); };
    try {
      const { bytes, mediaType } = await this.#fetchAsset(descriptor, descriptor.entry, scope.signal);
      if (mediaType !== 'text/javascript') throw new Error('UI entry must be JavaScript');
      current(); // Digest, controlled origin, generation and bytes were checked before evaluation.
      const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
      scope.defer(() => URL.revokeObjectURL(url));
      const module = await bounded(import(/* @vite-ignore */ url), scope.signal) as WebExtensionModule;
      current();
      if (typeof module.activate !== 'function') throw new Error('UI module must export activate');
      const activation = Promise.resolve().then(() => module.activate({ signal: scope.signal,
        register: (id, factory) => {
          current();
          const declared = descriptor.items.some(item => item.id === id) || descriptor.suppressedItemIds?.includes(id);
          if (!declared || factories.has(id) || typeof factory !== 'function') throw new Error('Undeclared or duplicate UI factory');
          factories.set(id, factory);
        },
        defer: disposer => { if (typeof disposer !== 'function') throw new Error('Invalid disposer'); scope.defer(disposer); },
      })).then(dispose => { if (dispose) scope.defer(dispose); });
      await bounded(activation, scope.signal);
      current();
      this.#active.set(key, { descriptor, scope, factories });
    } catch (error) { await scope.close().catch(() => undefined); throw error; }
    finally { if (this.#activating.get(key)?.scope === scope) this.#activating.delete(key); }
  }
  async #fetchAsset(descriptor: WebExtensionDescriptor, id: string, signal: AbortSignal) {
    const asset = descriptor.assets.find(item => item.id === id);
    const expected = `${this.#path()}/assets/${encodeURIComponent(descriptor.owner)}/${encodeURIComponent(descriptor.contributionId)}/${descriptor.generation}/${encodeURIComponent(id)}/${asset?.sha256}`;
    if (!asset || asset.path !== expected || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || asset.bytes > MAX_BYTES) throw new Error('Invalid controlled UI asset');
    const { response, bytes } = await fetchBounded(this.connection, expected, { signal, redirect: 'error' }, Math.min(asset.bytes, MAX_BYTES));
    if (!response.ok || response.redirected || response.headers.get('content-type')?.split(';')[0] !== asset.mediaType) throw new Error('UI asset response rejected');
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
    signal.throwIfAborted();
    if (bytes.byteLength !== asset.bytes || digest !== asset.sha256) throw new Error('UI asset integrity mismatch');
    return { bytes, mediaType: asset.mediaType };
  }
}

function identity(descriptor: WebExtensionDescriptor): string { return `${descriptor.owner}/${descriptor.contributionId}@${descriptor.generation}`; }
/** JSON-only public projections share declaration identities with active scopes.
 * Freeze the whole graph so a consumer cannot accidentally rewrite those facts.
 * This is snapshot integrity, not a sandbox for trusted executable code. */
function freezeProjection<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeProjection(child);
    Object.freeze(value);
  }
  return value;
}
function validateDirectory(directory: UiDirectory, path: string): void {
  if (!directory || !Array.isArray(directory.extensions) || directory.extensions.length > 100 || !Array.isArray(directory.commands) || directory.commands.length > 1000 || !Array.isArray(directory.diagnostics) || directory.diagnostics.length > 1000) throw new Error('Invalid UI directory');
  const keys = new Set<string>();
  const names = new Set<string>();
  const matches = new Set<string>();
  const validOwner = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9@][A-Za-z0-9@._/-]{0,159}$/.test(value) && !value.includes('..');
  const validIdentity = (item: { owner: string; contributionId: string; generation: number }) => {
    if (!item || !validOwner(item.owner) || !validUiId(item.contributionId) || !Number.isSafeInteger(item.generation) || item.generation < 1) throw new Error('Invalid UI identity');
    const key = `${item.owner}/${item.contributionId}`;
    if (keys.has(key)) throw new Error('Duplicate UI identity');
    keys.add(key);
  };
  for (const extension of directory.extensions) {
    validIdentity(extension);
    validateUiItems(extension.items);
    const suppressed = extension.suppressedItemIds === undefined ? [] : extension.suppressedItemIds;
    if (!Array.isArray(suppressed) || suppressed.length + extension.items.length > 100 ||
        new Set(suppressed).size !== suppressed.length || suppressed.some(id => !validUiId(id) || extension.items.some(item => item.id === id))) {
      throw new Error('Invalid suppressed UI declarations');
    }
    if (!validUiId(extension.entry) || !Array.isArray(extension.assets) || !extension.assets.length || extension.assets.length > 32) throw new Error('Invalid UI assets');
    const assets = new Set<string>(); let total = 0;
    for (const asset of extension.assets) {
      if (!asset || !validUiId(asset.id) || assets.has(asset.id) || !/^[a-f0-9]{64}$/.test(asset.sha256) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || asset.bytes > MAX_BYTES || !['text/javascript', 'text/css', 'image/png', 'image/jpeg', 'image/webp', 'font/woff2'].includes(asset.mediaType) || asset.path !== `${path}/assets/${encodeURIComponent(extension.owner)}/${encodeURIComponent(extension.contributionId)}/${extension.generation}/${asset.id}/${asset.sha256}`) throw new Error('Invalid controlled UI asset');
      assets.add(asset.id); total += asset.bytes;
    }
    if (total > 2 * MAX_BYTES || extension.assets.find(asset => asset.id === extension.entry)?.mediaType !== 'text/javascript') throw new Error('Invalid UI entry');
    for (const item of extension.items) if (item.kind === 'message' || item.kind === 'tool') {
      const key = `${item.kind}:${item.match}`;
      if (matches.has(key)) throw new Error('Conflicting UI renderer');
      matches.add(key);
    }
  }
  for (const command of directory.commands) {
    validIdentity(command);
    // RuntimeCommand accepts any nonblank name; '/' is an author convention,
    // not a second browser-only command protocol. The response byte limit is
    // already enforced before this shared command projection is consumed.
    if (typeof command.name !== 'string' || !command.name.trim() || names.has(command.name) || typeof command.description !== 'string') throw new Error('Invalid UI command');
    names.add(command.name);
  }
  for (const item of directory.diagnostics) if (!item || !validOwner(item.owner) || !validUiId(item.contributionId) || typeof item.message !== 'string' || item.message.length > 8192) throw new Error('Invalid UI diagnostic');
}
async function fetchBounded(connection: HttpConnection, path: string, init: RequestInit, limit: number) {
  const lifetime = new AbortController();
  const timer = setTimeout(() => lifetime.abort(new Error('UI response timed out')), 10_000);
  const signal = init.signal ? AbortSignal.any([init.signal, lifetime.signal]) : lifetime.signal;
  let response: Response | undefined;
  try {
    const pending = authenticatedFetch(connection, path, { ...init, signal });
    // Even a custom FetchLike that ignores cancellation cannot retain a late body.
    void pending.then(value => { if (signal.aborted) void value.body?.cancel().catch(() => undefined); }, () => undefined);
    response = await bounded(pending, signal);
    const bytes = await readBounded(response, limit, signal);
    return { response, bytes };
  } finally {
    clearTimeout(timer);
    lifetime.abort();
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
  }
}
function bounded<T>(promise: Promise<T>, signal?: AbortSignal, timeoutMs = 10_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => finish(() => reject(new Error('UI operation aborted')));
    const timer = setTimeout(() => finish(() => reject(new Error('UI operation timed out'))), timeoutMs);
    let settled = false;
    const finish = (complete: () => void) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); complete(); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
  });
}
async function readBounded(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const length = response.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > limit)) { await response.body?.cancel(); throw new Error('UI response too large'); }
  if (!response.body) throw new Error('Missing UI response body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new Error('UI response too large');
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  } finally { signal.removeEventListener('abort', abort); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
