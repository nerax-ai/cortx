import { basename, dirname, join } from 'node:path';

/** Historical locations in priority order, only for the conventional current path. */
export function legacyPluginInventoryPaths(path: string): string[] {
  return basename(path) === 'registry.json' && basename(dirname(path)) === 'agent-plugins'
    ? [join(dirname(dirname(path)), 'skill-packs', 'registry.json'), join(dirname(dirname(path)), 'skill-packs.json')]
    : [];
}

/** Read-only conversion of persisted inventory. Never reads legacy source manifests. */
export function readLegacyPluginRecords(registry: Record<string, unknown>): unknown[] {
  if (registry.schemaVersion !== undefined && registry.schemaVersion !== 0 && registry.schemaVersion !== 1) {
    throw new Error('Unsupported Plugin inventory schemaVersion');
  }
  if (!Array.isArray(registry.packs)) throw new Error('Legacy Plugin inventory packs must be an array');
  return registry.packs.map((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Legacy Plugin record must be an object');
    const { schemaVersion, ...record } = value as Record<string, unknown>;
    if (schemaVersion !== undefined && schemaVersion !== 0 && schemaVersion !== 1)
      throw new Error('Unsupported legacy Plugin record schemaVersion');
    return record;
  });
}
