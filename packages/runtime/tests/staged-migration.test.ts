import { afterEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AGENT_RUN_CHECKPOINT_SCHEMA_VERSION, type LanguageMessage } from '@cortx-ai/sdk';
import {
  DurableMigrationError,
  FileDurableRunStore,
  agentPluginRegistryPath,
  listInstalledAgentPlugins,
  readDurableRootActivation,
  resolveActiveDurableRoot,
  rollbackStagedDurableMigration,
  runStagedDurableMigration,
} from '../src/index';

const FIXTURE_ROOT = join(import.meta.dir, 'fixtures', 'staged-migration-v1');
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function copiedFixture() {
  const parent = mkdtempSync(join(tmpdir(), 'cortx-staged-migration-'));
  temporaryRoots.push(parent);
  const sourceRoot = join(parent, 'runtime-v1');
  cpSync(FIXTURE_ROOT, sourceRoot, { recursive: true });
  return {
    parent,
    sourceRoot,
    targetRoot: join(parent, 'runtime-v2'),
    markerPath: join(parent, 'active-schema.json'),
  };
}

function sourceBytes(root: string) {
  return {
    product: readFileSync(join(root, 'product-domain', 'state.json')),
    session: readFileSync(join(root, 'runtime', 'sessions', 'c2Vzc2lvbi0x.json')),
    event: readFileSync(join(root, 'runtime', 'events', 'c2Vzc2lvbi0x', '0000000000000001.json')),
    artifact: readFileSync(join(root, 'artifacts', 'state.json')),
    skillPacks: readFileSync(join(root, 'skill-packs', 'registry.json')),
    plugins: readFileSync(join(root, 'plugin-domains', 'profile-1', 'desired-state', 'installed.json')),
  };
}

