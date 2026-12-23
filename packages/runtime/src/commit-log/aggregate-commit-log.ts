import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RuntimeError } from '../errors.js';

export const AGGREGATE_COMMIT_LOG_SCHEMA_VERSION = 2 as const;

export type AggregateType =
  | 'project'
  | 'project-session'
  | 'session'
  | 'run'
  | 'operation'
  | 'automation'
  | 'administration'
  | (string & {});

export interface AggregateCommitInput {
  commitId: string;
  aggregateType: AggregateType;
  aggregateId: string;
  aggregateRevision?: number;
  /** Session facts use their durable Session sequence instead of an unrelated aggregate revision. */
  sessionSequence?: number;
  factType: string;
  principalId?: string;
  committedAt?: number;
  payload: unknown;
}

export interface AggregateCommitRecord extends Omit<AggregateCommitInput, 'committedAt'> {
  globalCommitCursor: string;
  committedAt: number;
}

interface StoredAggregateCommitRecord extends AggregateCommitRecord {
  position: number;
  fingerprint: string;
}

interface AggregateCommitReceipt {
  commitId: string;
  fingerprint: string;
  position: number;
  committedAt: number;
}

export interface AggregateCommitLogSnapshot {
  schemaVersion: typeof AGGREGATE_COMMIT_LOG_SCHEMA_VERSION;
  generation: string;
  nextPosition: number;
  records: StoredAggregateCommitRecord[];
  receipts: AggregateCommitReceipt[];
  aggregateRevisions: Record<string, number>;
}

export interface AggregateCommitLogRepository {
  load(): AggregateCommitLogSnapshot | undefined;
  save(snapshot: AggregateCommitLogSnapshot): void;
  /** Return false without writing to request an atomic full checkpoint instead. */
  append?(record: StoredAggregateCommitRecord, limit: number): boolean;
}

export interface AggregateCommitLogOptions {
  maxRecords?: number;
  now?: () => number;
}

export interface AggregateCommitBaseline {
  cursor: string;
}

type AggregateCommitSubscriber = (record: AggregateCommitRecord) => void;

const DEFAULT_MAX_RECORDS = 10_000;

/**
 * One process-local commit boundary for all Runtime-owned aggregates.
 *
 * The repository snapshot makes the opaque generation/cursor and replay window
 * durable. Mutation owners still persist their authoritative aggregate before
 * appending the outbox fact; a stable commitId makes repair after a lost
 * response or append retry idempotent.
 */
export class AggregateCommitLog {
  readonly #repository: AggregateCommitLogRepository;
  readonly #maxRecords: number;
  readonly #now: () => number;
  readonly #subscribers = new Set<AggregateCommitSubscriber>();
  #snapshot: AggregateCommitLogSnapshot;
  readonly #byId = new Map<string, AggregateCommitReceipt>();

