import {
  ADMIN_SCHEMA_VERSION,
  OPERATION_ENVELOPE_SCHEMA_VERSION,
  type PortableAdminInventoryItem,
  type PortableJsonValue,
  type PortableOperationEnvelope,
  type PortableOperationState,
  type PortableActorEnvelope,
} from '@cortx-ai/sdk';
import {
  ActionProposalService,
  AdminDomainError,
  AdminDomainService,
  EncryptedSecretStore,
  EphemeralKeyCustodian,
  FileActionProposalRepository,
  FileAdminRepository,
  createProductionSecretStore,
  type AdminCatalogProjection,
  type AdminPluginAdapter,
  type AdminSecretStore,
} from '@cortx-ai/runtime';
import {
  decodePluginAdminAction,
  normalizePluginAdminError,
  type PluginAdminAction,
  type PluginAdminCatalogEntry,
  type PluginAdminContext,
  type PluginAdminOperation,
  type PluginAdminService,
  type PluginAdminSnapshot,
} from '@synax-ai/sdk';
import { resolve } from 'node:path';
import type { ServerConfig } from './types.js';

const INTERNAL_PLUGIN_CONTEXT: PluginAdminContext = {
  principalId: '__cortx_admin_domain__',
  grants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'],
  transport: 'direct',
};

type ResolvePluginContext = (action: PluginAdminAction, actor: PortableActorEnvelope) => Promise<PluginAdminContext>;

export function createAdminDomainComposition(input: {
  config: ServerConfig;
  profileId: string;
  canonicalOrigin: string;
  productStorageRoot: string;
  pluginAdminService: PluginAdminService;
  catalogProjection: AdminCatalogProjection;
  resolvePluginContext: ResolvePluginContext;
  secrets?: AdminSecretStore;
}): AdminDomainService {
  if (input.config.adminDomainService) return input.config.adminDomainService;
  const secrets = input.secrets ?? createServerAdminSecretStore(input);
  return new AdminDomainService({
    profile: { profileId: input.profileId, canonicalOrigin: input.canonicalOrigin },
    repository: new FileAdminRepository(input.productStorageRoot, input.profileId),
    secrets,
    proposals: new ActionProposalService(new FileActionProposalRepository(input.productStorageRoot)),
    providerAdapter: input.config.providerAdapter,
    pluginAdapter: new CanonicalPluginAdminAdapter(
      input.pluginAdminService,
      input.profileId,
      input.config.pluginRuntimePolicy?.auditedInProcessPlugins,
      input.resolvePluginContext,
    ),
    catalogProjection: input.catalogProjection,
  });
}

export function createServerAdminSecretStore(input: {
  config: ServerConfig; profileId: string; productStorageRoot: string;
}): AdminSecretStore {
  if (input.config.adminSecrets?.store) return input.config.adminSecrets.store;
  const root = input.config.adminSecrets?.root ?? resolve(input.productStorageRoot, 'admin-secrets');
  return input.config.adminSecrets
    ? createProductionSecretStore({
        root,
        namespace: input.profileId,
        host: input.config.host ?? '127.0.0.1',
        allowEphemeralLoopback: input.config.adminSecrets.allowEphemeralLoopback,
        custodian: input.config.adminSecrets.custodian,
      })
    : new EncryptedSecretStore({
        root,
        namespace: input.profileId,
        custodian: new EphemeralKeyCustodian(),
      });
}

export function isInternalAdminPluginContext(context: PluginAdminContext): boolean {
  return context === INTERNAL_PLUGIN_CONTEXT;
}

export class CanonicalPluginAdminAdapter implements AdminPluginAdapter {
  readonly #service: PluginAdminService;
  readonly #profileId: string;
  readonly #auditedInProcessPlugins: Readonly<Record<string, readonly string[]>>;
  readonly #resolveContext?: ResolvePluginContext;

