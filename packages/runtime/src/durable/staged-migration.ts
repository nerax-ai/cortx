import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { normalizeSupplyState } from '@nerax-ai/plugin';
import { ARTIFACT_STORE_SCHEMA_VERSION } from '../artifacts/repository.js';
import { AGENT_PLUGIN_INVENTORY_SCHEMA_VERSION, parseAgentPluginInventory } from '../assets/agent-plugin-registry.js';
import { parseProductDomainSnapshot } from '../projects/file-repository.js';
import { isNodeError, writeAtomicJson } from './files.js';
import { serializeCheckpointFile } from './checkpoint-file.js';
import {
  preflightDurableMigrationSource,
  type DurableMigrationPreflightResult,
  type DurableSchemaId,
} from './migration-manifest.js';
import {
  parseAgentRunCheckpoint,
  parseRuntimeEventEnvelopeSnapshot,
  parseRuntimeSessionSnapshot,
  parseRuntimeSubAgentSessionSnapshot,
  serializeRuntimeEventEnvelopeSnapshot,
} from './migrations.js';

const MIGRATION_STATE_SCHEMA_VERSION = 1 as const;
const ACTIVATION_MARKER_SCHEMA_VERSION = 1 as const;

export type DurableMigrationErrorCode =
  | 'invalid_configuration'
  | 'preflight_failed'
  | 'target_conflict'
  | 'interrupted'
  | 'reference_validation_failed'
  | 'source_changed'
  | 'activation_invalid';

export class DurableMigrationError extends Error {
  readonly code: DurableMigrationErrorCode;
  readonly diagnostics: string[];

  constructor(code: DurableMigrationErrorCode, message: string, diagnostics: string[] = [], cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DurableMigrationError';
    this.code = code;
    this.diagnostics = diagnostics;
  }
}

export interface DurableMigrationRecordDiagnostic {
  path: string;
  schemaId?: DurableSchemaId;
  sourceVersion?: number;
  targetVersion?: number;
  sourceDigest: string;
  targetDigest: string;
  status: 'copied' | 'migrated';
}

export interface DurableReferenceValidation {
  valid: true;
  projects: number;
  productSessions: number;
  runtimeSessions: number;
  events: number;
  artifacts: number;
  agentPlugins: number;
  pluginDomains: number;
}

export interface DurableMigrationReport {
  schemaVersion: typeof MIGRATION_STATE_SCHEMA_VERSION;
  migrationId: string;
  status: 'activated';
  sourceRoot: string;
  targetRoot: string;
  markerPath: string;
  targetSchemaVersion: number;
  startedAt: number;
  completedAt: number;
  resumed: boolean;
  sourceTreeDigest: string;
  diagnostics: DurableMigrationRecordDiagnostic[];
  referenceValidation: DurableReferenceValidation;
}

export interface DurableRootActivationMarker {
  schemaVersion: typeof ACTIVATION_MARKER_SCHEMA_VERSION;
  migrationId: string;
  activeRoot: string;
  previousRoot: string;
  targetSchemaVersion: number;
  activatedAt: number;
  rolledBackFrom?: string;
}

export interface RunStagedDurableMigrationOptions {
  sourceRoot: string;
  targetRoot?: string;
  markerPath?: string;
  targetSchemaVersion: number;
  migrationId: string;
  now?: () => number;
  afterRecord?: (diagnostic: DurableMigrationRecordDiagnostic) => void | Promise<void>;
}

interface MigrationState {
  schemaVersion: typeof MIGRATION_STATE_SCHEMA_VERSION;
  migrationId: string;
  status: 'staging' | 'interrupted' | 'validated' | 'activated';
  sourceRoot: string;
  targetRoot: string;
  markerPath: string;
  targetSchemaVersion: number;
  sourceTreeDigest: string;
  startedAt: number;
  completedPaths: string[];
}

interface SourceRecord {
  path: string;
  bytes: Uint8Array;
  digest: string;
  schemaId?: DurableSchemaId;
  preflight?: DurableMigrationPreflightResult;
  domainId?: string;
}

interface MigratedRecord extends DurableMigrationRecordDiagnostic {
  value?: unknown;
  domainId?: string;
}

