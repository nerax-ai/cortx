import { open, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { CortxHostScope, awaitHostOperation, RuntimeError, type ProjectDomain } from '@cortx-ai/runtime';
import { noopLogger, validateUiItems, validateUiHostPath, validUiId, WEB_EXTENSION, RUNTIME_COMMAND,
  type ContributionLease, type CortxContributionLease, type CortxContributionConfig, type WebExtensionContribution, type UiDirectory, type UiAsset, type WebExtensionDescriptor, type RuntimeCommand,
} from '@cortx-ai/sdk';

/** Only host assembly can grant assets, bound to a resolved executable lease. */
export interface TrustedWebExtensionAssets {
  lease: CortxContributionLease<typeof WEB_EXTENSION>;
  candidateFingerprint: string;
  root: string;
  files: ReadonlyArray<{ id: string; file: string; mediaType: 'text/javascript' | 'text/css' | 'image/png' | 'image/jpeg' | 'image/webp' | 'font/woff2' }>;
}

/** Host-owned configuration, never read from an Agent Plugin or its manifest. */
export interface ReviewedWebExtensionAssets {
  reference: string;
  candidateFingerprint: string;
  root: string;
  files: ReadonlyArray<TrustedWebExtensionAssets['files'][number] & { sha256: string }>;
}

export type WebExtensionAssetResolver = (signal: AbortSignal) => Promise<readonly TrustedWebExtensionAssets[]>;

/** A fixed review can admit a matching Extension installed/enabled after startup.
 * Registry remains the sole activation/trust authority; this memoizes only the
 * reviewed, immutable asset bytes. Changing the review requires host reassembly.
 */
export function createWebExtensionAssetResolver(project: ProjectDomain,
  declarations: readonly ReviewedWebExtensionAssets[], baseRoot: string): WebExtensionAssetResolver {
  const reviews = structuredClone(declarations);
  const references = new Set<string>();
  for (const review of reviews) {
    if (!review || typeof review.reference !== 'string' || !review.reference.trim() || references.has(review.reference) ||
        typeof review.candidateFingerprint !== 'string' || !review.candidateFingerprint.trim() ||
        typeof review.root !== 'string' || !review.root.trim() || !Array.isArray(review.files) || !review.files.length || review.files.length > 32 ||
        review.files.some(file => !file || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256))) throw new Error('Invalid reviewed Web assets');
    references.add(review.reference);
    review.root = resolve(baseRoot, review.root);
  }
  const admitted = new Map<string, Promise<TrustedWebExtensionAssets>>();
  const resolver: WebExtensionAssetResolver = async signal => {
    signal.throwIfAborted();
    const grants = await Promise.all(reviews.map(async review => {
      try {
        const lease = await project.resolveContribution(WEB_EXTENSION, review.reference);
        if (lease.candidateFingerprint !== review.candidateFingerprint || lease.signal.aborted) return;
        signal.throwIfAborted();
        let pending = admitted.get(review.reference);
        if (!pending) {
          pending = authorizeWebExtensionAssets(project, review.reference, review).then(grant => {
            if (grant.candidateFingerprint !== review.candidateFingerprint || admissions.get(grant)!.assets.some(asset =>
              review.files.find(file => file.id === asset.id)?.sha256 !== asset.sha256)) throw new Error('Web asset review mismatch');
            return grant;
          }).catch(error => {
            if (admitted.get(review.reference) === pending) admitted.delete(review.reference);
            throw error;
          });
          admitted.set(review.reference, pending);
        }
        return await awaitHostOperation(pending, signal);
      } catch { return undefined; } // The directory diagnoses active but ungranted contributions.
    }));
    signal.throwIfAborted();
    return grants.filter((grant): grant is TrustedWebExtensionAssets => grant !== undefined);
  };
  assetResolverProjects.set(resolver, project);
  return resolver;
}

