import { HookError } from './hook-protocol.js';
import type { AgentPluginResource, PluginHookResource } from './agent-plugin.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { AgentPluginChange } from '@cortx-ai/sdk';
import { RuntimeError } from '../errors.js';
import { resolveAgentPlugin, type AgentPlugin } from './agent-plugin.js';
import { legacyPluginInventoryPaths, readLegacyPluginRecords } from './legacy-plugin-data.js';
import { identifier } from './plugin-markdown.js';
import { acquirePluginSource, installedFingerprint, snapshotFiles, validateGitSource, type PluginSource, type SourceOptions } from './plugin-snapshot.js';
import { atomicInventoryWrite, contentRoot, inventoryTransaction, ownedContent } from './plugin-inventory-files.js';

/** Inventory only; manifests remain owned by the single resource parser. */
export interface InstalledAgentPluginRecord {
  id: string;
  name: string;
  version?: string;
  description?: string;
  sourcePath: string;
  source?: PluginSource;
  contentKey?: string;
  fingerprint?: string;
  enabled?: boolean;
  selection?: string[];
  trust?: { fingerprint: string; grantedAt: number; principalId?: string };
  installedAt: number;
  updatedAt?: number;
  creatorPrincipalId?: string;
  metadata?: Record<string, unknown>;
}
export type InstalledAgentPlugin = InstalledAgentPluginRecord & (
  | { status: 'available'; plugin: AgentPlugin }
  | { status: 'unavailable'; diagnostic: { code: 'plugin_unavailable'; message: string } }
);
export interface PluginManagementOptions { registryPath: string; id: string; creatorPrincipalId?: string; isAdmin?: boolean }
export interface InstallAgentPluginOptions extends SourceOptions {
  registryPath: string;
  sourcePath?: string;
  source?: PluginSource;
  id?: string;
  installedAt?: number;
  creatorPrincipalId?: string;
  isAdmin?: boolean;
}
export interface AgentPluginReferenceOptions { registryPath?: string; requireInstalled?: boolean }
export const AGENT_PLUGIN_INVENTORY_SCHEMA_VERSION = 3 as const;
const inventoryObservers = new Map<string, Set<(records: readonly InstalledAgentPluginRecord[]) => void>>();
/** Same-process commit notification only. Execution still revalidates inside inventoryTransaction. */
export async function observeAgentPluginInventory(path: string, observer: (records: readonly InstalledAgentPluginRecord[]) => void): Promise<() => void> {
  const key = await realpath(path);
  const observers = inventoryObservers.get(key) ?? new Set();
  inventoryObservers.set(key, observers);
  observers.add(observer);
  return () => { observers.delete(observer); if (!observers.size) inventoryObservers.delete(key); };
}
export function agentPluginRegistryPath(storageRoot: string): string { return resolve(storageRoot, 'agent-plugins', 'registry.json'); }
function assertOwner(record: InstalledAgentPluginRecord, actor: Pick<PluginManagementOptions, 'creatorPrincipalId' | 'isAdmin'>): void {
  if (!actor.isAdmin && record.creatorPrincipalId !== actor.creatorPrincipalId)
    throw new RuntimeError('permission_denied', 'Plugin management is limited to the immutable creator or an administrator');
}
function requireRecord(records: InstalledAgentPluginRecord[], id: string): InstalledAgentPluginRecord {
  const record = records.find((item) => item.id === id);
  if (!record) throw new RuntimeError('invalid_request', 'Plugin is not installed');
  return record;
}
export async function installAgentPlugin(options: InstallAgentPluginOptions): Promise<InstalledAgentPluginRecord & { status: 'available'; plugin: AgentPlugin }> {
  const source = options.source ?? (options.sourcePath ? { kind: 'local' as const, path: options.sourcePath } : undefined);
  if (!source) throw new RuntimeError('invalid_request', 'Plugin source is required');
  return inventoryTransaction(options.registryPath, async (path) => publishSnapshot(path, await readRegistry(path), source, options));
}
export async function updateAgentPlugin(options: PluginManagementOptions & SourceOptions & { source?: PluginSource; expectedContentKey?: string | null }): Promise<InstalledAgentPluginRecord & { status: 'available'; plugin: AgentPlugin }> {
  return inventoryTransaction(options.registryPath, async (path) => {
    const records = await readRegistry(path);
    const old = requireRecord(records, options.id);
    assertOwner(old, options);
    // Host authorization happened against this version before entering the writer queue.
    if (options.expectedContentKey !== undefined && (old.contentKey ?? null) !== options.expectedContentKey)
      throw new RuntimeError('conflict', 'Plugin changed during source authorization; refresh and retry');
    return publishSnapshot(path, records, options.source ?? old.source ?? { kind: 'local', path: old.sourcePath }, options, true);
  });
}
async function publishSnapshot(path: string, records: InstalledAgentPluginRecord[], source: PluginSource, options: InstallAgentPluginOptions, updating = false) {
  const root = await contentRoot(path);
  const key = randomUUID();
  const stage = join(root, `.staging-${key}`);
  const published = join(root, key);
  await mkdir(stage, { mode: 0o700 });
  let committed = false;
  let moved = false;
  try {
    const acquired = await acquirePluginSource(source, stage, options);
    const parsed = await resolveAgentPlugin(join(stage, 'files'));
    const id = identifier((options.id ?? parsed.name).trim().toLowerCase(), 'Plugin install');
    const existing = records.find((item) => item.id === id);
    if (existing) {
      assertOwner(existing, options);
      if (!updating && existing.fingerprint !== acquired.fingerprint) throw new RuntimeError('conflict', 'Plugin installation already exists; use update');
      if (existing.name !== parsed.name) throw new RuntimeError('conflict', 'Plugin update cannot change its namespace');
      if (!updating && existing.fingerprint === acquired.fingerprint) return { ...existing, status: 'available' as const, plugin: await loadInstalled(path, existing) };
    }
    const record: InstalledAgentPluginRecord = {
      id, name: parsed.name, version: parsed.version, description: parsed.description,
      source: acquired.source, sourcePath: acquired.source.kind === 'local' ? acquired.source.path : acquired.source.url,
      contentKey: key, fingerprint: acquired.fingerprint, enabled: existing?.enabled ?? true,
      selection: existing?.selection, installedAt: existing?.installedAt ?? options.installedAt ?? Date.now(),
      updatedAt: existing ? Date.now() : undefined,
      creatorPrincipalId: existing ? existing.creatorPrincipalId : options.creatorPrincipalId, metadata: existing?.metadata,
      trust: existing?.fingerprint === acquired.fingerprint ? existing.trust : undefined,
    };
    if (record.selection?.some((id) => !parsed.resources.some((resource) => resource.id === id)))
      throw new RuntimeError('conflict', 'Selected Plugin resources were removed; revise selection before updating');
    await writeFile(join(stage, 'owner.json'), JSON.stringify({ id, key }), { flag: 'wx', mode: 0o600 });
    await rm(join(stage, 'repository'), { recursive: true, force: true });
    await rename(stage, published);
    moved = true;
    const plugin = await loadInstalled(path, record);
    await writeRegistry(path, [...records.filter((item) => item.id !== id), record]);
    committed = true;
    // Retain old resource paths until explicit cleanup, preserving loaded prompt snapshots.
    return { ...record, status: 'available' as const, plugin };
  } finally { if (!committed) await rm(moved ? published : stage, { recursive: true, force: true }); }
}
export async function manageAgentPlugin(options: PluginManagementOptions & { change: AgentPluginChange }): Promise<InstalledAgentPlugin> {
  return inventoryTransaction(options.registryPath, async (path) => {
    const records = await readRegistry(path);
    const record = requireRecord(records, options.id);
    assertOwner(record, options);
    const change = options.change;
    if (change.enabled !== undefined) {
      if (typeof change.enabled !== 'boolean') throw new RuntimeError('invalid_request', 'enabled must be a boolean');
      record.enabled = change.enabled;
    }
    if (change.selection !== undefined) {
      if (change.selection !== null && (!Array.isArray(change.selection) || change.selection.some((id) => typeof id !== 'string')))
        throw new RuntimeError('invalid_request', 'selection must be resource IDs or null');
      const plugin = await loadInstalled(path, record);
      if (change.selection?.some((id) => !plugin.resources.some((resource) => resource.id === id))) throw new RuntimeError('invalid_request', 'Unknown or deleted Plugin resource');
      record.selection = change.selection === null ? undefined : [...new Set(change.selection)];
    }
    if (change.trust !== undefined) {
      if (!change.trust || typeof change.trust.granted !== 'boolean' || change.trust.fingerprint !== record.fingerprint)
        throw new RuntimeError('conflict', 'Confirm the current Plugin fingerprint before changing trust');
      if (change.trust.granted) await loadInstalled(path, record);
      record.trust = change.trust.granted ? { fingerprint: record.fingerprint!, grantedAt: Date.now(), principalId: options.creatorPrincipalId } : undefined;
    }
    // Invalidate in-flight authorization even after a same-content revoke/regrant.
    record.updatedAt = Math.max(Date.now(), (record.updatedAt ?? 0) + 1);
    if (!Number.isSafeInteger(record.updatedAt) || record.updatedAt >= Number.MAX_SAFE_INTEGER)
      throw new RuntimeError('conflict', 'Plugin authorization revision is exhausted');
    await writeRegistry(path, records);
    return inspectInstalled(path, record);
  });
}
export async function uninstallAgentPlugin(options: PluginManagementOptions): Promise<{ id: string; cleanupPending: boolean }> {
  return inventoryTransaction(options.registryPath, async (path) => {
    const records = await readRegistry(path);
    const record = requireRecord(records, options.id);
    assertOwner(record, options);
    if (record.contentKey) {
      try { await ownedContent(path, record.contentKey, record.id, true); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    await writeRegistry(path, records.filter((item) => item.id !== record.id));
    const result = await cleanupContent(path, record.id).catch(() => ({ removed: 0, pending: 1 }));
    return { id: record.id, cleanupPending: result.pending > 0 };
  });
}
/** Explicit retryable cleanup, sharing the inventory writer lock. */
export async function cleanupAgentPluginContent(registryPath: string): Promise<{ removed: number; pending: number }> {
  return inventoryTransaction(registryPath, cleanupContent);
}
async function cleanupContent(path: string, onlyId?: string): Promise<{ removed: number; pending: number }> {
  const root = await contentRoot(path);
  const records = await readRegistry(path);
  let removed = 0;
  let pending = 0;
  for (const key of await readdir(root)) {
    if (!/^[a-f0-9-]{36}$/.test(key) || records.some((record) => record.contentKey === key)) continue;
    try {
      const marker = JSON.parse(await readFile(join(root, key, 'owner.json'), 'utf8'));
      if (onlyId !== undefined && marker.id !== onlyId) continue;
      const directory = await ownedContent(path, key, marker.id, true);
      await rm(join(directory, 'files'), { recursive: true, force: true });
      // Keep the ownership marker until all recursive cleanup has succeeded.
      await rm(join(directory, 'owner.json'));
      await rmdir(directory);
      removed++;
    } catch (error) {
      // A crash after deleting the marker can leave only an empty directory.
      // rmdir is deliberately non-recursive and cannot erase unproven content.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        try { await rmdir(join(root, key)); removed++; continue; } catch { /* Retry/report below. */ }
      }
      pending++;
    }
  }
  return { removed, pending };
}
async function loadInstalled(path: string, record: InstalledAgentPluginRecord): Promise<AgentPlugin> {
  if (!record.contentKey || !record.fingerprint) throw new Error('Historical Plugin installation requires explicit reinstall to a managed snapshot');
  const files = join(await ownedContent(path, record.contentKey, record.id), 'files');
  if (installedFingerprint(await snapshotFiles(files), record.source) !== record.fingerprint) throw new Error('Installed Plugin fingerprint mismatch');
  const plugin = await resolveAgentPlugin(files);
  if (installedFingerprint(await snapshotFiles(files), record.source) !== record.fingerprint) throw new Error('Installed Plugin changed while loading');
  return plugin;
}
async function inspectInstalled(path: string, record: InstalledAgentPluginRecord): Promise<InstalledAgentPlugin> {
  try { return { ...record, status: 'available', plugin: await loadInstalled(path, record) }; }
  catch { return { ...record, status: 'unavailable', diagnostic: { code: 'plugin_unavailable', message: 'Plugin content is missing, changed or historical; explicitly update/reinstall before use.' } }; }
}
export async function listInstalledAgentPlugins(registryPath: string): Promise<InstalledAgentPlugin[]> {
  return Promise.all((await readRegistry(registryPath)).sort((a, b) => a.id.localeCompare(b.id)).map((record) => inspectInstalled(registryPath, record)));
}
/** Transient revocation observers read the same inventory; never an authorization cache. */
export async function readAgentPluginInventory(registryPath: string): Promise<InstalledAgentPluginRecord[]> {
  return readRegistry(registryPath);
}
export interface InstalledHookReference {
  installId: string;
  resourceId: string;
  contentKey: string;
  fingerprint: string;
  /** Captured when a session activates this resource; revoke/regrant never revives old closures. */
  authorizationRevision?: string;
}
export interface InstalledHookAdmission {
  plugin: AgentPlugin;
  hook: PluginHookResource;
  revision: string;
}
/** Internal execution seam. Never accept paths, parsed resource snapshots, or developer bypass flags. */
export async function withInstalledHook<T>(
  registryPath: string,
  reference: InstalledHookReference,
  action: (admission: InstalledHookAdmission) => T,
  expectedRevision?: string,
  bounds?: { signal: AbortSignal; deadline: number },
): Promise<T> {
  return withInstalledResource(registryPath, reference, 'hook', ({ plugin, resource, revision }) =>
    action({ plugin, hook: resource as PluginHookResource, revision }), expectedRevision, bounds);
}
export function installedAuthorizationRevision(installed: InstalledAgentPluginRecord): string {
  return JSON.stringify([installed.contentKey, installed.fingerprint, installed.updatedAt,
    installed.enabled, installed.selection, installed.trust]);
}
/** The same inventory transaction admits both command Hooks and MCP resources. */
export async function withInstalledResource<T>(
  registryPath: string,
  reference: InstalledHookReference,
  kind: 'hook' | 'mcp',
  action: (admission: { plugin: AgentPlugin; resource: AgentPluginResource; revision: string }) => T,
  expectedRevision?: string,
  bounds?: { signal: AbortSignal; deadline: number },
): Promise<T> {
  const check = () => {
    if (bounds?.signal.aborted) throw new HookError('aborted', 'Hook admission cancelled');
    if (bounds && Date.now() >= bounds.deadline) throw new HookError('timeout', 'Hook admission timed out');
  };
  check();
  try {
    return await inventoryTransaction(
      registryPath,
      async (path) => {
        check();
        const installed = (await readRegistry(path)).find((record) => record.id === reference.installId);
        if (
          !installed ||
          !installed.contentKey ||
          installed.contentKey !== reference.contentKey ||
          installed.fingerprint !== reference.fingerprint ||
          installed.enabled === false ||
          !installed.trust ||
          installed.trust.fingerprint !== installed.fingerprint ||
          (installed.selection && !installed.selection.includes(reference.resourceId))
        )
          throw new HookError('unauthorized', 'Hook requires the current selected trusted installation');
        const revision = installedAuthorizationRevision(installed);
        if ((expectedRevision !== undefined && revision !== expectedRevision) ||
            (reference.authorizationRevision !== undefined && revision !== reference.authorizationRevision))
          throw new HookError('unauthorized', 'Hook authorization changed during execution');
        let plugin: AgentPlugin;
        try {
          plugin = await loadInstalled(path, installed);
        } catch {
          throw new HookError('unauthorized', 'Hook installation failed integrity validation');
        }
        const resource = plugin.resources.find(
          (resource) => resource.kind === kind && resource.id === reference.resourceId,
        );
        if (!resource) throw new HookError('unauthorized', 'Plugin resource is no longer installed');
        check();
        return action({ plugin, resource, revision });
      },
      bounds ? Math.max(1, Math.min(5_000, bounds.deadline - Date.now())) : 5_000,
      bounds?.signal,
    );
  } catch (error) {
    check();
    throw error;
  }
}
export async function resolveAgentPluginReference(reference: string, options: AgentPluginReferenceOptions = {}): Promise<AgentPlugin> {
  if (!options.registryPath) return resolveAgentPlugin(reference);
  const records = await readRegistry(options.registryPath);
  const pathLike = isPathLike(reference);
  const canonical = pathLike ? await realpath(resolve(reference)).catch(() => resolve(reference)) : undefined;
  const exact = records.find((record) => record.id === reference);
  const registry = await realpath(options.registryPath).catch(() => resolve(options.registryPath!));
  const matches = exact ? [exact] : records.filter((record) => pathLike
    ? record.sourcePath === canonical || (record.contentKey && canonical === join(registry + '.content', record.contentKey, 'files'))
    : record.name === reference);
  if (matches.length > 1) throw new Error('Plugin reference is ambiguous; use an install id');
  const record = matches[0];
  if (!record) {
    // An orphaned/old managed path never becomes an uninstalled developer source.
    const managedRoot = registry + '.content';
    if (pathLike && !options.requireInstalled && canonical !== managedRoot && !canonical?.startsWith(managedRoot + '/')) return resolveAgentPlugin(reference);
    throw new Error('Plugin is not installed');
  }
  if (record.enabled === false) throw new Error('Installed Plugin is disabled');
  let plugin: AgentPlugin;
  try { plugin = await loadInstalled(options.registryPath, record); }
  catch { throw new Error('Installed Plugin is unavailable'); }
  return { ...plugin, resources: plugin.resources.filter((resource) => !record.selection || record.selection.includes(resource.id)) };
}
export async function resolveAgentPluginReferences(references: string[] | undefined, options: AgentPluginReferenceOptions = {}): Promise<AgentPlugin[]> {
  const plugins = new Map<string, AgentPlugin>();
  for (const reference of new Set(references ?? [])) {
    const plugin = await resolveAgentPluginReference(reference, options);
    const existing = plugins.get(plugin.name);
    if (existing && existing.path !== plugin.path) throw new Error(`Duplicate Plugin namespace: ${plugin.name}`);
    plugins.set(plugin.name, plugin);
  }
  return [...plugins.values()];
}
async function readRegistry(path: string): Promise<InstalledAgentPluginRecord[]> {
  for (const candidate of [resolve(path), ...legacyPluginInventoryPaths(resolve(path))]) {
    try { return parseAgentPluginInventory(JSON.parse(await readFile(candidate, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return [];
}
export function parseAgentPluginInventory(value: unknown): InstalledAgentPluginRecord[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Plugin inventory must be an object');
  const registry = value as Record<string, unknown>;
  const entries = registry.schemaVersion === 3 || registry.schemaVersion === 2 ? registry.plugins : readLegacyPluginRecords(registry);
  if (!Array.isArray(entries)) throw new Error('Plugin inventory plugins must be an array');
  const records = entries.map((raw): InstalledAgentPluginRecord => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Plugin inventory record');
    const record = raw as InstalledAgentPluginRecord;
    for (const key of ['id', 'name', 'sourcePath'] as const) if (typeof record[key] !== 'string' || !record[key].trim()) throw new Error(`Invalid Plugin inventory ${key}`);
    identifier(record.id, 'Plugin install');
    if (!Number.isFinite(record.installedAt) || record.installedAt < 0) throw new Error('Invalid Plugin installedAt');
    if (record.updatedAt !== undefined && (!Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0 || record.updatedAt >= Number.MAX_SAFE_INTEGER)) throw new Error('Invalid Plugin authorization revision');
    for (const key of ['version', 'description', 'creatorPrincipalId', 'contentKey', 'fingerprint'] as const)
      if (record[key] !== undefined && typeof record[key] !== 'string') throw new Error(`Invalid Plugin inventory ${key}`);
    if (record.enabled !== undefined && typeof record.enabled !== 'boolean') throw new Error('Invalid Plugin enabled');
    if (record.selection !== undefined && (!Array.isArray(record.selection) || record.selection.some((id) => typeof id !== 'string'))) throw new Error('Invalid Plugin selection');
    if (registry.schemaVersion !== 3) return { id: record.id, name: record.name, sourcePath: record.sourcePath,
      version: record.version, description: record.description, installedAt: record.installedAt, creatorPrincipalId: record.creatorPrincipalId, metadata: record.metadata };
    if (record.fingerprint !== undefined && !/^sha256:[a-f0-9]{64}$/.test(record.fingerprint)) throw new Error('Invalid Plugin fingerprint');
    if (record.trust !== undefined && (!record.trust || typeof record.trust !== 'object' || record.trust.fingerprint !== record.fingerprint || !Number.isFinite(record.trust.grantedAt))) throw new Error('Invalid Plugin trust');
    if (record.source !== undefined) {
      if (!record.source || typeof record.source !== 'object') throw new Error('Invalid Plugin source');
      if (record.source.kind === 'git') {
        validateGitSource(record.source, true);
        if (record.source.commit !== undefined && !/^[a-f0-9]{40}$/.test(record.source.commit)) throw new Error('Invalid Plugin source commit');
      } else if (record.source.kind !== 'local' || typeof record.source.path !== 'string' || !isAbsolute(record.source.path)) throw new Error('Invalid Plugin local source');
    }
    if (record.metadata !== undefined && (!record.metadata || typeof record.metadata !== 'object' || Array.isArray(record.metadata))) throw new Error('Invalid Plugin metadata');
    return record;
  });
  if (new Set(records.map((record) => record.id)).size !== records.length) throw new Error('Duplicate Plugin install id');
  return records;
}
async function writeRegistry(path: string, records: InstalledAgentPluginRecord[]): Promise<void> {
  await atomicInventoryWrite(path, { schemaVersion: AGENT_PLUGIN_INVENTORY_SCHEMA_VERSION, plugins: records.sort((a, b) => a.id.localeCompare(b.id)) });
  for (const observer of inventoryObservers.get(resolve(path)) ?? []) {
    try { observer(structuredClone(records)); } catch { /* committed inventory must remain committed */ }
  }
}
function isPathLike(reference: string): boolean { return isAbsolute(reference) || reference.startsWith('.') || reference.includes('/') || reference.includes('\\'); }
