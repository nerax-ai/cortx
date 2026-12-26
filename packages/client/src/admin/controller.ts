import {
  type PortableAdminActionCatalog,
  type PortableAdminCommandAction,
  type PortableAdminCommandResult,
  type PortableAdminDiagnostics,
  type PortableAdminInventory,
  type PortableAdminScope,
  type PortableAdminServerProfile,
} from '@cortx-ai/sdk/admin';
import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorReference,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableQueryEnvelope,
  type PortableResourceReference,
} from '@cortx-ai/sdk/envelopes';
import type { PortableTransport } from '../transport/index.js';
import { immutable } from '../shared/immutable.js';
import { stableJson } from '../shared/stable-json.js';

export type AdminControllerPhase = 'idle' | 'loading' | 'ready' | 'failed' | 'closed';

export interface AdminServerProfile {
  profileId: string;
  canonicalOrigin: string;
}

export interface AdminControllerSnapshot {
  revision: number;
  phase: AdminControllerPhase;
  profile: AdminServerProfile | null;
  scope: PortableAdminScope;
  inventory: PortableAdminInventory | null;
  catalog: PortableAdminActionCatalog | null;
  diagnostics: PortableAdminDiagnostics | null;
  error: PortableErrorEnvelope | null;
}

export interface AdminControllerOptions {
  transport: PortableTransport;
  actor: PortableActorReference;
  profile?: AdminServerProfile;
  createCommandId?: () => string;
  createQueryId?: () => string;
  disposeTransport?: (transport: PortableTransport) => void | Promise<void>;
  onProfileReset?: (profile: AdminServerProfile) => void | Promise<void>;
}

export class AdminControllerError extends Error {
  constructor(readonly error: PortableErrorEnvelope) {
    super(error.message);
    this.name = 'AdminControllerError';
  }
}

export class AdminController {
  #transport: PortableTransport;
  readonly #actor: PortableActorReference;
  readonly #createCommandId: () => string;
  readonly #createQueryId: () => string;
  readonly #disposeTransport?: AdminControllerOptions['disposeTransport'];
  readonly #onProfileReset?: AdminControllerOptions['onProfileReset'];
  readonly #listeners = new Set<() => void>();
  readonly #pendingCommandIds = new Map<string, string>();
  #closed = false;
  #generation = 0;
  #commandSequence = 0;
  #snapshot: AdminControllerSnapshot;

  constructor(options: AdminControllerOptions) {
    this.#transport = options.transport;
    this.#actor = structuredClone(options.actor);
    this.#createCommandId = options.createCommandId ?? (() => crypto.randomUUID());
    this.#createQueryId = options.createQueryId ?? (() => crypto.randomUUID());
    this.#disposeTransport = options.disposeTransport;
    this.#onProfileReset = options.onProfileReset;
    this.#snapshot = snapshot({
      revision: 0,
      phase: 'idle',
      profile: options.profile ? normalizeProfile(options.profile) : null,
      scope: { type: 'global' },
      inventory: null,
      catalog: null,
      diagnostics: null,
      error: null,
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): AdminControllerSnapshot => this.#snapshot;

