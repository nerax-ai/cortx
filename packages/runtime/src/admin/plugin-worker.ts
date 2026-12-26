import type { PortableAdminInventoryItem } from '@cortx-ai/sdk';
import type {
  AnyContributionBinding,
  CandidateLoadContext,
  DesiredPluginState,
  ExternalCandidateLoaderWrapper,
} from '@nerax-ai/plugin';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { AdminDomainError } from './errors.js';
import { canonicalDestination } from './secret-store.js';

export interface RestrictedPluginWorkerActivationRequest {
  protocolVersion: 1;
  plugin: {
    id: string;
    revision: number;
    digest: string;
    version?: string;
    candidateFingerprint?: string;
    hostGeneration?: number;
    artifact?: { kind: 'filesystem'; path: string; readOnly: true };
  };
  grants: {
    capabilities: string[];
    workspaceRoots: string[];
    networkDestinations: string[];
    environment: Record<string, never>;
    secretHandles: never[];
  };
}

export interface RestrictedPluginWorkerPort {
  readonly available: boolean;
  readonly isolation: string;
  activate(
    request: RestrictedPluginWorkerActivationRequest,
    signal?: AbortSignal,
  ): Promise<{ generation: string; bindings?: readonly AnyContributionBinding[] }>;
  unload(pluginId: string, generation: string): void | Promise<void>;
}

export interface RestrictedPluginGrantReview {
  capabilities: string[];
  workspaceRoots: string[];
  networkDestinations: string[];
}

export interface RestrictedPluginCandidateLoaderOptions {
  boundary: RestrictedPluginExecutionBoundary;
  auditedBuiltIns?: Readonly<Record<string, readonly string[]>>;
  reviewGrants(
    desired: DesiredPluginState,
    digest: string,
    context: CandidateLoadContext,
  ): RestrictedPluginGrantReview | undefined | Promise<RestrictedPluginGrantReview | undefined>;
}

export interface RestrictedPluginWorkerActivation {
  generation: string;
  isolation: string;
  bindings?: readonly AnyContributionBinding[];
}

export class RestrictedPluginExecutionBoundary {
  readonly #worker: RestrictedPluginWorkerPort;
  readonly #productStorageRoots: string[];

  constructor(options: { worker: RestrictedPluginWorkerPort; productStorageRoots: string[] }) {
    this.#worker = options.worker;
    this.#productStorageRoots = options.productStorageRoots.map((root) => canonicalPath(root, 'productStorageRoot'));
  }

  async activate(input: {
    plugin: PortableAdminInventoryItem;
    reviewedPluginRevision: number;
    grants: RestrictedPluginGrantReview;
  }): Promise<RestrictedPluginWorkerActivation> {
    const plugin = input.plugin;
    if (plugin.kind !== 'plugin' || plugin.integrity?.execution !== 'restricted-worker') {
      throw new AdminDomainError('invalid_request', 'Restricted plugin activation requires a third-party or catalog plugin inventory item');
    }
    const digest = plugin.integrity.digest;
    if (!plugin.integrity.pinned || !digest || !validSha256Digest(digest)) {
      throw new AdminDomainError('validation_failed', 'Restricted plugin activation requires a digest-pinned package');
    }
    if (input.reviewedPluginRevision !== plugin.revision) {
      throw new AdminDomainError('renewed_confirmation_required', 'Plugin update changed the reviewed revision; renew the capability grant review before activation');
    }
    return this.#activate({ id: plugin.id, revision: plugin.revision, digest }, input.grants);
  }