export async function runStagedDurableMigration(
  options: RunStagedDurableMigrationOptions,
): Promise<DurableMigrationReport> {
  const paths = normalizePaths(options);
  const now = options.now ?? Date.now;
  const sourceRecords = await readSourceRecords(paths.sourceRoot);
  const sourceTreeDigest = treeDigest(sourceRecords);
  const preflighted = preflightRecords(sourceRecords);
  const statePath = join(paths.targetRoot, '.migration', 'state.json');
  const reportPath = join(paths.targetRoot, '.migration', 'report.json');
  const existing = await readJsonIfExists<MigrationState>(statePath);
  const resumed = existing !== undefined;
  if (existing) {
    assertResumableState(
      existing,
      paths,
      sourceTreeDigest,
      options.migrationId,
      options.targetSchemaVersion,
    );
  }
  else await assertUnusedTarget(paths.targetRoot);

  const state: MigrationState = existing ?? {
    schemaVersion: MIGRATION_STATE_SCHEMA_VERSION,
    migrationId: options.migrationId,
    status: 'staging',
    sourceRoot: paths.sourceRoot,
    targetRoot: paths.targetRoot,
    markerPath: paths.markerPath,
    targetSchemaVersion: options.targetSchemaVersion,
    sourceTreeDigest,
    startedAt: now(),
    completedPaths: [],
  };
  state.status = 'staging';
  await writeAtomicJson(statePath, state);

  const migrated: MigratedRecord[] = [];
  try {
    for (const record of preflighted) {
      const output = migrateRecord(record);
      const targetPath = join(paths.targetRoot, ...record.path.split('/'));
      await mkdir(dirname(targetPath), { recursive: true });
      if (output.value === undefined) await copyFile(join(paths.sourceRoot, ...record.path.split('/')), targetPath);
      else await writeAtomicJson(targetPath, output.value);
      const targetBytes = new Uint8Array(await readFile(targetPath));
      const diagnostic: MigratedRecord = {
        path: record.path,
        ...(record.schemaId ? { schemaId: record.schemaId } : {}),
        ...(record.preflight ? { sourceVersion: record.preflight.sourceVersion, targetVersion: record.preflight.targetVersion } : {}),
        sourceDigest: record.digest,
        targetDigest: digest(targetBytes),
        status: output.value === undefined ? 'copied' : 'migrated',
        ...(output.value === undefined ? {} : { value: output.value }),
        ...(record.domainId ? { domainId: record.domainId } : {}),
      };
      migrated.push(diagnostic);
      if (!state.completedPaths.includes(record.path)) state.completedPaths.push(record.path);
      await writeAtomicJson(statePath, state);
      await options.afterRecord?.(diagnostic);
    }
  } catch (error) {
    state.status = 'interrupted';
    await writeAtomicJson(statePath, state);
    if (error instanceof DurableMigrationError) throw error;
    throw new DurableMigrationError('interrupted', 'Durable migration was interrupted before activation', [], error);
  }

  const validation = validateReferences(migrated);
  state.status = 'validated';
  await writeAtomicJson(statePath, state);

  const sourceAfter = await readSourceRecords(paths.sourceRoot);
  if (treeDigest(sourceAfter) !== sourceTreeDigest) {
    throw new DurableMigrationError(
      'source_changed',
      'The durable source changed during migration; activation was not attempted',
    );
  }

  const completedAt = now();
  const report: DurableMigrationReport = {
    schemaVersion: MIGRATION_STATE_SCHEMA_VERSION,
    migrationId: options.migrationId,
    status: 'activated',
    sourceRoot: paths.sourceRoot,
    targetRoot: paths.targetRoot,
    markerPath: paths.markerPath,
    targetSchemaVersion: options.targetSchemaVersion,
    startedAt: state.startedAt,
    completedAt,
    resumed,
    sourceTreeDigest,
    diagnostics: migrated.map(({ value: _value, domainId: _domainId, ...item }) => item),
    referenceValidation: validation,
  };
  await writeAtomicJson(reportPath, report);
  await writeAtomicJson(paths.markerPath, {
    schemaVersion: ACTIVATION_MARKER_SCHEMA_VERSION,
    migrationId: options.migrationId,
    activeRoot: paths.targetRoot,
    previousRoot: paths.sourceRoot,
    targetSchemaVersion: options.targetSchemaVersion,
    activatedAt: completedAt,
  } satisfies DurableRootActivationMarker);
  state.status = 'activated';
  await writeAtomicJson(statePath, state);
  return report;
}