  async start(scope: PortableAdminScope = this.#snapshot.scope): Promise<void> {
    this.#assertOpen();
    const generation = ++this.#generation;
    const normalized = normalizeScope(scope);
    const changingScope = stableJson(normalized) !== stableJson(this.#snapshot.scope);
    this.#patch({ phase: 'loading', scope: normalized, error: null,
      ...(changingScope ? { inventory: null, catalog: null, diagnostics: null } : {}),
    });
    try {
      const profile = this.#snapshot.profile ?? normalizeProfile(await this.#queryProfile());
      if (generation !== this.#generation || this.#closed) return;
      if (!this.#snapshot.profile) this.#patch({ profile });
      const [inventory, catalog, diagnostics] = await Promise.all([
        this.#query<PortableAdminInventory>('uc.admin.inventory.read', normalized, { scope: normalized }),
        this.#query<PortableAdminActionCatalog>('uc.admin.action-catalog', normalized, {}),
        this.#query<PortableAdminDiagnostics>('uc.admin.diagnostics.read', normalized, {}),
      ]);
      if (generation !== this.#generation || this.#closed) return;
      if (
        inventory.profileId !== profile.profileId
        || inventory.canonicalOrigin !== profile.canonicalOrigin
        || diagnostics.profileId !== profile.profileId
      ) {
        throw new Error('Server returned capability state for another profile');
      }
      this.#patch({ phase: 'ready', inventory, catalog, diagnostics, error: null });
    } catch (error) {
      if (generation !== this.#generation || this.#closed) return;
      this.#fail(error);
      throw error;
    }
  }

  async refresh(): Promise<void> {
    return this.start(this.#snapshot.scope);
  }

  async execute(action: PortableAdminCommandAction, input: Record<string, PortableJsonValue>): Promise<PortableAdminCommandResult> {
    this.#assertOpen();
    const inventory = this.#snapshot.inventory;
    if (!inventory || this.#snapshot.phase === 'loading' || this.#snapshot.phase === 'idle') throw new Error('Admin inventory must be loaded before a command');
    const profile = this.#snapshot.profile;
    if (!profile) throw new Error('Server profile must be loaded before a command');
    const generation = this.#generation;
    const transport = this.#transport;
    const sequence = ++this.#commandSequence;
    const current = () => !this.#closed && generation === this.#generation && sequence === this.#commandSequence;
    const scope = this.#snapshot.scope;
    const scopes: PortableResourceReference[] = [
      { type: 'server-profile', id: profile.profileId, revision: String(inventory.revision) },
      ...scopeResources(this.#snapshot.scope),
    ];
    const expected = { kind: 'resource-revision' as const, value: String(inventory.revision) };
    const key = stableJson({ action, input, scopes, expected });
    const commandId = this.#pendingCommandIds.get(key) ?? this.#createCommandId();
    this.#pendingCommandIds.set(key, commandId);
    const envelope: PortableCommandEnvelope = {
      kind: 'command',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      commandId,
      useCaseId: `uc.admin.${action}`,
      actor: this.#actor,
      scopes,
      expected,
      input,
    };
    try {
      const result = await this.#transport.command<PortableAdminCommandResult>(envelope);
      if (!result.ok) throw new AdminControllerError(result.error);
      const next = result.value.inventory;
      if (next.profileId !== profile.profileId || next.canonicalOrigin !== profile.canonicalOrigin) {
        throw new Error('Server returned capability state for another profile');
      }
      if (generation === this.#generation && this.#pendingCommandIds.get(key) === commandId) this.#pendingCommandIds.delete(key);
      if (current()) {
        // Provider actions return the global projection; scoped settings must
        // still be read from the selected scope, never relabel a global result.
        if (stableJson(next.effectiveScope) !== stableJson(scope)) await this.start(scope).catch(() => undefined);
        else if (next.revision >= (this.#snapshot.inventory?.revision ?? 0)) this.#patch({ phase: 'ready', inventory: next, error: null });
      } else if (!this.#closed && this.getSnapshot().phase !== 'idle' && this.#transport === transport
        && sequence === this.#commandSequence && stableJson(this.#snapshot.scope) === stableJson(scope)) {
        // A refresh may have read before this accepted command committed.
        // Read again instead of either dropping the change or publishing a stale projection.
        // A failed read is projected separately; it cannot un-commit the action.
        await this.refresh().catch(() => undefined);
      }
      return immutable(result.value);
    } catch (error) {
      if (current()) this.#fail(error);
      throw error;
    }
  }

  async switchProfile(
    profile: AdminServerProfile,
    transport: PortableTransport,
    scope: PortableAdminScope = { type: 'global' },
  ): Promise<void> {
    this.#assertOpen();
    const previous = this.#transport;
    const nextProfile = normalizeProfile(profile);
    this.#transport = transport;
    this.#generation += 1;
    const generation = this.#generation;
    this.#pendingCommandIds.clear();
    this.#snapshot = snapshot({
      revision: this.#snapshot.revision + 1,
      phase: 'loading',
      profile: nextProfile,
      scope: normalizeScope(scope),
      inventory: null,
      catalog: null,
      diagnostics: null,
      error: null,
    });
    this.#publish();
    await this.#disposeTransport?.(previous);
    if (generation !== this.#generation || this.#closed) return;
    await this.#onProfileReset?.(nextProfile);
    if (generation !== this.#generation || this.#closed) return;
    await this.start(scope);
  }

  stop(): void {
    if (this.#closed) return;
    this.#generation += 1;
    this.#patch({ phase: 'idle', error: null });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#generation += 1;
    this.#pendingCommandIds.clear();
    await this.#disposeTransport?.(this.#transport);
    this.#patch({ phase: 'closed', inventory: null, catalog: null, diagnostics: null });
    this.#listeners.clear();
  }

  async #query<T>(useCaseId: string, scope: PortableAdminScope, input: Record<string, PortableJsonValue>): Promise<T> {
    const profile = this.#snapshot.profile;
    if (!profile) throw new Error('Server profile must be loaded before administration queries');
    const envelope: PortableQueryEnvelope = {
      kind: 'query',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      queryId: this.#createQueryId(),
      useCaseId,
      actor: this.#actor,
      scopes: [{ type: 'server-profile', id: profile.profileId }, ...scopeResources(scope)],
      input,
    };
    const result = await this.#transport.query<T>(envelope);
    if (!result.ok) throw new AdminControllerError(result.error);
    return immutable(result.value);
  }

  async #queryProfile(): Promise<PortableAdminServerProfile> {
    const envelope: PortableQueryEnvelope = {
      kind: 'query',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      queryId: this.#createQueryId(),
      useCaseId: 'uc.admin.profile.read',
      actor: this.#actor,
      scopes: [],
      input: {},
    };
    const result = await this.#transport.query<PortableAdminServerProfile>(envelope);
    if (!result.ok) throw new AdminControllerError(result.error);
    return immutable(result.value);
  }

  #fail(error: unknown): void {
    const envelope = error instanceof AdminControllerError
      ? error.error
      : {
          kind: 'error' as const,
          protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
          code: 'client_error',
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        };
    this.#patch({ phase: 'failed', error: envelope });
  }

  #patch(patch: Partial<AdminControllerSnapshot>): void {
    this.#snapshot = snapshot({ ...this.#snapshot, ...patch, revision: this.#snapshot.revision + 1 });
    this.#publish();
  }

  #publish(): void {
    for (const listener of this.#listeners) listener();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('AdminController is closed');
  }
}

function scopeResources(scope: PortableAdminScope): PortableResourceReference[] {
  if (scope.type === 'global') return [];
  if (scope.type === 'project') return [{ type: 'project', id: scope.projectId }];
  return [{ type: 'project', id: scope.projectId }, { type: 'session', id: scope.sessionId }];
}

function normalizeProfile(profile: AdminServerProfile): AdminServerProfile {
  const profileId = profile.profileId.trim();
  if (!profileId) throw new Error('profileId must be non-empty');
  const origin = new URL(profile.canonicalOrigin);
  if (origin.origin === 'null' || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('canonicalOrigin must be an absolute URL origin');
  return { profileId, canonicalOrigin: origin.origin };
}

function normalizeScope(scope: PortableAdminScope): PortableAdminScope {
  if (scope.type === 'global') return { type: 'global' };
  if (scope.type === 'project') return { type: 'project', projectId: required(scope.projectId, 'projectId') };
  return { type: 'session', projectId: required(scope.projectId, 'projectId'), sessionId: required(scope.sessionId, 'sessionId') };
}

function required(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${field} must be non-empty`);
  return normalized;
}

function snapshot(value: AdminControllerSnapshot): AdminControllerSnapshot {
  return immutable(value);
}