export async function authorizeWebExtensionAssets(project: ProjectDomain, reference: string,
  assets: Pick<TrustedWebExtensionAssets, 'root' | 'files'>): Promise<TrustedWebExtensionAssets> {
  const lease = await project.resolveContribution(WEB_EXTENSION, reference);
  lease.signal.throwIfAborted();
  const grant = Object.freeze({ lease, candidateFingerprint: lease.candidateFingerprint, root: assets.root, files: Object.freeze(assets.files.map(file => Object.freeze({ ...file }))) });
  const bytes = await readGrantedAssets(grant);
  lease.signal.throwIfAborted();
  admissions.set(grant, { project, assets: bytes });
  return grant;
}
interface LoadedExtension {
  lease: ContributionLease;
  scope: CortxHostScope;
  value: WebExtensionContribution;
  assets: Array<Omit<UiAsset, 'path'> & { data: Uint8Array }>;
}
interface LoadedCommand { generation: number; scope: CortxHostScope; value: RuntimeCommand; }
const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_EXTENSION_BYTES = 8 * 1024 * 1024;
const admissions = new WeakMap<TrustedWebExtensionAssets, { project: ProjectDomain; assets: LoadedExtension['assets'] }>();
const assetResolverProjects = new WeakMap<WebExtensionAssetResolver, ProjectDomain>();