  async activateCandidate(input: {
    desired: DesiredPluginState;
    desiredRevision: number;
    generation: number;
    digest: string;
    grants: RestrictedPluginGrantReview;
    signal: AbortSignal;
  }): Promise<RestrictedPluginWorkerActivation> {
    input.signal.throwIfAborted();
    if (!validSha256Digest(input.digest)) {
      throw new AdminDomainError('validation_failed', 'Restricted plugin activation requires a digest-pinned package');
    }
    const artifact = nonEmpty(input.desired.artifactKey, 'plugin.artifactKey');
    return this.#activate({
      id: input.desired.id,
      revision: input.desiredRevision,
      digest: input.digest,
      version: input.desired.version,
      candidateFingerprint: input.desired.candidateFingerprint,
      hostGeneration: input.generation,
      artifact: { kind: 'filesystem', path: artifact, readOnly: true },
    }, input.grants, input.signal);
  }

  async #activate(
    plugin: RestrictedPluginWorkerActivationRequest['plugin'],
    grants: RestrictedPluginGrantReview,
    signal?: AbortSignal,
  ): Promise<RestrictedPluginWorkerActivation> {
    if (!this.#worker.available) {
      throw new AdminDomainError('operation_failed', 'Third-party plugin activation requires an available out-of-process restricted-worker substrate');
    }
    const capabilities = stringArray(grants.capabilities, 'capabilities');
    const workspaceRoots = grants.workspaceRoots.map((root) => canonicalPath(root, 'workspaceRoot')).sort();
    for (const root of workspaceRoots) {
      if (this.#productStorageRoots.some((productRoot) => within(root, productRoot))) {
        throw new AdminDomainError('forbidden', 'Restricted plugins cannot mount Cortx product or credential storage');
      }
    }
    const networkDestinations = grants.networkDestinations.map((destination) => canonicalDestination(destination)).sort();
    const request = deepFreeze<RestrictedPluginWorkerActivationRequest>({
      protocolVersion: 1,
      plugin: { ...plugin, id: nonEmpty(plugin.id, 'plugin.id') },
      grants: {
        capabilities,
        workspaceRoots,
        networkDestinations,
        environment: {},
        secretHandles: [],
      },
    });
    const result = await this.#worker.activate(request, signal);
    return {
      generation: nonEmpty(result.generation, 'generation'),
      isolation: nonEmpty(this.#worker.isolation, 'isolation'),
      ...(result.bindings?.length ? { bindings: [...result.bindings] } : {}),
    };
  }

  async unload(pluginId: string, generation: string): Promise<void> {
    await this.#worker.unload(nonEmpty(pluginId, 'pluginId'), nonEmpty(generation, 'generation'));
  }
}

export function createRestrictedPluginCandidateLoader(
  options: RestrictedPluginCandidateLoaderOptions,
): ExternalCandidateLoaderWrapper {
  const audited = new Map(Object.entries(options.auditedBuiltIns ?? {}).map(([id, digests]) => [id, new Set(digests)]));
  return (ambientLoader) => async (desired, signal, context) => {
    const digest = pinnedDigest(desired.integrity);
    if (digest && audited.get(desired.id)?.has(digest)) {
      return ambientLoader(desired, signal, context);
    }
    if (!digest) {
      throw new AdminDomainError('validation_failed', 'External plugin activation requires supported SHA-256 integrity metadata');
    }
    return {
      setup: async (runtime) => {
        const grants = await options.reviewGrants(desired, digest, context);
        if (!grants) {
          throw new AdminDomainError('renewed_confirmation_required', 'Plugin capability grants have not been reviewed for the current digest');
        }
        const activation = await runtime.acquire(
          (signal) => options.boundary.activateCandidate({
            desired,
            desiredRevision: context.desiredRevision,
            generation: context.generation,
            digest,
            grants,
            signal,
          }),
          (owned) => options.boundary.unload(desired.id, owned.generation),
          'restricted-plugin-worker-unload',
        );
        for (const binding of activation.bindings ?? []) runtime.bind(binding);
      },
    };
  };
}

function within(path: string, root: string): boolean {
  const value = relative(root, path);
  return value === '' || (!value.startsWith('..') && !isAbsolute(value));
}

function canonicalPath(value: unknown, field: string): string {
  const path = resolve(nonEmpty(value, field));
  const missing: string[] = [];
  let existing = path;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return path;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return resolve(realpathSync.native(existing), ...missing);
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new AdminDomainError('invalid_request', `${field} must contain only non-empty strings`);
  }
  return [...new Set(value.map((item) => String(item).trim()))].sort();
}

function pinnedDigest(value: DesiredPluginState['integrity']): string | undefined {
  const candidates = typeof value === 'string'
    ? value.split(/\s+/)
    : value && typeof value === 'object'
      ? ['integrity', 'sha256', 'digest', 'hash'].flatMap((key) => {
          const candidate = value[key];
          return typeof candidate === 'string' ? candidate.split(/\s+/) : [];
        })
      : [];
  return candidates.map((candidate) => candidate.trim()).find(validSha256Digest);
}

function validSha256Digest(value: string): boolean {
  return /^sha256:[a-f0-9]{64}$/i.test(value)
    || /^[a-f0-9]{64}$/i.test(value)
    || /^sha256-[A-Za-z0-9+/]{43}=$/.test(value);
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new AdminDomainError('invalid_request', `${field} must be a non-empty string`);
  return value.trim();
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