export async function readDurableRootActivation(markerPath: string): Promise<DurableRootActivationMarker | undefined> {
  const marker = await readJsonIfExists<DurableRootActivationMarker>(resolve(markerPath));
  if (!marker) return undefined;
  if (
    marker.schemaVersion !== ACTIVATION_MARKER_SCHEMA_VERSION ||
    typeof marker.migrationId !== 'string' ||
    !isAbsolute(marker.activeRoot) ||
    !isAbsolute(marker.previousRoot) ||
    !Number.isSafeInteger(marker.targetSchemaVersion) ||
    typeof marker.activatedAt !== 'number'
  ) {
    throw new DurableMigrationError('activation_invalid', 'Durable-root activation marker is invalid');
  }
  return marker;
}

export async function resolveActiveDurableRoot(sourceRoot: string, markerPath?: string): Promise<string> {
  const normalizedSource = resolve(sourceRoot);
  const marker = await readDurableRootActivation(markerPath ?? defaultActivationMarkerPath(normalizedSource));
  if (!marker) return normalizedSource;
  if (marker.activeRoot !== normalizedSource && marker.previousRoot !== normalizedSource) {
    throw new DurableMigrationError(
      'activation_invalid',
      'Durable-root activation marker does not belong to the configured source root',
    );
  }
  try {
    await access(marker.activeRoot);
  } catch (error) {
    throw new DurableMigrationError(
      'activation_invalid',
      `Activated durable root is unavailable: ${marker.activeRoot}`,
      [],
      error,
    );
  }
  return marker.activeRoot;
}

export async function rollbackStagedDurableMigration(options: {
  markerPath: string;
  migrationId: string;
  now?: () => number;
}): Promise<DurableRootActivationMarker> {
  const markerPath = resolve(options.markerPath);
  const current = await readDurableRootActivation(markerPath);
  if (!current || current.migrationId !== options.migrationId) {
    throw new DurableMigrationError('activation_invalid', 'The requested durable migration is not active');
  }
  const rolledBack: DurableRootActivationMarker = {
    ...current,
    activeRoot: current.previousRoot,
    previousRoot: current.activeRoot,
    activatedAt: (options.now ?? Date.now)(),
    rolledBackFrom: current.activeRoot,
  };
  await writeAtomicJson(markerPath, rolledBack);
  return rolledBack;
}

function normalizePaths(options: RunStagedDurableMigrationOptions) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(options.migrationId) || /^\.*$/.test(options.migrationId)) {
    throw new DurableMigrationError('invalid_configuration', 'migrationId must be a safe stable identifier');
  }
  if (!Number.isSafeInteger(options.targetSchemaVersion) || options.targetSchemaVersion < 1) {
    throw new DurableMigrationError('invalid_configuration', 'targetSchemaVersion must be a positive integer');
  }
  const sourceRoot = resolve(options.sourceRoot);
  const targetRoot = resolve(options.targetRoot ?? `${sourceRoot}.schema-v${options.targetSchemaVersion}`);
  const markerPath = resolve(options.markerPath ?? defaultActivationMarkerPath(sourceRoot));
  if (sourceRoot === targetRoot || dirname(sourceRoot) !== dirname(targetRoot)) {
    throw new DurableMigrationError('invalid_configuration', 'The migration target must be a versioned sibling of the source root');
  }
  if (inside(markerPath, sourceRoot) || inside(markerPath, targetRoot)) {
    throw new DurableMigrationError('invalid_configuration', 'The activation marker must be outside both durable roots');
  }
  return { sourceRoot, targetRoot, markerPath };
}

function defaultActivationMarkerPath(sourceRoot: string): string {
  const rootName = basename(sourceRoot).replace(/^\.+/, '') || 'durable-root';
  return join(dirname(sourceRoot), `.${rootName}.active-schema.json`);
}

async function readSourceRecords(root: string): Promise<SourceRecord[]> {
  const paths = await listFiles(root);
  return Promise.all(paths.map(async (path) => {
    const bytes = new Uint8Array(await readFile(join(root, ...path.split('/'))));
    const classification = classify(path);
    return { path, bytes, digest: digest(bytes), ...classification };
  }));
}

