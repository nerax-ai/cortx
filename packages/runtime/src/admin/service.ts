import {
  ADMIN_CAPABILITY_KINDS,
  ADMIN_SCHEMA_VERSION,
  ADMIN_SETTINGS_SECTIONS,
  OPERATION_ENVELOPE_SCHEMA_VERSION,
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActionProposal,
  type PortableActorEnvelope,
  type PortableAdminActionCatalog,
  type PortableAdminCapabilityKind,
  type PortableAdminCommand,
  type PortableAdminCommandResult,
  type PortableAdminDiagnostics,
  type PortableAdminEffectiveSetting,
  type PortableAdminHealth,
  type PortableAdminInventory,
  type PortableAdminInventoryItem,
  type PortableAdminScope,
  type PortableAdminSettingsSection,
  type PortableAdminServerProfile,
  type PortableEffectFact,
  type PortableEgressPolicy,
  type PortableJsonValue,
  type PortableOperationEnvelope,
  type PortableOperationKindDescriptor,
} from '@cortx-ai/sdk';
import { isAuthenticatedHuman, actorHasCapabilities, ACTION_CAPABILITIES } from '../actors/index.js';
import { ActionProposalService, MemoryActionProposalRepository } from '../proposals/index.js';
import { AdminDomainError } from './errors.js';
import type { AdminRepository, AdminRepositoryState, AdminSettingRecord } from './repository.js';
import { canonicalDestination, type AdminSecretStore, type SecretOwner } from './secret-store.js';
import { isSensitiveAdminFieldName } from './sensitive-fields.js';

export interface SynaxProviderConfiguration {
  id: string;
  name?: string;
  use: string;
  proxy?: string;
  /** Actual upstream model ID, never a public Synax group alias. */
  upstreamModel?: string;
  options: { apiKey: string; baseURL: string; proxy?: string; streaming?: boolean };
}

export interface ProviderValidationResult extends PortableAdminHealth {
  models: Array<{ id: string; name?: string; contextWindowTokens?: number }>;
}

/** A single unpublished candidate. No durable state or second lifecycle owner. */
export interface PreparedAdminProvider {
  health: ProviderValidationResult;
  commit(): Promise<void>;
  abort(): Promise<void>;
}

export interface AdminProviderAdapter {
  prepare(configuration: SynaxProviderConfiguration): Promise<PreparedAdminProvider>;
  remove(id: string): Promise<void>;
}

export interface AdminPluginAdapter {
  list(): Promise<PortableAdminInventoryItem[]>;
  execute(input: Record<string, PortableJsonValue>, context: { commandId: string; actor: PortableActorEnvelope }): Promise<{
    items: PortableAdminInventoryItem[];
    operation?: PortableOperationEnvelope;
  }>; 
}

export interface AdminCatalogProjection {
  list(scope: PortableAdminScope, actor: PortableActorEnvelope): Promise<PortableAdminInventoryItem[]>;
}

export interface AdminDomainServiceOptions {
  profile: { profileId: string; canonicalOrigin: string };
  repository: AdminRepository;
  secrets: AdminSecretStore;
  providerAdapter?: AdminProviderAdapter;
  proposals?: ActionProposalService;
  pluginAdapter?: AdminPluginAdapter;
  catalogProjection?: AdminCatalogProjection;
  now?: () => number;
  createId?: () => string;
}