/** Derived lease/byte cache only: no plugin inventory or lifecycle authority. */
export class WebExtensionHost {
  readonly #scope = new CortxHostScope('web-extensions', 'application');
  readonly #loaded = new Map<string, Promise<LoadedExtension>>();
  readonly #commands = new Map<string, { generation: number; scope: CortxHostScope; pending: Promise<LoadedCommand> }>();
  get signal(): AbortSignal { return this.#scope.signal; }
  readonly #assets: readonly TrustedWebExtensionAssets[] | WebExtensionAssetResolver;
  readonly #options: { commands?: boolean; webContributions?: readonly CortxContributionConfig[] };
  constructor(readonly project: ProjectDomain, assets: readonly TrustedWebExtensionAssets[] | WebExtensionAssetResolver = [],
    options: { commands?: boolean; webContributions?: readonly CortxContributionConfig[] } = {}) {
    this.#options = structuredClone(options);
    if (typeof assets === 'function' && assetResolverProjects.get(assets) !== project) throw new Error('Web assets require a reviewed resolver for this project');
    this.#assets = typeof assets === 'function' ? assets : Object.freeze([...assets]);
    if (typeof this.#assets !== 'function') this.#validateGrants(this.#assets);
  }

  #validateGrants(grants: readonly TrustedWebExtensionAssets[]) {
    const keys = new Set<string>();
    for (const grant of grants) {
      const key = grant.lease.canonicalId;
      if (grant.lease.descriptor.type !== WEB_EXTENSION || admissions.get(grant)?.project !== this.project || keys.has(key)) throw new Error('Web assets require an authorized unique web.extension grant for this project');
      keys.add(key);
    }
  }

  async #grants(): Promise<readonly TrustedWebExtensionAssets[]> {
    this.#scope.signal.throwIfAborted();
    const grants = typeof this.#assets === 'function'
      ? await awaitHostOperation(this.#assets(this.#scope.signal), this.#scope.signal) : this.#assets;
    this.#scope.signal.throwIfAborted();
    this.#validateGrants(grants);
    return grants;
  }

  async directory(projectId: string, allowed?: readonly string[], basePath?: string): Promise<UiDirectory> {
    if (basePath !== undefined) validateUiHostPath(basePath);
    const path = basePath ?? `/projects/${encodeURIComponent(projectId)}/ui`;
    this.#scope.signal.throwIfAborted();
    const directory: UiDirectory = { extensions: [], commands: [], diagnostics: [] };
    const grants = await this.#grants();
    await Promise.all(grants.map(async grant => {
      const lease = await this.#currentLease(grant);
      if (!lease) return;
      try {
        const loaded = await this.#load(grant, lease);
        this.#assertCurrent(loaded);
        directory.extensions.push(this.#descriptor(loaded, path));
      } catch {
        directory.diagnostics.push({ owner: grant.lease.pluginId, contributionId: grant.lease.descriptor.id, message: 'Web contribution unavailable: invalid definition, conflicting match, or asset load failure' });
      }
    }));
    const snapshot = await this.project.registry.snapshot();
    // Discover actual bindings, not the desired manifest of a failed replacement.
    // The snapshot is only discovery; resolveContribution still authorizes each call.
    for (const [owner, plugin] of Object.entries(snapshot.plugins)) {
      if (plugin.state !== 'active') continue;
      for (const contribution of plugin.contributions ?? []) {
        const contributionId = contribution.id;
        const matches = (item: { owner: string; contributionId: string }) => item.owner === owner && item.contributionId === contributionId;
        if (contribution.type === WEB_EXTENSION && !directory.extensions.some(matches) && !directory.diagnostics.some(matches)) {
          directory.diagnostics.push({ owner, contributionId, message: 'Web target unavailable: no trusted prebuilt asset grant was admitted' });
        }
        if (contribution.type !== RUNTIME_COMMAND || this.#options.commands === false) continue;
        try {
          const lease = await this.project.resolveContribution(RUNTIME_COMMAND, `${owner}/${contributionId}`);
          const command = await this.#command(lease);
          directory.commands.push({ owner, contributionId, generation: command.generation, name: command.value.name, description: command.value.description });
        } catch { directory.diagnostics.push({ owner, contributionId, message: 'Command unavailable or conflicting' }); }
      }
    }
    const matches = new Map<string, number>();
    for (const extension of directory.extensions) for (const item of extension.items) {
      if (item.kind === 'message' || item.kind === 'tool') {
        const key = `${item.kind}:${item.match}`;
        matches.set(key, (matches.get(key) ?? 0) + 1);
      }
    }
    for (const extension of directory.extensions) {
      const suppressedItemIds: string[] = [];
      extension.items = extension.items.filter(item => {
        if ((item.kind === 'tool' || item.kind === 'message') && matches.get(`${item.kind}:${item.match}`)! > 1) {
          suppressedItemIds.push(item.id);
          directory.diagnostics.push({ owner: extension.owner, contributionId: extension.contributionId, message: `Conflicting renderer: ${item.id}` }); return false;
        }
        return true;
      });
      if (suppressedItemIds.length) extension.suppressedItemIds = suppressedItemIds;
    }
    const names = new Map<string, number>();
    directory.commands.forEach(command => names.set(command.name, (names.get(command.name) ?? 0) + 1));
    directory.commands = directory.commands.filter(command => {
      if (names.get(command.name)! < 2) return true;
      directory.diagnostics.push({ owner: command.owner, contributionId: command.contributionId, message: 'Conflicting command name' }); return false;
    });
    // Conflict rejection is host-global, identical to execute(). Visibility must
    // not resurrect a command/renderer whose competing owner is hidden.
    if (allowed) {
      const visible = (item: { owner: string; contributionId: string }) => allowed.includes(`${item.owner}/${item.contributionId}`);
      directory.commands = directory.commands.filter(visible);
      directory.extensions = directory.extensions.filter(visible);
      directory.diagnostics = directory.diagnostics.filter(visible);
    }
    return directory;
  }

  async execute(reference: string, generation: number, args: string, signal: AbortSignal): Promise<void> {
    // Recompute the canonical command projection: direct POST cannot bypass a name conflict.
    const directory = await this.directory('command-check');
    if (!directory.commands.some(item => `${item.owner}/${item.contributionId}` === reference && item.generation === generation)) throw new RuntimeError('invalid_request', 'Command unavailable or conflicting');
    const current = await this.project.resolveContribution(RUNTIME_COMMAND, reference);
    const cached = this.#commands.get(reference);
    const command = cached && await cached.pending;
    if (!command || command.generation !== generation || current.generation !== generation || command.scope.signal.aborted) throw new RuntimeError('invalid_request', 'Command generation is no longer available');
    const operationSignal = AbortSignal.any([signal, command.scope.signal]);
    await awaitHostOperation(Promise.resolve(command.value.handler(args, { signal: operationSignal, abort() {} })), operationSignal);
  }

  async asset(owner: string, contribution: string, generation: number, id: string, digest: string): Promise<LoadedExtension['assets'][number] | undefined> {
    const grant = (await this.#grants()).find(candidate => candidate.lease.pluginId === owner && candidate.lease.descriptor.id === contribution);
    const lease = grant && await this.#currentLease(grant);
    if (!grant || !lease || lease.generation !== generation) return undefined;
    const loaded = await this.#load(grant, lease);
    this.#assertCurrent(loaded);
    return loaded.assets.find(asset => asset.id === id && asset.sha256 === digest);
  }

  async close(): Promise<void> { await this.#scope.close(new Error('Web host closed')); this.#loaded.clear(); this.#commands.clear(); }

  #command(lease: CortxContributionLease<typeof RUNTIME_COMMAND>): Promise<LoadedCommand> {
    const key = lease.canonicalId;
    const previous = this.#commands.get(key);
    if (previous?.generation === lease.generation && !previous.scope.signal.aborted) return previous.pending;
    if (previous) void previous.scope.close().catch(() => undefined);
    const scope = this.#scope.child(`command:${key}:${lease.generation}`, 'application');
    const revoke = () => { scope.abort(new Error('Command lease revoked')); void scope.close().catch(() => undefined); };
    lease.signal.addEventListener('abort', revoke, { once: true });
    scope.defer(() => lease.signal.removeEventListener('abort', revoke));
    const pending = awaitHostOperation(this.project.createCommands([{ use: key }], scope, { instanceId: scope.name }), scope.signal)
      .then(([value]) => { scope.signal.throwIfAborted(); lease.signal.throwIfAborted(); return { generation: lease.generation, scope, value }; })
      .catch(async error => { await scope.close().catch(() => undefined); throw error; });
    const entry = { generation: lease.generation, scope, pending };
    this.#commands.set(key, entry);
    scope.defer(() => { if (this.#commands.get(key) === entry) this.#commands.delete(key); });
    if (lease.signal.aborted) revoke();
    return pending;
  }

  async #currentLease(grant: TrustedWebExtensionAssets): Promise<CortxContributionLease<typeof WEB_EXTENSION> | undefined> {
    if (this.#scope.signal.aborted) return undefined;
    try {
      const current = await this.project.resolveContribution(WEB_EXTENSION, grant.lease.canonicalId);
      if (current.candidateFingerprint !== grant.candidateFingerprint || current.signal.aborted) return undefined;
      return current;
    } catch { return undefined; }
  }

  #assertCurrent(loaded: LoadedExtension) {
    loaded.scope.signal.throwIfAborted();
    loaded.lease.signal.throwIfAborted();
  }

  #load(grant: TrustedWebExtensionAssets, lease: CortxContributionLease<typeof WEB_EXTENSION>): Promise<LoadedExtension> {
    const key = `${lease.canonicalId}:${lease.generation}`;
    let pending = this.#loaded.get(key);
    if (!pending) {
      pending = this.#admit(grant, lease, key).catch(error => {
        if (this.#loaded.get(key) === pending) this.#loaded.delete(key);
        throw error;
      });
      this.#loaded.set(key, pending);
    }
    return pending;
  }

  async #admit(grant: TrustedWebExtensionAssets, lease: CortxContributionLease<typeof WEB_EXTENSION>, key: string): Promise<LoadedExtension> {
    const scope = this.#scope.child(`${lease.canonicalId}:${lease.generation}`, 'application');
    const revoke = () => { scope.abort(new Error('Web lease revoked')); void scope.close().catch(() => undefined); };
    lease.signal.addEventListener('abort', revoke, { once: true });
    scope.defer(() => lease.signal.removeEventListener('abort', revoke));
    if (lease.signal.aborted) revoke();
    try {
      const selected = this.#options.webContributions?.find(item => item.use === lease.canonicalId);
      const value = await awaitHostOperation(lease.invoke(selected?.options ?? {}, {
        signal: scope.signal, instanceId: scope.name, scopeKind: scope.kind, logger: noopLogger,
        abort: reason => scope.abort(reason), dispose: (_value, reason) => scope.close(reason),
        defer: (disposer, label) => scope.defer(disposer, label), acquire: (acquire, dispose, label) => scope.acquire(acquire, dispose, label),
      }), scope.signal) as WebExtensionContribution;
      validateUiItems(value?.items);
      if (!validUiId(value.entry) || grant.files.length > 32 || grant.files.length < 1 || new Set(grant.files.map(file => file.id)).size !== grant.files.length) throw new Error('Invalid asset grant');
      const assets = admissions.get(grant)!.assets;
      if (assets.find(asset => asset.id === value.entry)?.mediaType !== 'text/javascript') throw new Error('Entry must be JavaScript');
      const loaded = { lease, scope, value: structuredClone(value), assets };
      this.#assertCurrent(loaded);
      scope.defer(() => { this.#loaded.delete(key); }, 'release-assets');
      return loaded;
    } catch (error) { await scope.close(error); throw error; }
  }

  #descriptor(loaded: LoadedExtension, basePath: string): WebExtensionDescriptor {
    const { lease, value } = loaded;
    return { owner: lease.pluginId, contributionId: lease.descriptor.id, generation: lease.generation, entry: value.entry, items: structuredClone(value.items),
      assets: loaded.assets.map(({ data: _data, ...asset }) => ({ ...asset,
        path: `${basePath}/assets/${encodeURIComponent(lease.pluginId)}/${encodeURIComponent(lease.descriptor.id)}/${lease.generation}/${asset.id}/${asset.sha256}`,
      })),
    };
  }
}

async function readGrantedAssets(grant: TrustedWebExtensionAssets): Promise<LoadedExtension['assets']> {
      if (grant.files.length < 1 || grant.files.length > 32 || new Set(grant.files.map(file => file.id)).size !== grant.files.length) throw new Error('Invalid asset grant');
      const root = await realpath(grant.root);
      const assets: LoadedExtension['assets'] = [];
      let total = 0;
      for (const file of grant.files) {
        if (!validUiId(file.id) || !['text/javascript', 'text/css', 'image/png', 'image/jpeg', 'image/webp', 'font/woff2'].includes(file.mediaType) || isAbsolute(file.file) || file.file.split(/[\\/]/).includes('..') || file.file.endsWith('.map')) throw new Error('Invalid asset path');
        const target = await realpath(resolve(root, file.file));
        const local = relative(root, target);
        if (!local || local.startsWith(`..`) || isAbsolute(local)) throw new Error('Asset is outside granted root');
        const identity = await stat(target);
        if (!identity.isFile()) throw new Error('Asset must be a regular file');
        const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const metadata = await handle.stat();
          const confirmed = await realpath(resolve(root, file.file));
          const current = await stat(confirmed);
          if (confirmed !== target || metadata.dev !== identity.dev || metadata.ino !== identity.ino || metadata.dev !== current.dev || metadata.ino !== current.ino) throw new Error('Asset identity changed during admission');
          if (!metadata.isFile() || metadata.size > MAX_ASSET_BYTES || total + metadata.size > MAX_EXTENSION_BYTES) throw new Error('Asset size exceeded');
          const buffer = new Uint8Array(MAX_ASSET_BYTES + 1);
          let length = 0;
          while (length < buffer.length) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
            if (!bytesRead) break;
            length += bytesRead;
          }
          if (length > MAX_ASSET_BYTES || total + length > MAX_EXTENSION_BYTES) throw new Error('Asset size exceeded');
          total += length;
          const data = buffer.slice(0, length);
          assets.push({ id: file.id, mediaType: file.mediaType, bytes: length, sha256: createHash('sha256').update(data).digest('hex'), data });
        } finally { await handle.close(); }
      }
      return assets;
}