describe('staged durable-root migration', () => {
  test('stages and activates historical presets as unavailable using the same repository parser', async () => {
    const paths = copiedFixture();
    const path = join(paths.sourceRoot, 'product-domain/state.json');
    const product = JSON.parse(readFileSync(path, 'utf8'));
    const legacy = { presetId: 'old', agentSpecId: 'old.json', agentSpecRevision: 1, overrides: { notes: 'Preserve me' } };
    product.tasks[0].effectiveConfiguration = { agentPreset: legacy, taskOverrides: { metadata: { agentSpecId: 'opaque' } } };
    writeFileSync(path, JSON.stringify(product, null, 2));
    const before = sourceBytes(paths.sourceRoot);
    const report = await runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'legacy-presets' });
    expect(report.status).toBe('activated');
    expect(report.diagnostics.find(item => item.schemaId === 'product-domain-state')).toMatchObject({ targetVersion: 4, status: 'migrated' });
    expect(JSON.parse(readFileSync(join(paths.targetRoot, 'product-domain/state.json'), 'utf8'))).toMatchObject({ schemaVersion: 4, sessions: [{ effectiveConfiguration: {
      unavailableAgentPreset: { reason: 'legacy-agent-spec', original: legacy }, sessionOverrides: { metadata: { agentSpecId: 'opaque' } },
    } }] });
    expect(sourceBytes(paths.sourceRoot)).toEqual(before);
  });

  test('a malformed old preset reports its Product path and cannot activate a partially staged root', async () => {
    const paths = copiedFixture();
    const path = join(paths.sourceRoot, 'product-domain/state.json');
    const product = JSON.parse(readFileSync(path, 'utf8'));
    product.tasks[0].effectiveConfiguration = { agentPreset: { presetId: 'old', agentSpecId: false, agentSpecRevision: 1, overrides: {} } };
    writeFileSync(path, JSON.stringify(product));
    const before = sourceBytes(paths.sourceRoot);
    await expect(runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'bad-preset' })).rejects.toMatchObject({ code: 'preflight_failed', message: expect.stringContaining('product-domain/state.json') });
    expect(existsSync(paths.markerPath)).toBe(false);
    expect(sourceBytes(paths.sourceRoot)).toEqual(before);
  });

  test('migration preserves wrapped file checkpoint data and leaves source bytes intact', async () => {
    const paths = copiedFixture();
    const store = new FileDurableRunStore(join(paths.sourceRoot, 'runtime'));
    const messages: LanguageMessage[] = [{ role: 'user', content: [
      { type: 'file', mediaType: 'image/png', data: new URL('https://example.test/image') },
      { type: 'file', mediaType: 'application/octet-stream', data: new Uint8Array([0, 128, 255]) },
    ] }];
    await store.saveCheckpoint({ schemaVersion: AGENT_RUN_CHECKPOINT_SCHEMA_VERSION, sessionId: 'session-1', iteration: 1, kind: 'terminal',
      state: { phase: 'completion', terminal: true, lastEvent: { type: 'done' }, messages, compaction: { through: 1, summary: messages } } });
    store.close();
    const path = join(paths.sourceRoot, 'runtime', 'checkpoints', 'c2Vzc2lvbi0x.json');
    const before = readFileSync(path);
    const report = await runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'file-checkpoint' });
    expect(report.status).toBe('activated');
    expect(readFileSync(path)).toEqual(before);
    const restored = await new FileDurableRunStore(join(paths.targetRoot, 'runtime')).loadCheckpoint('session-1');
    expect(restored?.state.messages).toEqual(messages);
    expect(restored?.state.compaction?.summary).toEqual(messages);
  });

  test('preflights, migrates, validates references and atomically activates a versioned sibling', async () => {
    const paths = copiedFixture();
    const before = sourceBytes(paths.sourceRoot);

    const report = await runStagedDurableMigration({
      ...paths,
      targetSchemaVersion: 2,
      migrationId: 'fixture-v1-to-v2',
      now: () => 100,
    });

    expect(report.status).toBe('activated');
    expect(report.sourceRoot).toBe(paths.sourceRoot);
    expect(report.targetRoot).toBe(paths.targetRoot);
    expect(report.diagnostics.every((item) => item.status === 'migrated' || item.status === 'copied')).toBe(true);
    expect(report.referenceValidation).toMatchObject({ valid: true, projects: 1, productSessions: 1, runtimeSessions: 1, events: 1, artifacts: 1, agentPlugins: 1, pluginDomains: 1 });
    expect(await readDurableRootActivation(paths.markerPath)).toMatchObject({
      activeRoot: paths.targetRoot,
      previousRoot: paths.sourceRoot,
      targetSchemaVersion: 2,
      migrationId: 'fixture-v1-to-v2',
    });
    expect(JSON.parse(readFileSync(join(paths.targetRoot, 'product-domain', 'state.json'), 'utf8'))).toMatchObject({
      schemaVersion: 4,
      pendingCommits: [],
      sessions: [{ sessionId: 'session-1', projectId: 'project-1' }],
    });
    expect(readFileSync(join(paths.targetRoot, 'product-domain', 'state.json'), 'utf8')).not.toContain('taskId');
    expect(JSON.parse(readFileSync(join(paths.targetRoot, 'runtime', 'sessions', 'c2Vzc2lvbi0x.json'), 'utf8'))).toMatchObject({ schemaVersion: 3, id: 'session-1', metadata: { projectId: 'project-1' } });
    expect(readFileSync(join(paths.targetRoot, 'artifacts', 'state.json'), 'utf8')).not.toContain('taskId');
    expect(JSON.parse(readFileSync(join(paths.targetRoot, 'skill-packs', 'registry.json'), 'utf8'))).toMatchObject({ schemaVersion: 3, plugins: [{ id: 'review-pack' }] });
    expect(sourceBytes(paths.sourceRoot)).toEqual(before);
    expect(existsSync(join(paths.targetRoot, '.migration', 'report.json'))).toBe(true);
  });

  test('copies retired source declarations unchanged and does not activate historical references', async () => {
    const paths = copiedFixture();
    const declaration = join(paths.sourceRoot, 'skill-pack.json');
    const bytes = 'historical bytes, not a valid current manifest';
    writeFileSync(declaration, bytes);
    const sessionPath = join(paths.sourceRoot, 'runtime', 'sessions', 'c2Vzc2lvbi0x.json');
    const session = JSON.parse(readFileSync(sessionPath, 'utf8'));
    session.skillPacks = ['missing-name', './missing/path', 'missing-install-id'];
    session.skillPaths = ['/missing/expanded/skills'];
    writeFileSync(sessionPath, JSON.stringify(session));
    const before = sourceBytes(paths.sourceRoot);
    const report = await runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'retired-resources' });
    expect(report.status).toBe('activated');
    expect(readFileSync(join(paths.targetRoot, 'skill-pack.json'), 'utf8')).toBe(bytes);
    const migrated = JSON.parse(readFileSync(join(paths.targetRoot, 'runtime', 'sessions', 'c2Vzc2lvbi0x.json'), 'utf8'));
    expect(migrated.legacySkillPackReferences).toEqual(session.skillPacks);
    expect(migrated.skillPaths).toEqual(session.skillPaths);
    expect(migrated.skillPacks).toBeUndefined();
    expect(migrated.plugins).toBeUndefined();
    expect(sourceBytes(paths.sourceRoot)).toEqual(before);
  });

  test('validates the current inventory as metadata without requiring resource sources', async () => {
    const paths = copiedFixture();
    const directory = join(paths.sourceRoot, 'agent-plugins');
    mkdirSync(directory);
    const inventory = { schemaVersion: 2, plugins: [{ id: 'current', name: 'current', sourcePath: '/missing/plugin', installedAt: 1, creatorPrincipalId: 'owner' }] };
    writeFileSync(join(directory, 'registry.json'), JSON.stringify(inventory));
    const report = await runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'current-inventory' });
    expect(report.referenceValidation.agentPlugins).toBe(1);
    expect(JSON.parse(readFileSync(join(paths.targetRoot, 'agent-plugins', 'registry.json'), 'utf8'))).toEqual({ ...inventory, schemaVersion: 3 });
  });

  test('a flat historical inventory remains discoverable through the default path after migration', async () => {
    const paths = copiedFixture();
    const flatPath = join(paths.sourceRoot, 'skill-packs.json');
    renameSync(join(paths.sourceRoot, 'skill-packs', 'registry.json'), flatPath);
    const before = readFileSync(flatPath);
    const report = await runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'flat-inventory' });
    expect(report.referenceValidation.agentPlugins).toBe(1);
    expect(await listInstalledAgentPlugins(agentPluginRegistryPath(paths.targetRoot))).toMatchObject([{ id: 'review-pack' }]);
    expect(JSON.parse(readFileSync(join(paths.targetRoot, 'skill-packs.json'), 'utf8')).schemaVersion).toBe(3);
    expect(readFileSync(flatPath)).toEqual(before);
    expect(existsSync(agentPluginRegistryPath(paths.targetRoot))).toBe(false);
  });

  test('resumes after interruption without activation and keeps the source byte-identical', async () => {
    const paths = copiedFixture();
    const before = sourceBytes(paths.sourceRoot);
    let records = 0;

    await expect(runStagedDurableMigration({
      ...paths,
      targetSchemaVersion: 2,
      migrationId: 'restartable-migration',
      afterRecord: () => {
        records += 1;
        if (records === 2) throw new Error('simulated interruption');
      },
    })).rejects.toMatchObject({ code: 'interrupted' });

    expect(existsSync(paths.markerPath)).toBe(false);
    expect(sourceBytes(paths.sourceRoot)).toEqual(before);

    const report = await runStagedDurableMigration({
      ...paths,
      targetSchemaVersion: 2,
      migrationId: 'restartable-migration',
    });
    expect(report.status).toBe('activated');
    expect(report.resumed).toBe(true);
    expect(sourceBytes(paths.sourceRoot)).toEqual(before);
  });

  test('never lets a different migration identity take over an interrupted target', async () => {
    const paths = copiedFixture();

    await expect(runStagedDurableMigration({
      ...paths,
      targetSchemaVersion: 2,
      migrationId: 'original-migration',
      afterRecord: () => {
        throw new Error('simulated interruption');
      },
    })).rejects.toMatchObject({ code: 'interrupted' });

    await expect(runStagedDurableMigration({
      ...paths,
      targetSchemaVersion: 2,
      migrationId: 'different-migration',
    })).rejects.toMatchObject({ code: 'target_conflict' });
    expect(existsSync(paths.markerPath)).toBe(false);
  });

  test('rejects broken references before activation and preserves the source for repair', async () => {
    const paths = copiedFixture();
    const taskPath = join(paths.sourceRoot, 'product-domain', 'state.json');
    const state = JSON.parse(readFileSync(taskPath, 'utf8')) as { tasks: Array<{ currentSessionId?: string; sessionIds: string[] }> };
    state.tasks[0]!.currentSessionId = 'missing-session';
    state.tasks[0]!.sessionIds = ['missing-session'];
    writeFileSync(taskPath, JSON.stringify(state, null, 2));
    const before = sourceBytes(paths.sourceRoot);

    await expect(runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'invalid-reference' })).rejects.toMatchObject({
      code: 'reference_validation_failed',
      diagnostics: expect.arrayContaining([expect.stringContaining('missing-session')]),
    });

    expect(existsSync(paths.markerPath)).toBe(false);
    expect(sourceBytes(paths.sourceRoot)).toEqual(before);
  });

  test('rejects unsupported records during preflight and never creates an activation marker', async () => {
    const paths = copiedFixture();
    const sessionPath = join(paths.sourceRoot, 'runtime', 'sessions', 'c2Vzc2lvbi0x.json');
    const session = JSON.parse(readFileSync(sessionPath, 'utf8')) as { schemaVersion: number };
    session.schemaVersion = 999;
    writeFileSync(sessionPath, JSON.stringify(session));
    const before = readFileSync(sessionPath);

    await expect(runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'unsupported-record' })).rejects.toBeInstanceOf(DurableMigrationError);
    await expect(runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'unsupported-record' })).rejects.toMatchObject({ code: 'preflight_failed' });
    expect(readFileSync(sessionPath)).toEqual(before);
    expect(existsSync(paths.markerPath)).toBe(false);
  });

  test('rolls the activation pointer back atomically while retaining the migrated sibling', async () => {
    const paths = copiedFixture();
    expect(await resolveActiveDurableRoot(paths.sourceRoot, paths.markerPath)).toBe(paths.sourceRoot);
    await runStagedDurableMigration({ ...paths, targetSchemaVersion: 2, migrationId: 'rollback-fixture' });
    expect(await resolveActiveDurableRoot(paths.sourceRoot, paths.markerPath)).toBe(paths.targetRoot);

    const marker = await rollbackStagedDurableMigration({ markerPath: paths.markerPath, migrationId: 'rollback-fixture', now: () => 200 });

    expect(marker).toMatchObject({ activeRoot: paths.sourceRoot, previousRoot: paths.targetRoot, rolledBackFrom: paths.targetRoot, activatedAt: 200 });
    expect(await resolveActiveDurableRoot(paths.sourceRoot, paths.markerPath)).toBe(paths.sourceRoot);
    expect(existsSync(paths.targetRoot)).toBe(true);
    expect(readFileSync(join(paths.sourceRoot, 'product-domain', 'state.json'))).toBeDefined();
  });
});