async function listFiles(root: string, prefix = ''): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(root, ...prefix.split('/').filter(Boolean)), { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      throw new DurableMigrationError('invalid_configuration', `Durable source root does not exist: ${root}`);
    }
    throw error;
  }
  const paths: string[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      throw new DurableMigrationError('preflight_failed', `Durable source contains a symbolic link: ${path}`);
    }
    if (entry.isDirectory()) paths.push(...await listFiles(root, path));
    else if (entry.isFile() && entry.name !== '.runtime-owner.lock') paths.push(path);
  }
  return paths;
}

function classify(path: string): { schemaId?: DurableSchemaId; domainId?: string } {
  if (/^(?:runtime\/)?checkpoints\/[^/]+\.json$/.test(path)) return { schemaId: 'agent-run-checkpoint' };
  if (path === 'artifacts/state.json') return { schemaId: 'artifact-store' };
  if (/^plugin-domains\/[^/]+\/secrets\/secrets\.json$/.test(path)) return { schemaId: 'plugin-secret-state' };
  const supply = /^plugin-domains\/([^/]+)\/desired-state\/[^/]+\.json$/.exec(path);
  if (supply) return { schemaId: 'plugin-supply-state', domainId: supply[1] };
  if (path === 'product-domain/state.json') return { schemaId: 'product-domain-state' };
  if (/^(?:runtime\/)?events\/[^/]+\/[^/]+\.json$/.test(path)) return { schemaId: 'runtime-event-envelope' };
  if (/^(?:runtime\/)?sessions\/[^/]+\.json$/.test(path)) return { schemaId: 'runtime-session-snapshot' };
  if (/^(?:runtime\/)?sub-agents\/[^/]+\/[^/]+\.json$/.test(path)) return { schemaId: 'runtime-sub-agent-session-snapshot' };
  if (['agent-plugins/registry.json', 'skill-packs.json', 'skill-packs/registry.json'].includes(path)) return { schemaId: 'agent-plugin-inventory' };
  return {};
}

function preflightRecords(records: SourceRecord[]): SourceRecord[] {
  const diagnostics: string[] = [];
  const result = records.map((record) => {
    if (!record.schemaId) return record;
    try {
      return { ...record, preflight: preflightDurableMigrationSource({ schemaId: record.schemaId, sourceBytes: record.bytes }) };
    } catch (error) {
      diagnostics.push(`${record.path}: ${error instanceof Error ? error.message : String(error)}`);
      return record;
    }
  });
  if (diagnostics.length) {
    throw new DurableMigrationError('preflight_failed', 'One or more durable records failed migration preflight', diagnostics);
  }
  return result;
}

function migrateRecord(record: SourceRecord): { value?: unknown } {
  if (!record.schemaId) return {};
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes)) as unknown;
  switch (record.schemaId) {
    case 'agent-run-checkpoint': {
      const checkpoint = parseAgentRunCheckpoint(value);
      return parsed(record, checkpoint && serializeCheckpointFile(checkpoint));
    }
    case 'artifact-store': return parsed(record, normalizeArtifactStore(value));
    case 'plugin-secret-state': return { value };
    case 'plugin-supply-state': return { value: normalizeSupplyState(value, record.domainId ?? '') };
    case 'product-domain-state': {
      try { return parsed(record, parseProductDomainSnapshot(value, record.path)); }
      catch (error) {
        throw new DurableMigrationError('preflight_failed', `Invalid Product record: ${record.path}`, [error instanceof Error ? error.message : String(error)], error);
      }
    }
    case 'runtime-event-envelope': {
      const event = parseRuntimeEventEnvelopeSnapshot(value);
      return parsed(record, event && serializeRuntimeEventEnvelopeSnapshot(event));
    }
    case 'runtime-session-snapshot': return parsed(record, normalizeRuntimeSession(parseRuntimeSessionSnapshot(value)));
    case 'runtime-sub-agent-session-snapshot': return parsed(record, parseRuntimeSubAgentSessionSnapshot(value));
    case 'agent-plugin-inventory': return { value: { schemaVersion: AGENT_PLUGIN_INVENTORY_SCHEMA_VERSION, plugins: parseAgentPluginInventory(value) } };
  }
}

