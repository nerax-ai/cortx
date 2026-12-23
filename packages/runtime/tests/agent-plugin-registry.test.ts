import { checkName } from './locales/zh-CN';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installAgentPlugin,
  listInstalledAgentPlugins,
  resolveAgentPluginReference,
  resolveAgentPluginReferences,
} from '../src/assets/agent-plugin-registry.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-plugin-inventory-')));
  roots.push(root);
  return { root, registryPath: join(root, 'inventory.json') };
}

async function plugin(root: string, directory: string, name = directory) {
  const sourcePath = join(root, directory);
  await mkdir(join(sourcePath, 'commands'), { recursive: true });
  await writeFile(join(sourcePath, 'plugin.json'), JSON.stringify({ name, version: '1.0.0' }));
  await writeFile(join(sourcePath, 'commands', 'check.md'), 'Inspect $ARGUMENTS without changing files.');
  return sourcePath;
}

describe('Agent Plugin local inventory', () => {
  for (const legacyLocation of ['skill-packs/registry.json', 'skill-packs.json']) {
    test(`canonical inventory reads ${legacyLocation} once and preserves historical bytes on install`, async () => {
      const { root } = await fixture();
      const registryPath = join(root, 'agent-plugins', 'registry.json');
      const legacyPath = join(root, legacyLocation);
      await mkdir(join(root, 'skill-packs'));
      const record = { id: 'past', name: 'past', sourcePath: join(root, 'removed'), installedAt: 7, creatorPrincipalId: 'alice', metadata: { note: 'keep' } };
      const legacy = JSON.stringify({ schemaVersion: 1, packs: [record] });
      await writeFile(legacyPath, legacy);
      expect(await listInstalledAgentPlugins(registryPath)).toMatchObject([{ ...record, status: 'unavailable' }]);
      await expect(readFile(registryPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await installAgentPlugin({ registryPath, sourcePath: await plugin(root, 'new') });
      expect((await listInstalledAgentPlugins(registryPath)).map(({ id }) => id)).toEqual(['new', 'past']);
      expect(JSON.parse(await readFile(registryPath, 'utf8'))).toMatchObject({ schemaVersion: 3, plugins: expect.arrayContaining([record]) });
      expect(await readFile(legacyPath, 'utf8')).toBe(legacy);
    });
  }

  test('inventory precedence is canonical then nested history then flat history, without merging or hiding corruption', async () => {
    const { root } = await fixture();
    await mkdir(join(root, 'agent-plugins'));
    await mkdir(join(root, 'skill-packs'));
    const canonical = join(root, 'agent-plugins', 'registry.json');
    const nested = join(root, 'skill-packs', 'registry.json');
    const flat = join(root, 'skill-packs.json');
    const inventory = (id: string) => JSON.stringify({ schemaVersion: 2, plugins: [{ id, name: id, sourcePath: join(root, 'missing'), installedAt: 1 }] });
    for (const [path, id] of [[canonical, 'current'], [nested, 'nested'], [flat, 'flat']]) await writeFile(path, inventory(id));
    expect((await listInstalledAgentPlugins(canonical)).map(({ id }) => id)).toEqual(['current']);
    await writeFile(canonical, '{broken');
    await expect(listInstalledAgentPlugins(canonical)).rejects.toThrow();
    await rm(canonical);
    expect((await listInstalledAgentPlugins(canonical)).map(({ id }) => id)).toEqual(['nested']);
    await writeFile(nested, '{broken');
    await expect(listInstalledAgentPlugins(canonical)).rejects.toThrow();
    await rm(nested);
    expect((await listInstalledAgentPlugins(canonical)).map(({ id }) => id)).toEqual(['flat']);
    expect(await listInstalledAgentPlugins(join(root, 'custom.json'))).toEqual([]);
  });

  test('stores a managed snapshot using the same resource model without executing resources', async () => {
    const { root, registryPath } = await fixture();
    const sourcePath = await plugin(root, 'ops');
    const installed = await installAgentPlugin({ registryPath, sourcePath, id: 'ops-local', installedAt: 42 });
    expect(installed.status).toBe('available');
    expect(installed.plugin.resources[0]).toMatchObject({ kind: 'command', id: 'ops:command:check' });
    expect(installed).toMatchObject({ id: 'ops-local', sourcePath, installedAt: 42 });
    expect(await resolveAgentPluginReference('ops-local', { registryPath })).toEqual(installed.plugin);
    expect(await resolveAgentPluginReference('ops', { registryPath })).toEqual(installed.plugin);
    expect((await resolveAgentPluginReference(sourcePath)).resources[0]).toMatchObject({ id: installed.plugin.resources[0]!.id });
    expect(await resolveAgentPluginReference(sourcePath, { registryPath })).toEqual(installed.plugin);
    expect((await listInstalledAgentPlugins(registryPath))[0]).toEqual(installed);
    const persisted = JSON.parse(await readFile(registryPath, 'utf8'));
    expect(persisted.schemaVersion).toBe(3);
    expect(persisted.packs).toBeUndefined();
    expect(persisted.plugins[0].plugin).toBeUndefined();
    expect(persisted.plugins[0].resources).toBeUndefined();
  });

  test('a missing or invalid source remains visible without breaking other installations', async () => {
    const { root, registryPath } = await fixture();
    const missing = await plugin(root, 'missing');
    const installed = await installAgentPlugin({ registryPath, sourcePath: missing });
    await rm(installed.plugin.path, { recursive: true });
    await installAgentPlugin({ registryPath, sourcePath: await plugin(root, 'healthy') });
    const listed = await listInstalledAgentPlugins(registryPath);
    expect(listed.map(({ id, status }) => [id, status])).toEqual([
      ['healthy', 'available'],
      ['missing', 'unavailable'],
    ]);
    expect(listed[1]).toMatchObject({ sourcePath: missing, diagnostic: { code: 'plugin_unavailable' } });
    expect((await resolveAgentPluginReference('healthy', { registryPath })).name).toBe('healthy');
    await expect(resolveAgentPluginReference('missing', { registryPath })).rejects.toThrow('unavailable');
  });

  test('reads legacy inventory without reviving the SkillPack loader or changing source files', async () => {
    const { root, registryPath } = await fixture();
    const sourcePath = join(root, 'legacy');
    await mkdir(sourcePath);
    await writeFile(join(sourcePath, 'skill-pack.json'), JSON.stringify({ name: 'legacy' }));
    const legacy = JSON.stringify({
      schemaVersion: 1,
      packs: [
        {
          schemaVersion: 1,
          id: 'legacy-install',
          name: 'legacy',
          sourcePath,
          installedAt: 7,
          creatorPrincipalId: 'alice',
          metadata: { note: 'preserve' },
        },
      ],
    });
    await writeFile(registryPath, legacy);
    expect((await listInstalledAgentPlugins(registryPath))[0]).toMatchObject({
      id: 'legacy-install',
      status: 'unavailable',
      installedAt: 7,
      creatorPrincipalId: 'alice',
    });
    expect(await readFile(registryPath, 'utf8')).toBe(legacy);
    await installAgentPlugin({ registryPath, sourcePath: await plugin(root, 'new') });
    const migrated = JSON.parse(await readFile(registryPath, 'utf8'));
    expect(migrated.schemaVersion).toBe(3);
    expect(migrated.plugins.find((entry: { id: string }) => entry.id === 'legacy-install')).toMatchObject({
      sourcePath,
      installedAt: 7,
      creatorPrincipalId: 'alice',
      metadata: { note: 'preserve' },
    });
    expect(await readFile(join(sourcePath, 'skill-pack.json'), 'utf8')).toContain('legacy');
  });

  test('ownership is immutable and cannot be bypassed by omitting the actor', async () => {
    const { root, registryPath } = await fixture();
    const sourcePath = await plugin(root, 'ops');
    await installAgentPlugin({ registryPath, sourcePath, creatorPrincipalId: 'alice' });
    for (const creatorPrincipalId of [undefined, 'bob']) {
      await expect(installAgentPlugin({ registryPath, sourcePath, creatorPrincipalId })).rejects.toThrow('creator');
    }
    const updated = await installAgentPlugin({ registryPath, sourcePath, creatorPrincipalId: 'admin', isAdmin: true });
    expect(updated.creatorPrincipalId).toBe('alice');
  });

  test('an authenticated user cannot claim an ownerless legacy installation', async () => {
    const { root, registryPath } = await fixture();
    const sourcePath = await plugin(root, 'ops');
    await installAgentPlugin({ registryPath, sourcePath });
    await expect(installAgentPlugin({ registryPath, sourcePath, creatorPrincipalId: 'bob' })).rejects.toThrow(
      'creator',
    );
  });

  test('ambiguous display names fail instead of selecting an arbitrary installation', async () => {
    const { root, registryPath } = await fixture();
    await installAgentPlugin({ registryPath, sourcePath: await plugin(root, 'a', 'shared'), id: 'first' });
    await installAgentPlugin({ registryPath, sourcePath: await plugin(root, 'b', 'shared'), id: 'second' });
    await expect(resolveAgentPluginReference('shared', { registryPath })).rejects.toThrow('ambiguous');
    expect((await resolveAgentPluginReference('first', { registryPath })).name).toBe('shared');
    await expect(resolveAgentPluginReferences(['first', 'second'], { registryPath })).rejects.toThrow('namespace');
    expect(await resolveAgentPluginReferences(['first', 'first'], { registryPath })).toHaveLength(1);
  });

  test('parallel installs in one process preserve every record', async () => {
    const { root, registryPath } = await fixture();
    const sources = await Promise.all(['a', 'b', 'c'].map((name) => plugin(root, name)));
    await Promise.all(sources.map((sourcePath) => installAgentPlugin({ registryPath, sourcePath })));
    expect((await listInstalledAgentPlugins(registryPath)).map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
  });

  test('directory aliases share the same write queue and file symlinks are not replaced', async () => {
    const { root } = await fixture();
    const realDirectory = join(root, 'state');
    const aliasDirectory = join(root, 'alias');
    await mkdir(realDirectory);
    await symlink(realDirectory, aliasDirectory);
    const sources = await Promise.all(['a', 'b'].map((name) => plugin(root, name)));
    const registryPath = join(realDirectory, 'inventory.json');
    await Promise.all([
      installAgentPlugin({ registryPath, sourcePath: sources[0] }),
      installAgentPlugin({ registryPath: join(aliasDirectory, 'inventory.json'), sourcePath: sources[1] }),
    ]);
    expect((await listInstalledAgentPlugins(registryPath)).map((entry) => entry.id)).toEqual(['a', 'b']);
    const fileAlias = join(root, 'inventory-link.json');
    await symlink(registryPath, fileAlias);
    await expect(installAgentPlugin({ registryPath: fileAlias, sourcePath: sources[0] })).rejects.toThrow('symlink');
    expect(await realpath(fileAlias)).toBe(registryPath);
  });

  test('invalid source does not overwrite inventory and corrupt inventory is not silently replaced', async () => {
    const { root, registryPath } = await fixture();
    const sourcePath = await plugin(root, 'ops');
    await installAgentPlugin({ registryPath, sourcePath });
    const before = await readFile(registryPath, 'utf8');
    await expect(installAgentPlugin({ registryPath, sourcePath: root })).rejects.toThrow('managed inventory');
    expect(await readFile(registryPath, 'utf8')).toBe(before);
    await writeFile(registryPath, '{broken');
    await expect(installAgentPlugin({ registryPath, sourcePath })).rejects.toThrow();
    expect(await readFile(registryPath, 'utf8')).toBe('{broken');
  });

  test('missing inventory is empty; missing registry references never fall through to cwd lookup', async () => {
    const { registryPath } = await fixture();
    expect(await listInstalledAgentPlugins(registryPath)).toEqual([]);
    await expect(resolveAgentPluginReference('not-installed', { registryPath })).rejects.toThrow('not installed');
  });

  test('install ids preserve supported Unicode names and reject unreachable path-like ids', async () => {
    const { root, registryPath } = await fixture();
    const sourcePath = await plugin(root, checkName);
    const installed = await installAgentPlugin({ registryPath, sourcePath });
    expect(installed.id).toBe(checkName);
    expect((await resolveAgentPluginReference(checkName, { registryPath })).name).toBe(checkName);
    for (const id of ['.', '..', './ops', 'ops/path']) {
      await expect(installAgentPlugin({ registryPath, sourcePath, id })).rejects.toThrow('identifier');
    }
  });
});
