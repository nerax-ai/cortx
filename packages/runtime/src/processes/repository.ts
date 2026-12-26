import type { PortableProcessOperation } from '@cortx-ai/sdk';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isNodeError, writeAtomicJson } from '../durable/files.js';

export const PROCESS_OPERATION_STORE_SCHEMA_VERSION = 1 as const;

export interface ProcessOperationRecord {
  operation: PortableProcessOperation;
  ownerPrincipalId: string;
  profileId: string;
}

export interface ProcessCommandReceipt {
  commandId: string;
  useCaseId: string;
  payloadHash: string;
  state: 'pending' | 'completed';
  operationId?: string;
  startedAt?: number;
  result?: PortableProcessOperation | PortableProcessOperation[];
}

export interface ProcessOperationStoreSnapshot {
  schemaVersion: typeof PROCESS_OPERATION_STORE_SCHEMA_VERSION;
  generation: number;
  operations: ProcessOperationRecord[];
  commands: ProcessCommandReceipt[];
}

export interface ProcessOperationRepository {
  load(): Promise<ProcessOperationStoreSnapshot>;
  compareAndSwap(expectedGeneration: number, next: ProcessOperationStoreSnapshot): Promise<boolean>;
}

export class MemoryProcessOperationRepository implements ProcessOperationRepository {
  #snapshot = emptyProcessOperationSnapshot();
  async load() { return structuredClone(this.#snapshot); }
  async compareAndSwap(expectedGeneration: number, next: ProcessOperationStoreSnapshot): Promise<boolean> {
    if (this.#snapshot.generation !== expectedGeneration) return false;
    this.#snapshot = structuredClone(next);
    return true;
  }
}

export class FileProcessOperationRepository implements ProcessOperationRepository {
  readonly #path: string;
  constructor(root: string) { this.#path = join(resolve(root), 'processes', 'state.json'); }
  async load(): Promise<ProcessOperationStoreSnapshot> {
    try {
      return parseSnapshot(JSON.parse(await readFile(this.#path, 'utf8')));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return emptyProcessOperationSnapshot();
      if (error instanceof SyntaxError) throw new Error(`Invalid Process Operation store JSON: ${this.#path}`, { cause: error });
      throw error;
    }
  }
  async compareAndSwap(expectedGeneration: number, next: ProcessOperationStoreSnapshot): Promise<boolean> {
    return this.#withFileLock(async () => {
      const current = await this.load();
      if (current.generation !== expectedGeneration) return false;
      await writeAtomicJson(this.#path, next);
      return true;
    });
  }

  async #withFileLock<T>(action: () => Promise<T>): Promise<T> {
    const path = `${this.#path}.lock`;
    await mkdir(dirname(path), { recursive: true });
    const deadline = Date.now() + 5_000;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    while (!handle) {
      try {
        handle = await open(path, 'wx', 0o600);
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) throw new Error('Timed out acquiring Process Operation CAS lock');
        await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      }
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
      return await action();
    } finally {
      await handle.close();
      await rm(path, { force: true });
    }
  }
}

export function emptyProcessOperationSnapshot(): ProcessOperationStoreSnapshot {
  return { schemaVersion: PROCESS_OPERATION_STORE_SCHEMA_VERSION, generation: 0, operations: [], commands: [] };
}

function parseSnapshot(value: unknown): ProcessOperationStoreSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unsupported Process Operation store record');
  const record = value as Partial<ProcessOperationStoreSnapshot>;
  if (
    record.schemaVersion !== PROCESS_OPERATION_STORE_SCHEMA_VERSION ||
    !Number.isSafeInteger(record.generation) ||
    !Array.isArray(record.operations) ||
    (record.commands !== undefined && !Array.isArray(record.commands))
  ) {
    throw new Error('Unsupported Process Operation store record');
  }
  return structuredClone({ ...record, commands: record.commands ?? [] } as ProcessOperationStoreSnapshot);
}