  constructor(
    service: PluginAdminService,
    profileId: string,
    auditedInProcessPlugins: Readonly<Record<string, readonly string[]>> = {},
    resolveContext?: ResolvePluginContext,
  ) {
    this.#service = service;
    this.#profileId = profileId;
    this.#auditedInProcessPlugins = auditedInProcessPlugins;
    this.#resolveContext = resolveContext;
  }

  async list(): Promise<PortableAdminInventoryItem[]> {
    const [snapshot, catalog] = await Promise.all([
      this.#execute({ type: 'snapshot.get' }, INTERNAL_PLUGIN_CONTEXT),
      this.#execute({ type: 'catalog.list' }, INTERNAL_PLUGIN_CONTEXT),
    ]);
    if (!isSnapshot(snapshot) || !isCatalog(catalog)) {
      throw new AdminDomainError('operation_failed', 'Canonical plugin inventory returned an invalid projection');
    }
    const entries = new Map(catalog.map((entry) => [entry.id, entry]));
    return Object.values(snapshot.plugins).map((plugin) => {
      const catalogEntry = entries.get(plugin.id);
      const digest = pinnedDigest(catalogEntry?.integrity);
      const auditedBuiltIn = Boolean(digest && this.#auditedInProcessPlugins[plugin.id]?.includes(digest));
      return {
        schemaVersion: ADMIN_SCHEMA_VERSION,
        kind: 'plugin',
        id: plugin.id,
        name: catalogEntry?.name || plugin.id,
        profileId: this.#profileId,
        scope: { type: 'global' },
        revision: plugin.desiredRevision ?? snapshot.desiredRevision,
        source: 'catalog',
        enabled: plugin.state !== 'installed' && plugin.state !== 'absent',
        configured: plugin.state !== 'absent',
        effectiveConfiguration: {
          version: plugin.version ?? 'unknown',
          generation: plugin.generation ?? 0,
          ...(catalogEntry?.candidateFingerprint ? { candidateFingerprint: catalogEntry.candidateFingerprint } : {}),
          portable: catalogEntry?.portable ?? false,
          contributions: (plugin.contributions ?? []).map((entry) => ({ type: entry.type, id: entry.id })),
        },
        validation: {
          status: plugin.diagnostic ? 'invalid' : 'valid',
          issues: plugin.diagnostic ? [{ code: plugin.diagnostic.code, message: plugin.diagnostic.message }] : [],
        },
        health: {
          status: plugin.degraded || plugin.diagnostic ? 'degraded' : plugin.state === 'active' ? 'healthy' : 'disabled',
          message: plugin.diagnostic?.message,
          recovery: plugin.diagnostic?.retryable ? { action: 'plugin.retry', label: 'Retry activation' } : undefined,
        },
        integrity: {
          ...(digest ? { digest } : {}),
          pinned: Boolean(digest),
          auditedBuiltIn,
          execution: auditedBuiltIn ? 'in-process' : 'restricted-worker',
        },
      };
    });
  }

  async execute(input: Record<string, PortableJsonValue>, caller: { commandId: string; actor: PortableActorEnvelope }): Promise<{ items: PortableAdminInventoryItem[]; operation?: PortableOperationEnvelope }> {
    const action = pluginAction(input);
    if (!this.#resolveContext) throw new AdminDomainError('forbidden', 'Extension administration requires an authenticated host context');
    const context = await this.#resolveContext(action, caller.actor);
    // Unlike the native asynchronous endpoint, this adapter waits for plugin
    // mutations. Require observation before accepting a mutation, not afterwards.
    if (action.type.startsWith('plugin.') && !context.grants.includes('plugins.observe')) {
      throw new AdminDomainError('forbidden', 'Unified Extension mutations require plugins.observe as well as plugins.manage');
    }
    const payload = await this.#execute(action, context);
    let operation: PluginAdminOperation | undefined;
    if (isAccepted(payload)) {
      const completed = await this.#execute({ type: 'operation.wait', operationId: payload.operationId, timeoutMs: 30_000 }, context);
      if (!isPluginOperation(completed)) throw new AdminDomainError('operation_failed', 'Canonical plugin Operation did not return a terminal result');
      operation = completed;
    } else if (isPluginOperation(payload)) {
      operation = payload;
    }
    const items = await this.list();
    return {
      items,
      ...(operation ? { operation: portablePluginOperation(operation, this.#profileId) } : {}),
    };
  }

  async #execute(action: PluginAdminAction, context: PluginAdminContext) {
    const result = await this.#service.execute(action, context);
    if (!result.ok) throw new AdminDomainError(result.error.code === 'forbidden' ? 'forbidden' : 'operation_failed', result.error.message, { code: result.error.code });
    return result.data;
  }
}

function pluginAction(input: Record<string, PortableJsonValue>): PluginAdminAction {
  const value = input.pluginAction ?? input;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AdminDomainError('invalid_request', 'pluginAction must be an object');
  try { return decodePluginAdminAction(value); }
  catch (error) { throw new AdminDomainError('invalid_request', normalizePluginAdminError(error).message); }
}

function isSnapshot(value: unknown): value is PluginAdminSnapshot {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && 'plugins' in value && 'desiredRevision' in value);
}

function isCatalog(value: unknown): value is PluginAdminCatalogEntry[] {
  return Array.isArray(value) && value.every((entry) => Boolean(
    entry
      && typeof entry === 'object'
      && typeof (entry as PluginAdminCatalogEntry).id === 'string'
      && typeof (entry as PluginAdminCatalogEntry).name === 'string'
      && typeof (entry as PluginAdminCatalogEntry).candidateFingerprint === 'string'
      && typeof (entry as PluginAdminCatalogEntry).portable === 'boolean',
  ));
}

function isAccepted(value: unknown): value is { accepted: true; operationId: string } {
  return Boolean(value && typeof value === 'object' && (value as { accepted?: unknown }).accepted === true && typeof (value as { operationId?: unknown }).operationId === 'string');
}

function isPluginOperation(value: unknown): value is PluginAdminOperation {
  return Boolean(value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string' && typeof (value as { status?: unknown }).status === 'string');
}

function pinnedDigest(value: PluginAdminCatalogEntry['integrity']): string | undefined {
  const candidates = typeof value === 'string'
    ? value.split(/\s+/)
    : value && typeof value === 'object' && !Array.isArray(value)
      ? ['integrity', 'sha256', 'digest', 'hash'].flatMap((key) => {
          const candidate = value[key];
          return typeof candidate === 'string' ? candidate.split(/\s+/) : [];
        })
      : [];
  return candidates.map((candidate) => candidate.trim()).find((candidate) =>
    /^sha256:[a-f0-9]{64}$/i.test(candidate)
      || /^[a-f0-9]{64}$/i.test(candidate)
      || /^sha256-[A-Za-z0-9+/]{43}=$/.test(candidate));
}

function portablePluginOperation(operation: PluginAdminOperation, profileId: string): PortableOperationEnvelope {
  const state = pluginOperationState(operation.status);
  return {
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
    operationId: operation.id,
    kind: 'admin.plugin.lifecycle',
    revision: operation.desiredRevision,
    state,
    owner: { type: 'server-profile', id: profileId },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    progress: { completed: terminal(state) ? 1 : 0, total: 1, unit: 'plugin-generation' },
    resultArtifacts: operation.affectedPluginIds.map((id) => ({ type: 'plugin', id, revision: String(operation.targetGenerations[id] ?? operation.desiredRevision) })),
    ...(operation.diagnostic ? { failure: { code: operation.diagnostic.code, message: operation.diagnostic.message, retryable: operation.diagnostic.retryable } } : {}),
  };
}

function pluginOperationState(status: string): PortableOperationState {
  if (status === 'succeeded') return 'succeeded';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'queued') return 'queued';
  return 'running';
}

function terminal(state: PortableOperationState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}