function parsed(record: SourceRecord, value: unknown) {
  if (value === undefined) {
    throw new DurableMigrationError('preflight_failed', `Durable record could not be normalized: ${record.path}`);
  }
  return { value };
}

function normalizeRuntimeSession(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const metadata = isRecord(value.metadata) ? value.metadata : undefined;
  if (!metadata || metadata.taskId === undefined) return value;
  const { taskId: _legacyTaskId, ...currentMetadata } = metadata;
  return { ...value, metadata: currentMetadata };
}

function normalizeArtifactStore(value: unknown): unknown {
  if (!isRecord(value) || value.schemaVersion !== ARTIFACT_STORE_SCHEMA_VERSION || !Array.isArray(value.artifacts)) {
    return undefined;
  }
  const artifacts = value.artifacts.map((record) => {
    if (!isRecord(record) || !isRecord(record.artifact)) return record;
    const artifact = record.artifact;
    const source = isRecord(artifact.source) ? artifact.source : {};
    const sessionId = typeof artifact.sessionId === 'string'
      ? artifact.sessionId
      : typeof source.sessionId === 'string' ? source.sessionId : undefined;
    if (!sessionId) return record;
    const { taskId: _legacyArtifactTaskId, ...currentArtifact } = artifact;
    const { taskId: _legacySourceTaskId, ...currentSource } = source;
    return {
      ...record,
      artifact: { ...currentArtifact, sessionId, source: { ...currentSource, projectId: artifact.projectId, sessionId } },
    };
  });
  return { ...value, artifacts };
}

function validateReferences(records: MigratedRecord[]): DurableReferenceValidation {
  const issues: string[] = [];
  const product = records.find((record) => record.schemaId === 'product-domain-state')?.value;
  const artifactStore = records.find((record) => record.schemaId === 'artifact-store')?.value;
  const pluginRegistry = (records.find((record) => record.path === 'agent-plugins/registry.json')
    ?? records.find((record) => record.path === 'skill-packs/registry.json')
    ?? records.find((record) => record.path === 'skill-packs.json'))?.value;
  const projects = isRecord(product) && Array.isArray(product.projects) ? product.projects.filter(isRecord) : [];
  const productSessions = isRecord(product) && Array.isArray(product.sessions) ? product.sessions.filter(isRecord) : [];
  const runtimeSessions = records.filter((record) => record.schemaId === 'runtime-session-snapshot' && isRecord(record.value)).map((record) => record.value as Record<string, unknown>);
  const events = records.filter((record) => record.schemaId === 'runtime-event-envelope' && isRecord(record.value)).map((record) => record.value as Record<string, unknown>);
  const subAgents = records.filter((record) => record.schemaId === 'runtime-sub-agent-session-snapshot' && isRecord(record.value)).map((record) => record.value as Record<string, unknown>);
  const artifactRecords = isRecord(artifactStore) && Array.isArray(artifactStore.artifacts) ? artifactStore.artifacts.filter(isRecord) : [];
  const plugins = isRecord(pluginRegistry) && Array.isArray(pluginRegistry.plugins) ? pluginRegistry.plugins.filter(isRecord) : [];
  const pluginDomains = new Set(records.filter((record) => record.schemaId === 'plugin-supply-state' && record.domainId).map((record) => record.domainId!));
  const projectIds = ids(projects, 'projectId', issues, 'Project');
  const productSessionIds = ids(productSessions, 'sessionId', issues, 'Product Session');
  const runtimeSessionIds = ids(runtimeSessions, 'id', issues, 'Runtime Session');

  for (const session of productSessions) {
    const sessionId = string(session.sessionId);
    requireReference(issues, projectIds, session.projectId, `Product Session ${sessionId} projectId`);
    requireReference(issues, runtimeSessionIds, session.sessionId, `Product Session ${sessionId} runtime identity`);
    if (isRecord(session.lineage)) {
      for (const key of ['parentSessionId', 'duplicatedFromSessionId', 'forkedFromSessionId']) {
        if (session.lineage[key] !== undefined) requireReference(issues, productSessionIds, session.lineage[key], `Product Session ${sessionId} lineage.${key}`);
      }
    }
  }
  for (const session of runtimeSessions) {
    const sessionId = string(session.id);
    if (isRecord(session.metadata)) {
      if (session.metadata.projectId !== undefined) requireReference(issues, projectIds, session.metadata.projectId, `Session ${sessionId} metadata.projectId`);
    }
  }
  for (const event of events) requireReference(issues, runtimeSessionIds, event.sessionId, `Event ${String(event.sequence)} sessionId`);
  for (const child of subAgents) requireReference(issues, runtimeSessionIds, child.parentSessionId, `Sub-agent ${String(child.toolCallId)} parentSessionId`);
  for (const record of artifactRecords) {
    const artifact = isRecord(record.artifact) ? record.artifact : undefined;
    if (!artifact) { issues.push('Artifact record has no artifact payload'); continue; }
    const artifactId = string(artifact.artifactId);
    requireReference(issues, projectIds, artifact.projectId, `Artifact ${artifactId} projectId`);
    requireReference(issues, productSessionIds, artifact.sessionId, `Artifact ${artifactId} sessionId`);
    if (isRecord(artifact.source)) {
      if (artifact.source.projectId !== artifact.projectId) issues.push(`Artifact ${artifactId} source.projectId does not match artifact.projectId`);
      if (artifact.source.sessionId !== artifact.sessionId) issues.push(`Artifact ${artifactId} source.sessionId does not match artifact.sessionId`);
      if (artifact.source.sessionId !== undefined) requireReference(issues, runtimeSessionIds, artifact.source.sessionId, `Artifact ${artifactId} source.sessionId`);
    }
  }
  if (pluginDomains.size) {
    const runtimeDomains = new Set(projects.map((project) => string(project.runtimeDomainId)).filter(Boolean));
    for (const domain of pluginDomains) if (!runtimeDomains.has(domain)) issues.push(`Plugin runtime domain has no Project owner: ${domain}`);
  }
  if (issues.length) {
    throw new DurableMigrationError('reference_validation_failed', 'Migrated durable references are invalid', issues.sort());
  }
  return {
    valid: true,
    projects: projects.length,
    productSessions: productSessions.length,
    runtimeSessions: runtimeSessions.length,
    events: events.length,
    artifacts: artifactRecords.length,
    agentPlugins: plugins.length,
    pluginDomains: pluginDomains.size,
  };
}