  constructor(repository: AggregateCommitLogRepository = new MemoryAggregateCommitLogRepository(), options: AggregateCommitLogOptions = {}) {
    this.#repository = repository;
    this.#maxRecords = positiveLimit(options.maxRecords ?? DEFAULT_MAX_RECORDS, 'maxRecords');
    this.#now = options.now ?? Date.now;
    this.#snapshot = repository.load() ?? emptySnapshot();
    validateSnapshot(this.#snapshot);
    for (const receipt of this.#snapshot.receipts) this.#byId.set(receipt.commitId, receipt);
  }

  initialCursor(): string {
    return this.#cursor(0);
  }

  currentCursor(): string {
    return this.#cursor(this.#snapshot.nextPosition);
  }

  baseline(): AggregateCommitBaseline {
    return { cursor: this.currentCursor() };
  }

  records(): AggregateCommitRecord[] {
    return this.#snapshot.records.map(publicRecord);
  }

  commit(input: AggregateCommitInput): AggregateCommitRecord {
    const normalized = normalizeInput(input, this.#now);
    const fingerprint = commitFingerprint(normalized);
    const receipt = this.#byId.get(normalized.commitId);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) {
        throw new RuntimeError('conflict', 'Aggregate commit id was already used with a different fact', {
          commitId: normalized.commitId,
          aggregateType: normalized.aggregateType,
          aggregateId: normalized.aggregateId,
        });
      }
      // The fingerprint covers every field except the original timestamp and
      // cursor. The caller already supplied the verified payload; do not retain
      // another complete copy of every expired fact for idempotency.
      return { ...normalized, committedAt: receipt.committedAt, globalCommitCursor: this.#cursor(receipt.position) };
    }

    const aggregateKey = `${normalized.aggregateType}\u0000${normalized.aggregateId}`;
    if (normalized.aggregateRevision !== undefined) {
      const currentRevision = this.#snapshot.aggregateRevisions[aggregateKey] ?? 0;
      if (normalized.aggregateRevision <= currentRevision) {
        throw new RuntimeError('conflict', 'Aggregate revision did not advance', {
          aggregateType: normalized.aggregateType,
          aggregateId: normalized.aggregateId,
          currentRevision,
          requestedRevision: normalized.aggregateRevision,
        });
      }
    }

    const position = this.#snapshot.nextPosition + 1;
    const stored: StoredAggregateCommitRecord = {
      ...normalized,
      position,
      fingerprint,
      globalCommitCursor: this.#cursor(position),
    };
    if (this.#repository.append?.(stored, this.#maxRecords)) {
      applyRecord(this.#snapshot, stored, this.#maxRecords);
    } else {
      // Custom snapshot-only repositories retain save-before-publish semantics.
      const next = { ...this.#snapshot, records: [...this.#snapshot.records], receipts: [...this.#snapshot.receipts],
        aggregateRevisions: { ...this.#snapshot.aggregateRevisions } };
      applyRecord(next, stored, this.#maxRecords);
      this.#repository.save(next);
      this.#snapshot = next;
    }
    this.#byId.set(stored.commitId, this.#snapshot.receipts.at(-1)!);
    const committed = publicRecord(stored);
    for (const subscriber of this.#subscribers) safeNotify(subscriber, committed);
    return committed;
  }

  changesAfter(cursor: string): AggregateCommitRecord[] {
    const position = this.#position(cursor);
    return this.#snapshot.records
      .filter((record) => record.position > position)
      .map(publicRecord);
  }

  subscribe(cursor: string, callback: AggregateCommitSubscriber): () => void {
    const pending = this.changesAfter(cursor);
    let replaying = true;
    const buffered: AggregateCommitRecord[] = [];
    const subscriber: AggregateCommitSubscriber = (record) => {
      if (replaying) buffered.push(record);
      else safeNotify(callback, record);
    };
    this.#subscribers.add(subscriber);
    for (const record of pending) safeNotify(callback, record);
    replaying = false;
    for (const record of buffered) safeNotify(callback, record);
    return () => this.#subscribers.delete(subscriber);
  }

  #cursor(position: number): string {
    return `global-commit:${this.#snapshot.generation}:${position}`;
  }

  #position(cursor: string): number {
    const prefix = `global-commit:${this.#snapshot.generation}:`;
    if (!cursor.startsWith(prefix)) {
      throw new RuntimeError('invalid_request', 'Global commit cursor belongs to another generation', {
        cursor,
        resetRequired: true,
        currentCursor: this.currentCursor(),
      });
    }
    const position = Number(cursor.slice(prefix.length));
    if (!Number.isSafeInteger(position) || position < 0 || position > this.#snapshot.nextPosition) {
      throw new RuntimeError('invalid_request', 'Global commit cursor is invalid', {
        cursor,
        resetRequired: true,
        currentCursor: this.currentCursor(),
      });
    }
    const oldestPosition = this.#snapshot.records[0]?.position ?? this.#snapshot.nextPosition + 1;
    if (position < oldestPosition - 1) {
      throw new RuntimeError('invalid_request', 'Global commit cursor expired; fetch a new baseline', {
        cursor,
        resetRequired: true,
        currentCursor: this.currentCursor(),
        oldestCursor: this.#cursor(Math.max(0, oldestPosition - 1)),
      });
    }
    return position;
  }
}

function applyRecord(snapshot: AggregateCommitLogSnapshot, record: StoredAggregateCommitRecord, limit: number): void {
  const { commitId, fingerprint, position, committedAt, aggregateType, aggregateId, aggregateRevision } = record;
  if (position !== snapshot.nextPosition + 1 || record.globalCommitCursor !== `global-commit:${snapshot.generation}:${position}`) {
    throw new Error('Non-contiguous aggregate commit journal');
  }
  snapshot.records.push(record);
  if (snapshot.records.length > limit) snapshot.records.splice(0, snapshot.records.length - limit);
  snapshot.receipts.push({ commitId, fingerprint, position, committedAt });
  if (aggregateRevision !== undefined) snapshot.aggregateRevisions[`${aggregateType}\u0000${aggregateId}`] = aggregateRevision;
  snapshot.nextPosition = position;
}

export class MemoryAggregateCommitLogRepository implements AggregateCommitLogRepository {
  #snapshot?: AggregateCommitLogSnapshot;

  load(): AggregateCommitLogSnapshot | undefined {
    return this.#snapshot ? structuredClone(this.#snapshot) : undefined;
  }

  save(snapshot: AggregateCommitLogSnapshot): void {
    this.#snapshot = structuredClone(snapshot);
  }

  append(record: StoredAggregateCommitRecord, limit: number): boolean {
    if (!this.#snapshot) return false;
    applyRecord(this.#snapshot, structuredClone(record), limit);
    return true;
  }
}

/** Single-writer journal. A checkpoint is installed before the covered journal
 * is retired, so interruption at either boundary leaves a recoverable prefix. */
export class FileAggregateCommitLogRepository implements AggregateCommitLogRepository {
  readonly #path: string;
  readonly #journal: string;
  #checkpoint = 0;
  #bytes = 0;
  #needsReload = false;

  constructor(root: string) {
    this.#path = join(resolve(root), 'commit-log', 'state.json');
    this.#journal = join(dirname(this.#path), 'events.ndjson');
  }

  load(): AggregateCommitLogSnapshot | undefined {
    let contents: string;
    try { contents = readFileSync(this.#path, 'utf8'); }
    catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
    let snapshot: AggregateCommitLogSnapshot;
    try { snapshot = JSON.parse(contents); }
    catch (error) { throw new Error(`Invalid aggregate commit log JSON: ${this.#path}`, { cause: error }); }
    const legacy = Number(snapshot.schemaVersion) === 1;
    validateSnapshot(snapshot);
    // Upgrade before the first append so legacy readers cannot ignore new facts.
    this.#checkpoint = legacy ? 0 : snapshot.nextPosition;
    let bytes: Buffer;
    try { bytes = readFileSync(this.#journal); }
    catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
      bytes = Buffer.alloc(0);
    }
    // Newline is the commit boundary. Never silently skip a damaged complete entry.
    const end = bytes.lastIndexOf(10) + 1;
    for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
      if (!line) continue;
      const hash = line.slice(0, 64), data = line.slice(65);
      if (line[64] !== ' ' || digest(data) !== hash) throw new Error('Corrupt aggregate commit journal');
      const { record, limit } = JSON.parse(data) as { record: StoredAggregateCommitRecord; limit: number };
      if (record.position > this.#checkpoint) applyRecord(snapshot, record, positiveLimit(limit, 'maxRecords'));
    }
    if (end < bytes.length) truncateSync(this.#journal, end);
    this.#bytes = end;
    this.#needsReload = false;
    return snapshot;
  }

  append(record: StoredAggregateCommitRecord, limit: number): boolean {
    if (this.#needsReload) throw new Error('Reload aggregate commit log after failed journal write');
    if (!this.#checkpoint || record.position - this.#checkpoint >= Math.max(256, this.#checkpoint / 4)
      || this.#bytes >= 8 * 1024 * 1024) return false;
    const data = JSON.stringify({ record, limit });
    const line = `${digest(data)} ${data}\n`;
    this.#needsReload = true;
    writeSynced(this.#journal, line, 'a');
    this.#bytes += Buffer.byteLength(line);
    this.#needsReload = false;
    return true;
  }

  save(snapshot: AggregateCommitLogSnapshot): void {
    mkdirSync(dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
    writeSynced(temporary, JSON.stringify(snapshot), 'wx');
    renameSync(temporary, this.#path);
    // Do not trim the old prefix until the replacement name is durable.
    if (process.platform !== 'win32') {
      const dir = openSync(dirname(this.#path), 'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
    this.#checkpoint = snapshot.nextPosition;
    // If cleanup fails, load ignores the already checkpointed prefix.
    if (process.platform !== 'win32') {
      try { truncateSync(this.#journal, 0); this.#bytes = 0; } catch { /* retained until next checkpoint */ }
    }
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function writeSynced(path: string, data: string, flags: 'a' | 'wx'): void {
  const fd = openSync(path, flags, 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

function emptySnapshot(): AggregateCommitLogSnapshot {
  return {
    schemaVersion: AGGREGATE_COMMIT_LOG_SCHEMA_VERSION,
    generation: randomUUID(),
    nextPosition: 0,
    records: [],
    receipts: [],
    aggregateRevisions: {},
  };
}

function validateSnapshot(snapshot: AggregateCommitLogSnapshot): void {
  if (Number(snapshot.schemaVersion) === 1 && Array.isArray(snapshot.receipts)) {
    const legacy = snapshot.receipts as unknown as Array<{ commitId: string; fingerprint: string; record: StoredAggregateCommitRecord }>;
    snapshot.receipts = legacy.map(({ commitId, fingerprint, record }) => ({
      commitId, fingerprint, position: record.position, committedAt: record.committedAt,
    }));
    snapshot.schemaVersion = AGGREGATE_COMMIT_LOG_SCHEMA_VERSION;
  }
  if (
    snapshot.schemaVersion !== AGGREGATE_COMMIT_LOG_SCHEMA_VERSION ||
    typeof snapshot.generation !== 'string' ||
    !snapshot.generation ||
    !Number.isSafeInteger(snapshot.nextPosition) ||
    snapshot.nextPosition < 0 ||
    !Array.isArray(snapshot.records) ||
    !Array.isArray(snapshot.receipts) ||
    !snapshot.aggregateRevisions ||
    typeof snapshot.aggregateRevisions !== 'object'
  ) {
    throw new Error('Unsupported or invalid aggregate commit log snapshot');
  }
}

function normalizeInput(input: AggregateCommitInput, now: () => number): Omit<AggregateCommitRecord, 'globalCommitCursor'> {
  const commitId = requiredText(input.commitId, 'commitId');
  const aggregateType = requiredText(input.aggregateType, 'aggregateType') as AggregateType;
  const aggregateId = requiredText(input.aggregateId, 'aggregateId');
  const factType = requiredText(input.factType, 'factType');
  if (input.aggregateRevision !== undefined && (!Number.isSafeInteger(input.aggregateRevision) || input.aggregateRevision <= 0)) {
    throw new Error('aggregateRevision must be a positive integer');
  }
  if (input.sessionSequence !== undefined && (!Number.isSafeInteger(input.sessionSequence) || input.sessionSequence < 0)) {
    throw new Error('sessionSequence must be a non-negative integer');
  }
  if (aggregateType === 'session' && input.sessionSequence === undefined) {
    throw new Error('Session aggregate facts require sessionSequence');
  }
  if (aggregateType !== 'session' && input.aggregateRevision === undefined) {
    throw new Error('Non-Session aggregate facts require aggregateRevision');
  }
  return {
    commitId,
    aggregateType,
    aggregateId,
    ...(input.aggregateRevision === undefined ? {} : { aggregateRevision: input.aggregateRevision }),
    ...(input.sessionSequence === undefined ? {} : { sessionSequence: input.sessionSequence }),
    factType,
    ...(input.principalId === undefined ? {} : { principalId: requiredText(input.principalId, 'principalId') }),
    committedAt: input.committedAt ?? now(),
    payload: structuredClone(input.payload),
  };
}

function commitFingerprint(input: Omit<AggregateCommitRecord, 'globalCommitCursor'>): string {
  return createHash('sha256')
    .update(stableJson({ ...input, committedAt: undefined }))
    .digest('hex');
}

function publicRecord(record: StoredAggregateCommitRecord): AggregateCommitRecord {
  const { position: _position, fingerprint: _fingerprint, ...visible } = record;
  return structuredClone(visible);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function safeNotify(callback: AggregateCommitSubscriber, record: AggregateCommitRecord): void {
  try {
    callback(structuredClone(record));
  } catch {
    // A projection consumer cannot break the authoritative commit boundary.
  }
}

function requiredText(value: string, field: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`${field} is required`);
  return text;
}

function positiveLimit(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${field} must be a positive integer`);
  return value;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
