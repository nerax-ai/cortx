import type { PortableArtifact } from '@cortx-ai/sdk';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isNodeError, writeAtomicJson } from '../durable/files.js';

export const ARTIFACT_STORE_SCHEMA_VERSION = 1 as const;

export interface ArtifactRecord {
  artifact: PortableArtifact;
  ownerPrincipalId: string;
  profileId: string;
  contentBase64: string;
}

export interface ArtifactStoreSnapshot {
  schemaVersion: typeof ARTIFACT_STORE_SCHEMA_VERSION;
  generation: number;
  artifacts: ArtifactRecord[];
}

export interface ArtifactRepository {
  load(): Promise<ArtifactStoreSnapshot>;
  compareAndSwap(expectedGeneration: number, next: ArtifactStoreSnapshot): Promise<boolean>;
}

export class MemoryArtifactRepository implements ArtifactRepository {
  #snapshot = emptyArtifactSnapshot();

  async load(): Promise<ArtifactStoreSnapshot> {
    return structuredClone(this.#snapshot);
  }

  async compareAndSwap(expectedGeneration: number, next: ArtifactStoreSnapshot): Promise<boolean> {
    if (this.#snapshot.generation !== expectedGeneration) return false;
    this.#snapshot = structuredClone(next);
    return true;
  }
}

export class FileArtifactRepository implements ArtifactRepository {
  readonly #path: string;

  constructor(root: string) {
    this.#path = join(resolve(root), 'artifacts', 'state.json');
  }

  async load(): Promise<ArtifactStoreSnapshot> {
    try {
      const value = JSON.parse(await readFile(this.#path, 'utf8')) as unknown;
      return structuredClone(parseArtifactSnapshot(value));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return emptyArtifactSnapshot();
      if (error instanceof SyntaxError) throw new Error(`Invalid Artifact store JSON: ${this.#path}`, { cause: error });
      throw error;
    }
  }

  async compareAndSwap(expectedGeneration: number, next: ArtifactStoreSnapshot): Promise<boolean> {
    const current = await this.load();
    if (current.generation !== expectedGeneration) return false;
    await writeAtomicJson(this.#path, next);
    return true;
  }
}

export function emptyArtifactSnapshot(): ArtifactStoreSnapshot {
  return { schemaVersion: ARTIFACT_STORE_SCHEMA_VERSION, generation: 0, artifacts: [] };
}

function parseArtifactSnapshot(value: unknown): ArtifactStoreSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unsupported Artifact store record');
  const record = value as Partial<ArtifactStoreSnapshot>;
  if (
    record.schemaVersion !== ARTIFACT_STORE_SCHEMA_VERSION ||
    !Number.isSafeInteger(record.generation) ||
    !Array.isArray(record.artifacts)
  ) throw new Error('Unsupported Artifact store record');
  return record as ArtifactStoreSnapshot;
}