function ids(records: Record<string, unknown>[], field: string, issues: string[], label: string): Set<string> {
  const result = new Set<string>();
  for (const record of records) {
    const id = string(record[field]);
    if (!id) issues.push(`${label} is missing ${field}`);
    else if (result.has(id)) issues.push(`Duplicate ${label} ${field}: ${id}`);
    else result.add(id);
  }
  return result;
}

function requireReference(issues: string[], ids: Set<string>, value: unknown, label: string): void {
  if (typeof value !== 'string' || !ids.has(value)) issues.push(`${label} references missing resource: ${String(value)}`);
}

async function assertUnusedTarget(targetRoot: string): Promise<void> {
  try {
    const entries = await readdir(targetRoot);
    if (entries.length) throw new DurableMigrationError('target_conflict', `Migration target is not empty: ${targetRoot}`);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return;
    throw error;
  }
}

function assertResumableState(
  state: MigrationState,
  paths: { sourceRoot: string; targetRoot: string; markerPath: string },
  sourceTreeDigest: string,
  migrationId: string,
  targetSchemaVersion: number,
): void {
  if (
    state.schemaVersion !== MIGRATION_STATE_SCHEMA_VERSION ||
    state.migrationId !== migrationId ||
    state.sourceRoot !== paths.sourceRoot ||
    state.targetRoot !== paths.targetRoot ||
    state.markerPath !== paths.markerPath ||
    state.targetSchemaVersion !== targetSchemaVersion ||
    state.sourceTreeDigest !== sourceTreeDigest
  ) {
    throw new DurableMigrationError('target_conflict', 'Existing migration state does not match this source and target');
  }
}

async function readJsonIfExists<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function treeDigest(records: SourceRecord[]): string {
  const hash = createHash('sha256');
  for (const record of records) hash.update(record.path).update('\0').update(record.bytes).update('\0');
  return `sha256:${hash.digest('hex')}`;
}

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function inside(path: string, root: string): boolean {
  const child = relative(root, path);
  return child === '' || (!child.startsWith(`..${sep}`) && child !== '..' && !isAbsolute(child));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
