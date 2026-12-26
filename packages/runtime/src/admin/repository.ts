import type {
  PortableAdminCommandResult,
  PortableAdminInventoryItem,
  PortableAdminScope,
  PortableAdminSettingsSection,
  PortableJsonValue,
  PortableOperationEnvelope,
} from '@cortx-ai/sdk';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isNodeError, writeAtomicJson } from '../durable/files.js';
import { AdminDomainError } from './errors.js';
import { isSensitiveAdminFieldName } from './sensitive-fields.js';

export interface AdminSettingRecord {
  section: PortableAdminSettingsSection;
  key: string;
  scope: PortableAdminScope;
  value: PortableJsonValue;
  revision: number;
}

export interface AdminRepositoryState {
  schemaVersion: 1;
  profileId: string;
  canonicalOrigin: string;
  revision: number;
  items: PortableAdminInventoryItem[];
  settings: AdminSettingRecord[];
  operations: PortableOperationEnvelope[];
  receipts: Record<string, PortableAdminCommandResult>;
}

export interface AdminRepository {
  load(profile: { profileId: string; canonicalOrigin: string }): Promise<AdminRepositoryState>;
  compareAndSwap(expectedRevision: number, next: AdminRepositoryState): Promise<{ applied: boolean; state: AdminRepositoryState }>;
  delete(profileId: string): Promise<void>;
}

export class MemoryAdminRepository implements AdminRepository {
  #state?: AdminRepositoryState;

  async load(profile: { profileId: string; canonicalOrigin: string }): Promise<AdminRepositoryState> {
    if (!this.#state) this.#state = initialState(profile);
    assertProfile(this.#state, profile);
    return clone(this.#state);
  }

  async compareAndSwap(expectedRevision: number, next: AdminRepositoryState): Promise<{ applied: boolean; state: AdminRepositoryState }> {
    if (!this.#state) throw new AdminDomainError('not_found', 'Admin profile state has not been loaded');
    if (this.#state.revision !== expectedRevision) return { applied: false, state: clone(this.#state) };
    validateState(next);
    assertProfile(next, this.#state);
    this.#state = clone(next);
    return { applied: true, state: clone(this.#state) };
  }

  async delete(profileId: string): Promise<void> {
    if (this.#state?.profileId === profileId) this.#state = undefined;
  }
}

export class FileAdminRepository implements AdminRepository {
  readonly #path: string;
  #tail: Promise<void> = Promise.resolve();

  constructor(root: string, profileId: string) {
    this.#path = join(resolve(root), 'admin', 'profiles', `${Buffer.from(profileId).toString('base64url')}.json`);
  }

  async load(profile: { profileId: string; canonicalOrigin: string }): Promise<AdminRepositoryState> {
    try {
      const state = JSON.parse(await readFile(this.#path, 'utf8')) as AdminRepositoryState;
      validateState(state);
      assertProfile(state, profile);
      return clone(state);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return initialState(profile);
      throw error;
    }
  }

  async compareAndSwap(expectedRevision: number, next: AdminRepositoryState): Promise<{ applied: boolean; state: AdminRepositoryState }> {
    return this.#locked(async () => {
      const current = await this.load({ profileId: next.profileId, canonicalOrigin: next.canonicalOrigin });
      if (current.revision !== expectedRevision) return { applied: false, state: current };
      validateState(next);
      await writeAtomicJson(this.#path, next);
      return { applied: true, state: clone(next) };
    });
  }

  async delete(): Promise<void> {
    await rm(this.#path, { force: true });
  }

  async #locked<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release = () => {};
    this.#tail = new Promise<void>((resolveTail) => { release = resolveTail; });
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }
}

export function initialState(profile: { profileId: string; canonicalOrigin: string }): AdminRepositoryState {
  return {
    schemaVersion: 1,
    profileId: profile.profileId,
    canonicalOrigin: new URL(profile.canonicalOrigin).origin,
    revision: 1,
    items: [],
    settings: [],
    operations: [],
    receipts: {},
  };
}

function validateState(state: AdminRepositoryState): void {
  if (state.schemaVersion !== 1 || !state.profileId || !Number.isSafeInteger(state.revision) || state.revision < 1) {
    throw new AdminDomainError('validation_failed', 'Unsupported or invalid admin repository state');
  }
  assertPublicState(state);
}

function assertPublicState(value: unknown): void {
  if (Array.isArray(value)) {
    for (const child of value) assertPublicState(child);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'secret' && isRedactedSecretState(child)) continue;
    if (isSensitiveAdminFieldName(key)) {
      throw new AdminDomainError('validation_failed', 'Admin public state must never contain secret fields');
    }
    assertPublicState(child);
  }
}

function isRedactedSecretState(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.redacted === true && Object.keys(record).every((key) =>
    ['configured', 'redacted', 'version', 'updatedAt', 'destination'].includes(key));
}

function assertProfile(state: AdminRepositoryState, profile: { profileId: string; canonicalOrigin: string }): void {
  if (state.profileId !== profile.profileId || state.canonicalOrigin !== new URL(profile.canonicalOrigin).origin) {
    throw new AdminDomainError('profile_mismatch', 'Admin state belongs to another immutable Server profile or canonical origin');
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
