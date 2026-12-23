import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isNodeError, writeAtomicJson } from '../durable/files.js';
import { projectSessionPreset, recoverAgentPresetContainer } from '../product-sessions/preset.js';
import {
  PRODUCT_DOMAIN_STORE_SCHEMA_VERSION,
  cloneProductDomainSnapshot,
  emptyProductDomainSnapshot,
  type ProductDomainRepository,
  type ProductDomainSnapshot,
} from './types.js';

export class FileProductDomainRepository implements ProductDomainRepository {
  readonly #path: string;

  constructor(root: string) {
    this.#path = join(resolve(root), 'product-domain', 'state.json');
  }

  async load(): Promise<ProductDomainSnapshot> {
    try {
      const value = JSON.parse(await readFile(this.#path, 'utf8')) as unknown;
      return cloneProductDomainSnapshot(parseProductDomainSnapshot(value, this.#path));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return emptyProductDomainSnapshot();
      if (error instanceof SyntaxError) throw new Error(`Invalid product domain JSON: ${this.#path}`, { cause: error });
      throw error;
    }
  }

  async compareAndSwap(expectedGeneration: number, next: ProductDomainSnapshot): Promise<boolean> {
    const current = await this.load();
    if (current.generation !== expectedGeneration) return false;
    await writeAtomicJson(this.#path, { ...next, schemaVersion: PRODUCT_DOMAIN_STORE_SCHEMA_VERSION });
    return true;
  }
}

/** Shared by the live repository and staged durable-root migration. Does not write either source. */
export function parseProductDomainSnapshot(value: unknown, path: string): ProductDomainSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Unsupported or invalid product domain record: ${path}`);
  }
  const record = value as Omit<Partial<ProductDomainSnapshot>, 'schemaVersion'> & { schemaVersion?: number };
  if ((record.schemaVersion === 1 || record.schemaVersion === 2) && Number.isSafeInteger(record.generation)) {
    return migrateLegacyTaskSnapshot(record, path);
  }
  if (
    (record.schemaVersion !== 3 && record.schemaVersion !== PRODUCT_DOMAIN_STORE_SCHEMA_VERSION) ||
    !Number.isSafeInteger(record.generation) ||
    !Array.isArray(record.projects) ||
    !Array.isArray(record.sessions) ||
    !Array.isArray(record.commands) ||
    !Array.isArray(record.pendingCommits)
  ) {
    throw new Error(`Unsupported or invalid product domain record: ${path}`);
  }
  const snapshot = { ...record, schemaVersion: PRODUCT_DOMAIN_STORE_SCHEMA_VERSION } as ProductDomainSnapshot;
  snapshot.sessions = snapshot.sessions.map(projectSessionPreset);
  snapshot.commands = snapshot.commands.map(receipt => ({ ...receipt,
    result: (receipt.useCaseId.startsWith('uc.session.') || receipt.useCaseId.startsWith('uc.child-session.')) && 'sessionId' in receipt.result
      ? projectSessionPreset(receipt.result) : receipt.result,
  }));
  // Pending payloads are immutable: they participate in commit-log fingerprints.
  return snapshot;
}

function migrateLegacyTaskSnapshot(
  record: Record<string, unknown>,
  path: string,
): ProductDomainSnapshot {
  if (!Array.isArray(record.projects) || !Array.isArray(record.tasks) || !Array.isArray(record.commands)) {
    throw new Error(`Unsupported or invalid product domain record: ${path}`);
  }
  const projects = record.projects.map((value) => {
    if (!isRecord(value)) throw new Error(`Unsupported or invalid Project record: ${path}`);
    return { ...value, schemaVersion: 2 };
  });
  const sessions = record.tasks.flatMap((value) => migrateLegacyTask(value, path));
  return {
    schemaVersion: PRODUCT_DOMAIN_STORE_SCHEMA_VERSION,
    generation: Number(record.generation),
    projects: projects as ProductDomainSnapshot['projects'],
    sessions,
    // Legacy Task command receipts cannot be replayed after the identity model is removed.
    commands: [],
    pendingCommits: [],
  };
}

function migrateLegacyTask(value: unknown, path: string): ProductDomainSnapshot['sessions'] {
  if (!isRecord(value) || typeof value.projectId !== 'string' || !Array.isArray(value.sessionIds)) {
    throw new Error(`Unsupported or invalid legacy Task record: ${path}`);
  }
  const sessionIds = value.sessionIds.filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()));
  const currentSessionId = typeof value.currentSessionId === 'string' ? value.currentSessionId : undefined;
  return sessionIds.map((sessionId, index) => ({
    schemaVersion: 2,
    sessionId,
    projectId: value.projectId,
    profileId: String(value.profileId ?? ''),
    ownerPrincipalId: String(value.ownerPrincipalId ?? ''),
    title: sessionId === currentSessionId
      ? String(value.title ?? 'Session')
      : `${String(value.title ?? 'Session')} · ${index + 1}`,
    state: value.state === 'archived' || value.state === 'trashed' ? value.state : 'active',
    pinned: sessionId === currentSessionId && value.pinned === true,
    revision: Number.isSafeInteger(value.revision) ? Number(value.revision) : 1,
    createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
    lineage: migrateLineage(value.lineage),
    effectiveConfiguration: migrateConfiguration(value.effectiveConfiguration),
    ...(value.childWork && typeof value.childWork === 'object' ? { childWork: structuredClone(value.childWork) } : {}),
  })) as ProductDomainSnapshot['sessions'];
}

function migrateLineage(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const parentSessionId = stringValue(value.parentSessionId);
  const duplicatedFromSessionId = stringValue(value.duplicatedFromSessionId);
  const forkedFromSessionId = stringValue(value.forkedFromSessionId);
  return {
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(duplicatedFromSessionId ? { duplicatedFromSessionId } : {}),
    ...(forkedFromSessionId ? { forkedFromSessionId } : {}),
  };
}

function migrateConfiguration(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const { taskOverrides, ...rest } = value;
  return recoverAgentPresetContainer({
    ...structuredClone(rest),
    ...(isRecord(taskOverrides) ? { sessionOverrides: structuredClone(taskOverrides) } : {}),
  });
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