export class AdminDomainService {
  readonly #profile: { profileId: string; canonicalOrigin: string };
  readonly #repository: AdminRepository;
  readonly #secrets: AdminSecretStore;
  readonly #providerAdapter: AdminProviderAdapter;
  readonly #proposals: ActionProposalService;
  readonly #pluginAdapter?: AdminPluginAdapter;
  readonly #catalogProjection?: AdminCatalogProjection;
  readonly #now: () => number;
  readonly #createId: () => string;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: AdminDomainServiceOptions) {
    this.#profile = {
      profileId: identifier(options.profile.profileId, 'profileId'),
      canonicalOrigin: canonicalOrigin(options.profile.canonicalOrigin),
    };
    this.#repository = options.repository;
    this.#secrets = options.secrets;
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? (() => crypto.randomUUID());
    this.#providerAdapter = options.providerAdapter ?? {
      async prepare() { throw new AdminDomainError('validation_failed', 'Provider adapter is not configured'); },
      async remove() { throw new AdminDomainError('operation_failed', 'Provider adapter is not configured'); },
    };
    this.#proposals = options.proposals ?? new ActionProposalService(new MemoryActionProposalRepository(), {
      now: options.now,
      createId: options.createId,
    });
    this.#pluginAdapter = options.pluginAdapter;
    this.#catalogProjection = options.catalogProjection;
  }

  actionCatalog(): PortableAdminActionCatalog {
    return {
      schemaVersion: ADMIN_SCHEMA_VERSION,
      actions: [
        action('profile.read', 'profile.read', 'direct', 'none', 'read', 'none'),
        action('profile.delete', 'profile.delete', 'human-only', 'authenticated-human', 'destructive', 'none'),
        action('inventory.read', 'inventory.read', 'direct', 'none', 'read', 'none'),
        action('diagnostics.read', 'diagnostics.read', 'direct', 'none', 'read', 'none'),
        action('operation.read', 'operation.read', 'direct', 'none', 'read', 'none'),
        action('provider.configure', 'provider.configure', 'human-only', 'authenticated-human', 'external', 'provider'),
        action('provider.validate', 'provider.validate', 'proposal', 'authenticated-human', 'external', 'provider'),
        action('provider.secret.rotate', 'provider.secret.rotate', 'human-only', 'authenticated-human', 'external', 'provider'),
        action('provider.secret.revoke', 'provider.secret.revoke', 'human-only', 'authenticated-human', 'destructive', 'none'),
        action('capability.upsert', 'capability.upsert', 'proposal', 'authenticated-human', 'write', 'none'),
        action('capability.enable', 'capability.enable', 'proposal', 'authenticated-human', 'write', 'none'),
        action('capability.disable', 'capability.disable', 'proposal', 'authenticated-human', 'write', 'none'),
        action('capability.delete', 'capability.delete', 'human-only', 'authenticated-human', 'destructive', 'none'),
        action('plugin.lifecycle', 'plugin.lifecycle', 'proposal', 'authenticated-human', 'external', 'plugin-source'),
        action('setting.set', 'setting.set', 'proposal', 'authenticated-human', 'write', 'none'),
        action('setting.reset', 'setting.reset', 'proposal', 'authenticated-human', 'write', 'none'),
      ],
      operationKinds: operationDescriptors(),
    };
  }

  profile(actor: PortableActorEnvelope): PortableAdminServerProfile {
    this.#assertRead(actor);
    return { schemaVersion: ADMIN_SCHEMA_VERSION, ...this.#profile };
  }

  async inventory(input: { scope: PortableAdminScope }, actor: PortableActorEnvelope): Promise<PortableAdminInventory> {
    this.#assertRead(actor);
    const state = await this.#repository.load(this.#profile);
    return this.#inventory(state, normalizeScope(input.scope), actor);
  }

  async diagnostics(actor: PortableActorEnvelope): Promise<PortableAdminDiagnostics> {
    this.#assertRead(actor);
    const state = await this.#repository.load(this.#profile);
    const inventory = await this.#inventory(state, { type: 'global' }, actor);
    const secretDiagnostics = this.#secrets.diagnostics();
    const diagnostics: PortableAdminDiagnostics['diagnostics'] = [];
    if (secretDiagnostics.ephemeral) {
      diagnostics.push({
        id: 'secret-custodian-ephemeral',
        severity: 'warning',
        message: 'Credentials use an ephemeral loopback development key and will not survive a process restart.',
        recovery: { action: 'configure-os-key-custodian', label: 'Configure OS credential protection' },
      });
    }
    for (const item of inventory.items) {
      if (item.health.status === 'unhealthy' || item.validation.status === 'invalid') {
        diagnostics.push({
          id: `capability:${item.kind}:${item.id}`,
          severity: 'error',
          message: item.health.message ?? `${item.name} requires attention`,
          boundedDetails: { kind: item.kind, id: item.id, revision: item.revision },
          recovery: item.health.recovery,
        });
      }
    }
    return {
      schemaVersion: ADMIN_SCHEMA_VERSION,
      profileId: this.#profile.profileId,
      generatedAt: this.#now(),
      compatibility: {
        protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
        supported: true,
        message: 'Admin protocol and persisted schema are compatible',
      },
      diagnostics,
    };
  }

  async operation(operationId: string, actor: PortableActorEnvelope): Promise<PortableOperationEnvelope> {
    this.#assertRead(actor);
    const operation = (await this.#repository.load(this.#profile)).operations.find((candidate) => candidate.operationId === operationId);
    if (!operation) throw new AdminDomainError('not_found', 'Admin Operation does not exist');
    return structuredClone(operation);
  }

  async execute(command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<PortableAdminCommandResult> {
    validateCommand(command);
    return this.#locked(async () => {
      const state = await this.#repository.load(this.#profile);
      const receipt = state.receipts[command.commandId];
      if (receipt) return structuredClone(receipt);
      if (state.operations.some((operation) => operation.operationId === `admin:${command.commandId}`)) {
        throw new AdminDomainError('operation_failed', 'This Provider command is incomplete; refresh inventory and retry with a new command ID');
      }
      if (state.revision !== command.expectedRevision) {
        throw new AdminDomainError('revision_conflict', 'Admin state changed; refresh inventory before retrying', {
          expectedRevision: command.expectedRevision,
          actualRevision: state.revision,
        });
      }
      const result = await this.#apply(state, command, actor);
      if (result.kind === 'applied' && result.providerChange) {
        return this.#publishProviderChange(state, result, command, actor);
      }
      if (result.kind === 'proposal') {
        const next = { ...state, revision: state.revision + 1 };
        const completedProposal = { ...result, inventory: await this.#inventory(next, { type: 'global' }, actor) };
        next.receipts = { ...state.receipts, [command.commandId]: completedProposal };
        const stored = await this.#repository.compareAndSwap(state.revision, next);
        if (!stored.applied) throw revisionConflict(stored.state.revision);
        return completedProposal;
      }
      const next: AdminRepositoryState = { ...result.state, revision: state.revision + 1 };
      const completed: PortableAdminCommandResult = {
        kind: 'completed',
        operation: result.operation,
        resources: result.resources,
        inventory: await this.#inventory(next, result.scope ?? { type: 'global' }, actor),
      };
      next.receipts = { ...next.receipts, [command.commandId]: completed };
      const stored = await this.#repository.compareAndSwap(state.revision, next);
      if (!stored.applied) throw revisionConflict(stored.state.revision);
      return completed;
    });
  }

  async readSecretForUse(kind: PortableAdminCapabilityKind, id: string, owner: SecretOwner): Promise<string> {
    if (owner.profileId !== this.#profile.profileId || canonicalOrigin(owner.canonicalOrigin) !== this.#profile.canonicalOrigin) {
      throw new AdminDomainError('profile_mismatch', 'Secret use requested from another Server profile');
    }
    const state = await this.#repository.load(this.#profile);
    const capability = state.items.find((entry) => entry.kind === kind && entry.id === id);
    if (!capability?.enabled || !capability.configured || !capability.secret?.configured || capability.secret.version === undefined) {
      throw new AdminDomainError('secret_not_found', 'Capability has no enabled, committed credential');
    }
    return this.#secrets.get(secretId(kind, id), owner, capability.secret.version);
  }

  async deleteProfile(actor: PortableActorEnvelope): Promise<void> {
    this.#assertHumanAdmin(actor, ACTION_CAPABILITIES.secretSubmit);
    await this.#locked(async () => {
      const state = await this.#repository.load(this.#profile);
      const providers = state.items.filter((entry) => entry.kind === 'provider');
      const next = { ...state, revision: state.revision + 1, receipts: {}, items: state.items.map((entry) => ({ ...entry, enabled: false })) };
      const stored = await this.#repository.compareAndSwap(state.revision, next);
      if (!stored.applied) throw revisionConflict(stored.state.revision);
      const removals = await Promise.allSettled(providers.map((provider) => this.#providerAdapter.remove(provider.id)));
      if (removals.some((result) => result.status === 'rejected')) {
        throw new AdminDomainError('operation_failed', 'Profile was disabled but Provider cleanup is incomplete; retry deletion');
      }
      await this.#secrets.deleteNamespace(this.#profile);
      await this.#repository.delete(this.#profile.profileId);
    });
  }

  async #inventory(
    state: AdminRepositoryState,
    scope: PortableAdminScope,
    actor: PortableActorEnvelope,
  ): Promise<PortableAdminInventory> {
    const [plugins, catalog] = await Promise.all([
      this.#pluginAdapter?.list() ?? Promise.resolve([]),
      this.#catalogProjection?.list(scope, actor) ?? Promise.resolve([]),
    ]);
    assertProjectedItems(plugins, this.#profile.profileId);
    assertProjectedItems(catalog, this.#profile.profileId);
    // Model availability is derived from the host's live routes, not old probe results.
    const ownItems = this.#catalogProjection ? state.items.filter((entry) => entry.kind !== 'model' || entry.source !== 'provider') : state.items;
    const withPlugins = mergeExternalItems(ownItems, plugins);
    const withCatalog = mergeExternalItems(withPlugins, catalog);
    return inventoryOf({ ...state, items: withCatalog }, scope, this.#profile);
  }

  async #apply(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied | Proposed> {
    switch (command.action) {
      case 'provider.configure': return this.#configureProvider(state, command, actor);
      case 'provider.validate': return this.#validateExistingProvider(state, command, actor);
      case 'provider.secret.rotate': return this.#rotateProviderSecret(state, command, actor);
      case 'provider.secret.revoke': return this.#revokeProviderSecret(state, command, actor);
      case 'capability.upsert': return this.#upsertCapability(state, command, actor);
      case 'capability.enable': return this.#toggleCapability(state, command, actor, true);
      case 'capability.disable': return this.#toggleCapability(state, command, actor, false);
      case 'capability.delete': return this.#deleteCapability(state, command, actor);
      case 'setting.set': return this.#setSetting(state, command, actor);
      case 'setting.reset': return this.#resetSetting(state, command, actor);
      case 'plugin.lifecycle': return this.#pluginLifecycle(state, command, actor);
    }
  }

  async #configureProvider(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied | Proposed> {
    const input = command.input;
    const id = identifier(string(input.id, 'id'), 'id');
    const use = canonicalContribution(string(input.use, 'use'));
    const baseURL = canonicalDestination(string(input.baseURL, 'baseURL'));
    const proxy = optionalString(input.proxy, 'proxy');
    const streaming = optionalBoolean(input.streaming, 'streaming');
    const name = optionalString(input.name, 'name') ?? id;
    const credential = optionalString(input.credential, 'credential');
    const existing = state.items.find((item) => item.kind === 'provider' && item.id === id);
    const upstreamModel = optionalString(input.upstreamModel ?? existing?.effectiveConfiguration.upstreamModel, 'upstreamModel');
    const previousDestination = existing?.secret?.destination;
    const destinationChanged = previousDestination !== undefined && previousDestination !== baseURL;

    if (credential !== undefined) this.#assertHumanAdmin(actor, ACTION_CAPABILITIES.secretSubmit);
    if (!credential && !existing?.secret?.configured) {
      throw new AdminDomainError('invalid_request', 'First-run Provider configuration requires authenticated human credential entry');
    }
    if (destinationChanged && !credential) {
      if (!isAuthenticatedHuman(actor)) {
        return this.#proposal(state, command, actor, 'uc.provider.destination.change', [{ kind: 'external.write' }], {
          destinations: [{ kind: 'provider', value: baseURL }], dataClasses: ['credential', 'provider.request'],
        });
      }
      if (input.confirmedSecretReuse !== true) {
        throw new AdminDomainError('renewed_confirmation_required', 'Changing a Provider destination while reusing its credential requires renewed authenticated-human confirmation');
      }
    }
    if (!isAuthenticatedHuman(actor) && !credential) {
      return this.#proposal(state, command, actor, 'uc.provider.configure', [{ kind: 'external.write' }], {
        destinations: [{ kind: 'provider', value: baseURL }], dataClasses: ['provider.request'],
      });
    }
    this.#assertHumanAdmin(actor, ACTION_CAPABILITIES.serverAdmin);

    const owner = this.#owner(baseURL);
    const secret = credential ?? await this.#providerCredential(existing!);
    const prepared = await this.#prepareProvider({
      id, name, use, ...(proxy ? { proxy } : {}), ...(upstreamModel ? { upstreamModel } : {}),
      options: { apiKey: secret, baseURL, ...(proxy ? { proxy } : {}), ...(streaming === undefined ? {} : { streaming }) },
    });
    const health = prepared.health;
    const metadata = await this.#stageCredential(id, owner, secret, prepared);
    const enabled = existing?.enabled ?? true;
    const itemRevision = (existing?.revision ?? 0) + 1;
    const provider = item({
      kind: 'provider', id, name, profileId: this.#profile.profileId, revision: itemRevision, source: 'user',
      enabled, configured: true,
      effectiveConfiguration: { use, baseURL, ...(upstreamModel ? { upstreamModel } : {}), ...(proxy ? { proxy } : {}), ...(streaming === undefined ? {} : { streaming }) },
      health: enabled ? health : { ...health, status: 'disabled' },
      validation: { status: 'valid', checkedAt: health.checkedAt ?? this.#now(), issues: [] },
      secret: { configured: true, redacted: true, version: metadata.version, updatedAt: metadata.updatedAt, destination: baseURL },
    });
    const models = health.models.map((model) => item({
      kind: 'model', id: `${id}/${model.id}`, name: model.name ?? model.id, profileId: this.#profile.profileId,
      revision: itemRevision, source: 'provider', enabled, configured: true,
      effectiveConfiguration: { providerId: id, modelId: model.id, ...(model.contextWindowTokens ? { contextWindowTokens: model.contextWindowTokens } : {}) },
      health: { status: health.status, checkedAt: health.checkedAt, message: health.message },
      validation: { status: 'valid', checkedAt: health.checkedAt ?? this.#now(), issues: [] },
    }));
    const items = [
      ...state.items.filter((candidate) => !(candidate.kind === 'provider' && candidate.id === id) && !(candidate.kind === 'model' && candidate.effectiveConfiguration.providerId === id)),
      provider, ...models,
    ];
    return { ...this.#complete({ ...state, items }, 'provider.configure', [provider, ...models]),
      providerChange: this.#candidateChange(id, prepared, enabled, { owner, version: metadata.version }) };
  }

  async #validateExistingProvider(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied | Proposed> {
    this.#assertRead(actor);
    const id = identifier(string(command.input.id, 'id'), 'id');
    const provider = requireItem(state, 'provider', id);
    const baseURL = string(provider.effectiveConfiguration.baseURL, 'baseURL');
    if (!isAuthenticatedHuman(actor)) {
      return this.#proposal(state, command, actor, 'uc.provider.validate', [{ kind: 'external.write' }], {
        destinations: [{ kind: 'provider', value: baseURL }], dataClasses: ['provider.request'],
      });
    }
    this.#assertHumanAdmin(actor, ACTION_CAPABILITIES.serverAdmin);
    const proxy = optionalString(provider.effectiveConfiguration.proxy, 'proxy');
    const streaming = optionalBoolean(provider.effectiveConfiguration.streaming, 'streaming');
    const credential = await this.#providerCredential(provider);
    const prepared = await this.#prepareProvider({
      id, name: provider.name, use: string(provider.effectiveConfiguration.use, 'use'), ...(proxy ? { proxy } : {}),
      ...(provider.effectiveConfiguration.upstreamModel ? { upstreamModel: string(provider.effectiveConfiguration.upstreamModel, 'upstreamModel') } : {}),
      options: { apiKey: credential, baseURL, ...(proxy ? { proxy } : {}), ...(streaming === undefined ? {} : { streaming }) },
    });
    const health = prepared.health;
    await prepared.abort();
    const updated = item({
      ...provider, revision: provider.revision + 1, health: provider.enabled ? health : { ...health, status: 'disabled' },
      validation: {
        status: health.status === 'unhealthy' ? 'invalid' : 'valid', checkedAt: health.checkedAt ?? this.#now(),
        issues: health.status === 'unhealthy' ? [{ code: 'provider_unhealthy', message: health.message ?? 'Provider validation failed' }] : [],
      },
    });
    return this.#complete(replaceItem(state, updated), 'provider.validate', [updated]);
  }

  async #rotateProviderSecret(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied> {
    this.#assertHumanAdmin(actor, ACTION_CAPABILITIES.secretSubmit);
    const id = identifier(string(command.input.id, 'id'), 'id');
    const credential = string(command.input.credential, 'credential');
    const provider = requireItem(state, 'provider', id);
    const baseURL = string(provider.effectiveConfiguration.baseURL, 'baseURL');
    const proxy = optionalString(provider.effectiveConfiguration.proxy, 'proxy');
    const streaming = optionalBoolean(provider.effectiveConfiguration.streaming, 'streaming');
    const prepared = await this.#prepareProvider({
      id, name: provider.name, use: string(provider.effectiveConfiguration.use, 'use'), ...(proxy ? { proxy } : {}),
      ...(provider.effectiveConfiguration.upstreamModel ? { upstreamModel: string(provider.effectiveConfiguration.upstreamModel, 'upstreamModel') } : {}),
      options: { apiKey: credential, baseURL, ...(proxy ? { proxy } : {}), ...(streaming === undefined ? {} : { streaming }) },
    });
    const health = prepared.health;
    const owner = this.#owner(baseURL);
    const metadata = await this.#stageCredential(id, owner, credential, prepared);
    const updated = item({
      ...provider, revision: provider.revision + 1, configured: true, health: provider.enabled ? health : { ...health, status: 'disabled' },
      validation: { status: 'valid', checkedAt: health.checkedAt ?? this.#now(), issues: [] },
      secret: { configured: true, redacted: true, version: metadata.version, updatedAt: metadata.updatedAt, destination: baseURL },
    });
    return { ...this.#complete(replaceItem(state, updated), 'provider.secret.rotate', [updated]),
      providerChange: this.#candidateChange(id, prepared, provider.enabled, { owner, version: metadata.version }) };
  }

  async #revokeProviderSecret(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied> {
    this.#assertHumanAdmin(actor, ACTION_CAPABILITIES.secretSubmit);
    const id = identifier(string(command.input.id, 'id'), 'id');
    const provider = requireItem(state, 'provider', id);
    const updated = item({
      ...provider, revision: provider.revision + 1, configured: false,
      health: { status: 'unhealthy', checkedAt: this.#now(), message: 'Provider credential has been revoked', recovery: { action: 'provider.secret.rotate', label: 'Enter a new credential' } },
      validation: { status: 'attention-required', checkedAt: this.#now(), issues: [{ code: 'credential_revoked', message: 'Credential entry is required' }] },
      secret: { configured: false, redacted: true, destination: provider.secret?.destination },
    });
    return { ...this.#complete(withProviderModels(replaceItem(state, updated), id, false), 'provider.secret.revoke', [updated]),
      providerChange: this.#withdrawChange(id, true) };
  }

  async #upsertCapability(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied | Proposed> {
    const kind = capabilityKind(command.input.kind);
    if (kind === 'provider' || kind === 'model') throw new AdminDomainError('invalid_request', `${kind} uses its dedicated administration action`);
    const id = identifier(string(command.input.id, 'id'), 'id');
    const configuration = record(command.input.configuration, 'configuration');
    assertNoSecretFields(configuration);
    validateCapabilityConfiguration(kind, configuration);
    const existing = state.items.find((candidate) => candidate.kind === kind && candidate.id === id);
    const requestedAuthority = authority(configuration);
    const existingAuthority = existing?.authority?.effective ?? [];
    const expansion = requestedAuthority.some((entry) => !existingAuthority.includes(entry));
    if (kind === 'mcp' || kind === 'connector') {
      const egress = capabilityEgress(configuration);
      const changed = existing !== undefined && egressFingerprint(existing.effectiveConfiguration) !== egressFingerprint(configuration);
      if (!isAuthenticatedHuman(actor)) {
        return this.#proposal(state, command, actor, `uc.${kind}.${changed ? 'egress.change' : 'configure'}`, [{ kind: 'external.write' }], egress);
      }
      if (changed && command.input.confirmedEgressChange !== true) {
        throw new AdminDomainError('renewed_confirmation_required', `Changing ${kind.toUpperCase()} destination or egress scope requires renewed authenticated-human confirmation`);
      }
    }
    if (!isAuthenticatedHuman(actor) && expansion && (kind === 'agent' || kind === 'agent-preset' || kind === 'permission')) {
      return this.#proposal(state, command, actor, `uc.${kind}.authority.expand`, [{ kind: 'admin.mutate' }], {
        destinations: [], dataClasses: ['capability.authority'],
      });
    }
    this.#assertManage(actor);
    const source = capabilitySource(command.input.source);
    const enabled = command.input.enabled !== false;
    const next = item({
      kind, id, name: optionalString(command.input.name, 'name') ?? id, profileId: this.#profile.profileId,
      revision: (existing?.revision ?? 0) + 1, source, enabled, configured: command.input.configured !== false,
      effectiveConfiguration: configuration,
      validation: { status: 'valid', checkedAt: this.#now(), issues: [] },
      health: { status: enabled ? (kind === 'mcp' ? 'unknown' : 'healthy') : 'disabled', checkedAt: this.#now() },
      ...(requestedAuthority.length ? { authority: { requested: requestedAuthority, effective: requestedAuthority, expansionRequiresApproval: true } } : {}),
      ...(kind === 'plugin' ? { integrity: pluginIntegrity(configuration, source) } : {}),
    });
    return this.#complete(replaceItem(state, next), 'capability.upsert', [next]);
  }

  async #toggleCapability(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope, enabled: boolean): Promise<Applied | Proposed> {
    this.#assertManage(actor);
    const kind = capabilityKind(command.input.kind);
    const id = identifier(string(command.input.id, 'id'), 'id');
    const current = requireItem(state, kind, id);
    let prepared: PreparedAdminProvider | undefined;
    if (kind === 'provider' && enabled) {
      if (!isAuthenticatedHuman(actor)) {
        return this.#proposal(state, command, actor, 'uc.provider.enable', [{ kind: 'external.write' }], {
          destinations: [{ kind: 'provider', value: string(current.effectiveConfiguration.baseURL, 'baseURL') }], dataClasses: ['provider.request'],
        });
      }
      this.#assertHumanAdmin(actor, ACTION_CAPABILITIES.serverAdmin);
      const credential = await this.#providerCredential(current);
      prepared = await this.#prepareProvider(providerConfiguration(current, credential));
    }
    const updated = item({
      ...current, revision: current.revision + 1, enabled,
      health: { ...(prepared?.health ?? current.health), status: enabled ? (kind === 'mcp' ? 'unknown' : current.configured ? 'healthy' : 'unhealthy') : 'disabled', checkedAt: this.#now() },
    });
    const next = replaceItem(state, updated);
    return { ...this.#complete(kind === 'provider' ? withProviderModels(next, id, enabled) : next, enabled ? 'capability.enable' : 'capability.disable', [updated]),
      ...(kind === 'provider' ? { providerChange: prepared ? this.#candidateChange(id, prepared, true) : this.#withdrawChange(id, false) } : {}) };
  }

  async #deleteCapability(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied> {
    this.#assertHumanAdmin(actor, ACTION_CAPABILITIES.serverAdmin);
    const kind = capabilityKind(command.input.kind);
    const id = identifier(string(command.input.id, 'id'), 'id');
    const retryingProviderCleanup = kind === 'provider' && state.operations.some((operation) =>
      operation.kind === 'admin.capability.delete'
      && (operation.state === 'running' || operation.state === 'attention_required')
      && operation.resultArtifacts.some((resource) => resource.type === 'provider' && resource.id === id));
    if (!retryingProviderCleanup) requireItem(state, kind, id);
    if (kind === 'mcp' || kind === 'connector') await this.#secrets.delete(secretId(kind, id), this.#profile);
    const items = state.items.filter((candidate) =>
      !(candidate.kind === kind && candidate.id === id) &&
      !(kind === 'provider' && candidate.kind === 'model' && candidate.effectiveConfiguration.providerId === id));
    return { ...this.#complete({ ...state, items }, 'capability.delete', [], [{ type: kind, id }]),
      ...(kind === 'provider' ? { providerChange: this.#withdrawChange(id, true) } : {}) };
  }

  async #setSetting(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied> {
    this.#assertManage(actor);
    const section = settingsSection(command.input.section);
    const key = identifier(string(command.input.key, 'key'), 'key');
    if (isSensitiveAdminFieldName(key)) throw new AdminDomainError('invalid_request', 'Secrets cannot be stored in settings');
    const scope = normalizeScope(command.input.scope as PortableAdminScope);
    const value = command.input.value;
    if (value === undefined) throw new AdminDomainError('invalid_request', 'setting value is required');
    assertNoSecretFields(value);
    const existing = state.settings.find((setting) => setting.section === section && setting.key === key && scopeKey(setting.scope) === scopeKey(scope));
    const setting: AdminSettingRecord = { section, key, scope, value: structuredClone(value), revision: (existing?.revision ?? 0) + 1 };
    const settings = [...state.settings.filter((candidate) => !(candidate.section === section && candidate.key === key && scopeKey(candidate.scope) === scopeKey(scope))), setting];
    return this.#complete({ ...state, settings }, 'setting.set', [], [], scope);
  }

  async #resetSetting(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied> {
    this.#assertManage(actor);
    const section = settingsSection(command.input.section);
    const key = identifier(string(command.input.key, 'key'), 'key');
    const scope = normalizeScope(command.input.scope as PortableAdminScope);
    const settings = state.settings.filter((candidate) => !(candidate.section === section && candidate.key === key && scopeKey(candidate.scope) === scopeKey(scope)));
    return this.#complete({ ...state, settings }, 'setting.reset', [], [], scope);
  }

  async #pluginLifecycle(state: AdminRepositoryState, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<Applied> {
    this.#assertManage(actor);
    if (!this.#pluginAdapter) throw new AdminDomainError('operation_failed', 'Canonical plugin administration adapter is unavailable');
    assertNoSecretFields(command.input);
    const result = await this.#pluginAdapter.execute(command.input, { commandId: command.commandId, actor });
    // Registry inventory is a live projection, never an Admin-owned cache.
    // Existing rows can also be Admin-owned declarations with source=catalog.
    // Without provenance, removing those as "legacy cache" would delete data.
    return this.#complete(state, 'plugin.lifecycle', result.items, [], undefined, result.operation);
  }

  async #proposal(
    state: AdminRepositoryState,
    command: PortableAdminCommand,
    actor: PortableActorEnvelope,
    useCaseId: string,
    effects: PortableEffectFact[],
    egress: PortableEgressPolicy,
  ): Promise<Proposed> {
    assertNoSecretFields(command.input);
    const proposal = await this.#proposals.propose({
      proposalId: `admin:${command.commandId}`,
      useCaseId,
      actor,
      binding: {
        parameters: structuredClone(command.input), effects,
        revisions: [{ type: 'server-profile', id: this.#profile.profileId, revision: String(state.revision) }],
        destinations: egress.destinations, egress,
      },
      expiresAt: this.#now() + 15 * 60_000,
    });
    return { kind: 'proposal', inventory: inventoryOf(state, { type: 'global' }, this.#profile), proposal };
  }

  #complete(
    state: AdminRepositoryState,
    kind: string,
    changed: PortableAdminInventoryItem[],
    resources: Array<{ type: string; id: string; revision?: string }> = changed.map((entry) => ({ type: entry.kind, id: entry.id, revision: String(entry.revision) })),
    scope?: PortableAdminScope,
    suppliedOperation?: PortableOperationEnvelope,
  ): Applied {
    const now = this.#now();
    const operation = suppliedOperation ?? operationOf({ operationId: this.#createId(), kind: `admin.${kind}`, profileId: this.#profile.profileId, now, artifacts: resources });
    return {
      kind: 'applied',
      state: { ...state, operations: [...state.operations.filter((entry) => entry.operationId !== operation.operationId), operation].slice(-200) },
      operation, resources, scope,
    };
  }

  async #prepareProvider(configuration: SynaxProviderConfiguration): Promise<PreparedAdminProvider> {
    const prepared = await this.#providerAdapter.prepare(configuration);
    if (prepared.health.status !== 'healthy') {
      await prepared.abort();
      throw new AdminDomainError('validation_failed', 'Provider probe did not confirm a healthy callable model');
    }
    return prepared;
  }

  async #providerCredential(provider: PortableAdminInventoryItem): Promise<string> {
    if (!provider.secret?.configured || provider.secret.version === undefined || !provider.secret.destination) {
      throw new AdminDomainError('secret_not_found', 'Provider has no committed credential version');
    }
    return this.#secrets.get(secretId('provider', provider.id), this.#owner(provider.secret.destination), provider.secret.version);
  }

  async #stageCredential(id: string, owner: SecretOwner, plaintext: string, prepared: PreparedAdminProvider) {
    try {
      return await this.#secrets.put({ secretId: secretId('provider', id), capabilityKind: 'provider', capabilityId: id, owner, plaintext, now: this.#now() });
    } catch {
      await prepared.abort();
      throw new AdminDomainError('operation_failed', 'Credential could not be saved; Provider was not changed');
    }
  }

  #candidateChange(id: string, prepared: PreparedAdminProvider, enabled: boolean, staged?: { owner: SecretOwner; version: number }): ProviderChange {
    return {
      id,
      commit: async () => {
        if (enabled) await prepared.commit();
        else await prepared.abort();
        if (staged) await this.#secrets.retainVersion(secretId('provider', id), staged.owner, staged.version);
      },
      abort: async () => {
        const cleanup = await Promise.allSettled([
          prepared.abort(),
          ...(staged ? [this.#secrets.delete(secretId('provider', id), this.#profile, staged.version)] : []),
        ]);
        if (cleanup.some((entry) => entry.status === 'rejected')) {
          throw new AdminDomainError('operation_failed', 'Provider preparation cleanup failed; retry after refreshing inventory');
        }
      },
    };
  }

  #withdrawChange(id: string, revoke: boolean): ProviderChange {
    return {
      id,
      commit: async () => {
        await this.#providerAdapter.remove(id);
        if (revoke) await this.#secrets.delete(secretId('provider', id), this.#profile);
      },
      async abort() {},
    };
  }

  async #publishProviderChange(state: AdminRepositoryState, result: Applied, command: PortableAdminCommand, actor: PortableActorEnvelope): Promise<PortableAdminCommandResult> {
    const change = result.providerChange!;
    const operation = { ...result.operation, operationId: `admin:${command.commandId}` };
    const pending = { ...operation, state: 'running' as const, progress: { completed: 0, total: 1, unit: 'provider-change' } };
    const operations = result.state.operations.filter((entry) => entry.operationId !== result.operation.operationId);
    // The first CAS commits desired state, not a success receipt. A crash leaves an
    // observable incomplete operation; restart restores only this exact desired version.
    const staged: AdminRepositoryState = { ...result.state, revision: state.revision + 1, operations: [...operations, pending],
      items: result.state.items.map((entry) => entry.kind === 'provider' && entry.id === change.id ? {
        ...entry, health: { status: entry.enabled ? 'unknown' : 'disabled', message: 'Provider change is in progress' },
      } : entry) };
    try {
      const stored = await this.#repository.compareAndSwap(state.revision, staged);
      if (!stored.applied) throw revisionConflict(stored.state.revision);
    } catch (error) {
      await change.abort();
      throw error;
    }
    try {
      await change.commit();
      const resolvedOperations = operations.map((previous) =>
        previous.kind === operation.kind
        && (previous.state === 'running' || previous.state === 'attention_required')
        && previous.resultArtifacts.some((resource) => resource.type === 'provider' && resource.id === change.id)
          ? { ...previous, state: 'failed' as const, revision: previous.revision + 1, updatedAt: this.#now(),
              failure: { code: 'recovered_by_retry', message: `Recovery completed by ${operation.operationId}`, retryable: false } }
          : previous);
      const next = { ...staged, items: result.state.items, revision: staged.revision + 1, operations: [...resolvedOperations, { ...operation, revision: 2, updatedAt: this.#now() }] };
      const completed: PortableAdminCommandResult = {
        kind: 'completed', operation: next.operations.at(-1)!, resources: result.resources,
        inventory: await this.#inventory(next, result.scope ?? { type: 'global' }, actor),
      };
      next.receipts = { ...next.receipts, [command.commandId]: completed };
      const stored = await this.#repository.compareAndSwap(staged.revision, next);
      if (!stored.applied) throw revisionConflict(stored.state.revision);
      return completed;
    } catch {
      // Durable desired state is not rolled back after publication. Withdraw on
      // failure, expose the incomplete operation, and allow an explicit fresh retry.
      const [removed] = await Promise.allSettled([this.#providerAdapter.remove(change.id)]);
      const attention = { ...pending, state: 'attention_required' as const, revision: 2, updatedAt: this.#now(),
        failure: { code: 'provider_change_incomplete', message: 'Provider change requires a fresh retry', retryable: true } };
      const failed = { ...staged, revision: staged.revision + 1, operations: [...operations, attention],
        items: withProviderModels(staged, change.id, false).items.map((entry) => entry.kind === 'provider' && entry.id === change.id ? {
          ...entry, health: { status: entry.enabled ? 'unhealthy' as const : 'disabled' as const,
            message: 'Provider change did not complete; retry after refreshing inventory' },
        } : entry) };
      const [recorded] = await Promise.allSettled([this.#repository.compareAndSwap(staged.revision, failed)]);
      throw new AdminDomainError('operation_failed', 'Provider change is incomplete; refresh inventory and retry', {
        withdrawalComplete: removed.status === 'fulfilled',
        failureRecorded: recorded.status === 'fulfilled' && recorded.value.applied,
      });
    }
  }

  #owner(destination: string): SecretOwner { return { ...this.#profile, destination }; }
  #assertRead(actor: PortableActorEnvelope): void {
    if (!actor.authenticated) throw new AdminDomainError('forbidden', 'Authenticated actor is required');
  }
  #assertManage(actor: PortableActorEnvelope): void {
    this.#assertRead(actor);
    if (isAuthenticatedHuman(actor) && actorHasCapabilities(actor, [ACTION_CAPABILITIES.serverAdmin])) return;
    if (actorHasCapabilities(actor, [ACTION_CAPABILITIES.permissionManage])) return;
    throw new AdminDomainError('forbidden', 'Capability administration requires explicit permission.manage or server.admin authority');
  }
  #assertHumanAdmin(actor: PortableActorEnvelope, capability: string): void {
    if (!isAuthenticatedHuman(actor) || !actorHasCapabilities(actor, [capability])) {
      throw new AdminDomainError('forbidden', 'This administration action requires an authenticated human with explicit authority');
    }
  }
  async #locked<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release = () => {};
    this.#tail = new Promise<void>((resolveTail) => { release = resolveTail; });
    await previous;
    try { return await action(); } finally { release(); }
  }
}

interface Applied {
  kind: 'applied';
  state: AdminRepositoryState;
  operation: PortableOperationEnvelope;
  resources: Array<{ type: string; id: string; revision?: string }>;
  scope?: PortableAdminScope;
  providerChange?: ProviderChange;
}

interface ProviderChange { id: string; commit(): Promise<void>; abort(): Promise<void> }

function providerConfiguration(provider: PortableAdminInventoryItem, credential: string): SynaxProviderConfiguration {
  const config = provider.effectiveConfiguration;
  const proxy = optionalString(config.proxy, 'proxy');
  const upstreamModel = optionalString(config.upstreamModel, 'upstreamModel');
  const streaming = optionalBoolean(config.streaming, 'streaming');
  return {
    id: provider.id, name: provider.name, use: string(config.use, 'use'),
    ...(proxy ? { proxy } : {}), ...(upstreamModel ? { upstreamModel } : {}),
    options: { apiKey: credential, baseURL: string(config.baseURL, 'baseURL'), ...(proxy ? { proxy } : {}), ...(streaming === undefined ? {} : { streaming }) },
  };
}

function withProviderModels(state: AdminRepositoryState, providerId: string, enabled: boolean): AdminRepositoryState {
  return { ...state, items: state.items.map((entry) => entry.kind === 'model' && entry.effectiveConfiguration.providerId === providerId
    ? { ...entry, enabled, health: { ...entry.health, status: enabled ? 'healthy' : 'disabled' } } : entry) };
}

interface Proposed { kind: 'proposal'; inventory: PortableAdminInventory; proposal: PortableActionProposal }

function inventoryOf(state: AdminRepositoryState, scope: PortableAdminScope, profile: { profileId: string; canonicalOrigin: string }): PortableAdminInventory {
  return {
    schemaVersion: ADMIN_SCHEMA_VERSION, profileId: profile.profileId, canonicalOrigin: profile.canonicalOrigin,
    revision: state.revision, effectiveScope: structuredClone(scope),
    items: effectiveItems(state.items, scope),
    settings: effectiveSettings(state.settings, scope), operations: state.operations.map((operation) => structuredClone(operation)),
  };
}

function effectiveItems(items: PortableAdminInventoryItem[], scope: PortableAdminScope): PortableAdminInventoryItem[] {
  const groups = new Map<string, PortableAdminInventoryItem[]>();
  for (const entry of items) {
    if (!applicable(entry.scope, scope)) continue;
    const key = `${entry.kind}\0${entry.id}`;
    const values = groups.get(key) ?? [];
    values.push(entry);
    groups.set(key, values);
  }
  return [...groups.values()].map((values) => {
    values.sort((left, right) => scopeRank(left.scope) - scopeRank(right.scope));
    const selected = values.at(-1)!;
    const inherited = scopeKey(selected.scope) !== scopeKey(scope);
    const { inheritedFrom: _ignored, ...copy } = structuredClone(selected);
    return {
      ...copy,
      scope: structuredClone(scope),
      ...(inherited ? { inheritedFrom: structuredClone(selected.scope) } : {}),
    };
  }).sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

function effectiveSettings(settings: AdminSettingRecord[], scope: PortableAdminScope): PortableAdminEffectiveSetting[] {
  const applicableScopes = scopeChain(scope);
  const groups = new Map<string, AdminSettingRecord[]>();
  for (const setting of settings) {
    if (!applicableScopes.some((candidate) => scopeKey(candidate) === scopeKey(setting.scope))) continue;
    const key = `${setting.section}\0${setting.key}`;
    const values = groups.get(key) ?? [];
    values.push(setting);
    groups.set(key, values);
  }
  return [...groups.values()].map((values) => {
    values.sort((left, right) => scopeRank(left.scope) - scopeRank(right.scope));
    const selected = values.at(-1)!;
    const inherited = scopeKey(selected.scope) !== scopeKey(scope);
    return {
      section: selected.section, key: selected.key, scope: structuredClone(scope), value: structuredClone(selected.value), inherited,
      ...(inherited ? { inheritedFrom: structuredClone(selected.scope) } : {}), revision: selected.revision,
    };
  }).sort((a, b) => a.section.localeCompare(b.section) || a.key.localeCompare(b.key));
}

function operationOf(input: { operationId: string; kind: string; profileId: string; now: number; artifacts: Array<{ type: string; id: string; revision?: string }> }): PortableOperationEnvelope {
  return {
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION, operationId: input.operationId, kind: input.kind, revision: 1,
    state: 'succeeded', owner: { type: 'server-profile', id: input.profileId }, createdAt: input.now, updatedAt: input.now,
    progress: { completed: 1, total: 1, unit: 'action', message: 'Administration action completed' }, resultArtifacts: input.artifacts,
  };
}

function operationDescriptors(): PortableOperationKindDescriptor[] {
  const kinds = ['provider.configure', 'provider.validate', 'provider.secret.rotate', 'provider.secret.revoke', 'capability.upsert', 'capability.enable', 'capability.disable', 'capability.delete', 'plugin.lifecycle', 'setting.set', 'setting.reset'];
  return kinds.map((kind) => ({
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION, kind: `admin.${kind}`,
    controls: { pause: false, resume: false, retry: false, cancel: false },
    transitions: { queued: ['running', 'cancelled'], running: ['attention_required', 'succeeded', 'failed'], waiting: ['running', 'attention_required', 'failed'], attention_required: ['running', 'cancelled'], paused: ['running', 'cancelled'], succeeded: [], failed: ['queued'], cancelled: [] },
    attentionRequired: { supported: true, waitsFor: ['approval', 'credential', 'trust', 'irreversible-confirmation'] },
    checkpoint: { supported: false }, cancellationGuarantee: 'unsupported',
    retryIdempotency: 'command-id', resumability: 'not-resumable', ownership: 'server-profile', resultSemantics: 'resource-change',
  }));
}

function action(useCase: string, actionName: PortableAdminActionCatalog['actions'][number]['action'], agentClass: PortableAdminActionCatalog['actions'][number]['agentClass'], approval: PortableAdminActionCatalog['actions'][number]['approval'], effect: PortableAdminActionCatalog['actions'][number]['effect'], egress: PortableAdminActionCatalog['actions'][number]['egress']): PortableAdminActionCatalog['actions'][number] {
  return { useCaseId: useCase.startsWith('uc.') ? useCase : `uc.admin.${useCase}`, action: actionName, agentClass, approval, effect, egress, scopes: ['server-profile', 'project', 'session'] };
}

function item(input: Omit<PortableAdminInventoryItem, 'schemaVersion' | 'scope'> & { scope?: PortableAdminScope }): PortableAdminInventoryItem {
  return { schemaVersion: ADMIN_SCHEMA_VERSION, scope: input.scope ?? { type: 'global' }, ...structuredClone(input) };
}
function replaceItem(state: AdminRepositoryState, next: PortableAdminInventoryItem): AdminRepositoryState {
  return { ...state, items: [...state.items.filter((item) => !(item.kind === next.kind && item.id === next.id && scopeKey(item.scope) === scopeKey(next.scope))), next] };
}
function mergeExternalItems(current: PortableAdminInventoryItem[], external: PortableAdminInventoryItem[]): PortableAdminInventoryItem[] {
  const externalKeys = new Set(external.map((item) => `${item.kind}\0${item.id}\0${scopeKey(item.scope)}`));
  return [...current.filter((item) => !externalKeys.has(`${item.kind}\0${item.id}\0${scopeKey(item.scope)}`)), ...external.map((item) => structuredClone(item))];
}
function assertProjectedItems(items: PortableAdminInventoryItem[], profileId: string): void {
  for (const item of items) {
    if (item.profileId !== profileId) {
      throw new AdminDomainError('profile_mismatch', 'Authoritative catalog returned an item for another Server profile');
    }
  }
}
function requireItem(state: AdminRepositoryState, kind: PortableAdminCapabilityKind, id: string): PortableAdminInventoryItem {
  const found = state.items.find((item) => item.kind === kind && item.id === id);
  if (!found) throw new AdminDomainError('not_found', `${kind} ${id} does not exist`);
  return found;
}

function normalizeScope(value: PortableAdminScope): PortableAdminScope {
  if (!value || typeof value !== 'object') throw new AdminDomainError('invalid_request', 'scope is required');
  if (value.type === 'global') return { type: 'global' };
  if (value.type === 'project') return { type: 'project', projectId: identifier(value.projectId, 'projectId') };
  if (value.type === 'session') return { type: 'session', projectId: identifier(value.projectId, 'projectId'), sessionId: identifier(value.sessionId, 'sessionId') };
  throw new AdminDomainError('invalid_request', 'Unsupported administration scope');
}
function applicable(item: PortableAdminScope, requested: PortableAdminScope): boolean { return scopeChain(requested).some((scope) => scopeKey(scope) === scopeKey(item)); }
function scopeChain(scope: PortableAdminScope): PortableAdminScope[] {
  if (scope.type === 'global') return [{ type: 'global' }];
  if (scope.type === 'project') return [{ type: 'global' }, scope];
  return [{ type: 'global' }, { type: 'project', projectId: scope.projectId }, scope];
}
function scopeRank(scope: PortableAdminScope): number { return scope.type === 'global' ? 0 : scope.type === 'project' ? 1 : 2; }
function scopeKey(scope: PortableAdminScope): string { return scope.type === 'global' ? 'global' : scope.type === 'project' ? `project:${scope.projectId}` : `session:${scope.projectId}:${scope.sessionId}`; }

function authority(configuration: Record<string, PortableJsonValue>): string[] {
  const value = configuration.authority;
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && entry.trim())) throw new AdminDomainError('invalid_request', 'configuration.authority must be an array of non-empty strings');
  return [...new Set(value.map((entry) => String(entry).trim()))].sort();
}

function validateCapabilityConfiguration(kind: PortableAdminCapabilityKind, configuration: Record<string, PortableJsonValue>): void {
  if (kind === 'plugin') pluginIntegrity(configuration, 'catalog');
  if (kind === 'mcp' || kind === 'connector') {
    canonicalDestination(string(configuration.destination, 'configuration.destination'));
    stringArray(configuration.projectScopes, 'configuration.projectScopes');
    stringArray(configuration.dataClasses, 'configuration.dataClasses');
    stringArray(configuration.redaction, 'configuration.redaction');
    string(configuration.retention, 'configuration.retention');
    if (typeof configuration.unattendedEligible !== 'boolean') throw new AdminDomainError('invalid_request', 'configuration.unattendedEligible must be a boolean');
  }
  const contributions = configuration.webContributions;
  if (contributions !== undefined) {
    if (!Array.isArray(contributions)) throw new AdminDomainError('invalid_request', 'webContributions must be declarative entries');
    for (const contribution of contributions) {
      const entry = record(contribution, 'webContribution');
      const type = string(entry.type, 'webContribution.type');
      if (!['settings', 'activity-presenter', 'artifact-preview'].includes(type)) throw new AdminDomainError('invalid_request', 'Plugins may contribute only versioned settings, activity presenters, or Artifact previews');
      if (entry.schemaVersion !== 1) throw new AdminDomainError('invalid_request', 'Plugin Web contributions require supported schemaVersion 1');
      identifier(string(entry.id, 'webContribution.id'), 'webContribution.id');
      stringArray(entry.capabilities, 'webContribution.capabilities');
      if (entry.lifecycle !== 'plugin-generation' || entry.failure !== 'isolate') throw new AdminDomainError('invalid_request', 'Plugin Web contributions must declare plugin-generation lifecycle and isolated failure behavior');
      assertNoExecutableWebFields(entry);
    }
  }
}

function capabilityEgress(configuration: Record<string, PortableJsonValue>): PortableEgressPolicy {
  const destination = canonicalDestination(string(configuration.destination, 'configuration.destination'));
  return {
    destinations: [{ kind: 'https-origin', value: new URL(destination).origin }],
    dataClasses: stringArray(configuration.dataClasses, 'configuration.dataClasses'),
  };
}

function egressFingerprint(configuration: Record<string, PortableJsonValue>): string {
  const normalized = {
    destination: canonicalDestination(string(configuration.destination, 'configuration.destination')),
    projectScopes: stringArray(configuration.projectScopes, 'configuration.projectScopes'),
    dataClasses: stringArray(configuration.dataClasses, 'configuration.dataClasses'),
    redaction: stringArray(configuration.redaction, 'configuration.redaction'),
    retention: string(configuration.retention, 'configuration.retention'),
    unattendedEligible: configuration.unattendedEligible === true,
  };
  return JSON.stringify(normalized);
}

function assertNoExecutableWebFields(value: unknown): void {
  if (Array.isArray(value)) {
    for (const child of value) assertNoExecutableWebFields(child);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (['react', 'component', 'render', 'code', 'module'].includes(key.toLowerCase())) throw new AdminDomainError('invalid_request', 'Arbitrary React or executable Web contributions are forbidden');
    assertNoExecutableWebFields(child);
  }
}

function pluginIntegrity(configuration: Record<string, PortableJsonValue>, source: PortableAdminInventoryItem['source']) {
  const digest = optionalString(configuration.digest, 'configuration.digest');
  const pinned = Boolean(digest && /^sha256:[a-f0-9]{64}$/i.test(digest));
  const auditedBuiltIn = source === 'built-in' && configuration.audited === true;
  const requested = optionalString(configuration.execution, 'configuration.execution');
  if (requested === 'in-process' && (!pinned || !auditedBuiltIn)) throw new AdminDomainError('invalid_request', 'Only audited digest-pinned built-ins may execute in-process');
  return { ...(digest ? { digest } : {}), pinned, auditedBuiltIn, execution: auditedBuiltIn && pinned ? 'in-process' as const : 'restricted-worker' as const };
}

function validateCommand(command: PortableAdminCommand): void {
  identifier(command.commandId, 'commandId');
  if (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 1) throw new AdminDomainError('invalid_request', 'expectedRevision must be a positive integer');
  if (!['provider.configure', 'provider.validate', 'provider.secret.rotate', 'provider.secret.revoke', 'capability.upsert', 'capability.enable', 'capability.disable', 'capability.delete', 'plugin.lifecycle', 'setting.set', 'setting.reset'].includes(command.action)) throw new AdminDomainError('invalid_request', 'Unsupported admin action');
  record(command.input, 'input');
}
function capabilityKind(value: unknown): PortableAdminCapabilityKind {
  const kind = string(value, 'kind') as PortableAdminCapabilityKind;
  if (!ADMIN_CAPABILITY_KINDS.includes(kind)) throw new AdminDomainError('invalid_request', `Unsupported capability kind: ${kind}`);
  return kind;
}
function capabilitySource(value: unknown): PortableAdminInventoryItem['source'] {
  const source = value === undefined ? 'user' : string(value, 'source');
  if (!['built-in', 'catalog', 'provider', 'project', 'user', 'server'].includes(source)) throw new AdminDomainError('invalid_request', `Unsupported capability source: ${source}`);
  return source as PortableAdminInventoryItem['source'];
}
function settingsSection(value: unknown): PortableAdminSettingsSection {
  const section = string(value, 'section') as PortableAdminSettingsSection;
  if (!ADMIN_SETTINGS_SECTIONS.includes(section)) throw new AdminDomainError('invalid_request', `Unsupported Settings section: ${section}`);
  return section;
}
function record(value: unknown, field: string): Record<string, PortableJsonValue> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new AdminDomainError('invalid_request', `${field} must be an object`);
  return value as Record<string, PortableJsonValue>;
}
function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new AdminDomainError('invalid_request', `${field} must be a non-empty string`);
  return value.trim();
}
function optionalString(value: unknown, field: string): string | undefined { return value === undefined || value === null || value === '' ? undefined : string(value, field); }
function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new AdminDomainError('invalid_request', `${field} must be a boolean`);
  return value;
}
function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim())) throw new AdminDomainError('invalid_request', `${field} must be an array of non-empty strings`);
  return [...new Set(value.map((entry) => String(entry).trim()))].sort();
}
function identifier(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized || !/^[a-zA-Z0-9@._:/-]+$/.test(normalized) || normalized.includes('..')) throw new AdminDomainError('invalid_request', `${field} contains unsupported characters`);
  return normalized;
}
function canonicalContribution(value: string): string {
  if (!/^@[^/]+\/[^/]+\/[^/]+$/.test(value)) throw new AdminDomainError('invalid_request', 'Provider use must be a canonical Synax contribution reference');
  return value;
}
function canonicalOrigin(value: string): string {
  try { const url = new URL(value); if (url.origin === 'null') throw new Error('opaque origin'); return url.origin; }
  catch { throw new AdminDomainError('invalid_request', 'Server profile canonical origin must be an absolute URL'); }
}
function secretId(kind: PortableAdminCapabilityKind, id: string): string { return `${kind}:${id}`; }
function assertNoSecretFields(value: unknown): void {
  if (Array.isArray(value)) { for (const entry of value) assertNoSecretFields(entry); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (isSensitiveAdminFieldName(key)) throw new AdminDomainError('invalid_request', 'Secrets require the dedicated authenticated-human credential action');
    assertNoSecretFields(child);
  }
}
function revisionConflict(actualRevision: number): AdminDomainError { return new AdminDomainError('revision_conflict', 'Admin state changed during the command', { actualRevision }); }
