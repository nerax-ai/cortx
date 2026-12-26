# Cortx persistence migration and operator recovery

This document describes the sole persistence migration model after the breaking `0.2.0` refactor. Migration does not rewrite the original directory in place or depend on temporary state in a Web browser.

## Migration boundaries

`DURABLE_MIGRATION_MANIFEST` defines the supported scope in code: Project/Session product state (including conversion of historical Task data), Runtime Session, Event, sub-agent snapshot, checkpoint, Artifact, Agent Plugin inventory, and Nerax plugin secret/supply state. Unknown schemas for known records, corrupt JSON, actual foreign-key mismatches and unsupported versions all fail loudly.

The migration source must be an isolated copy. A typical project source root is `<project>/.cortx`, with Runtime data in `runtime/**` and Agent Plugin inventory in `agent-plugins/registry.json`. Historical `skill-packs/registry.json` and `skill-packs.json` are also recognized. Tests use an isolated layout and do not read or rewrite a user's live `.cortx`.

Inventory is converted only into schema 2 installation metadata; resource source directories are neither read nor executed. The migration target preserves each file's original relative path. The default read order is `agent-plugins/registry.json`, historical `skill-packs/registry.json`, then historical `skill-packs.json`; the next is tried only when a file does not exist. They are not merged and corruption is not concealed. When another path is explicitly configured, only that path is read and written. Old `skill-pack.json` is no longer an active schema and is copied byte-for-byte as an ordinary historical file, including unparseable old declarations.

Historical Session `skillPacks` are converted only to internal `legacySkillPackReferences`, preserving existing `skillPaths`, history and metadata without resolving sources or automatically mounting them as new Plugins. They may be names, paths or installation IDs; missing references do not block migration. New Plugin references continue to use the separate `plugins` field.

## Staged copy-on-write procedure

1. Stop writes to the source root and copy `<project>/.cortx` to an isolated source directory.
2. Call `runStagedDurableMigration()`; the target must be a versioned sibling of the source directory.
3. The runner performs manifest preflight on each known record, writes the target, and records resumable progress in `target/.migration/state.json`.
4. The runner validates actual references such as Project, Session, Event, Artifact and the runtime-domain references of Extension administration state. For Agent Plugins it counts inventory only; historical pack references are not treated as strong foreign keys.
5. The runner recalculates the source tree digest and refuses activation if source bytes have changed.
6. It writes a durable report, then writes the single activation marker via atomic rename.
7. On startup, Server reads the marker with `resolveActiveDurableRoot()` and composes product repositories, Runtime durable store, Agent Plugin inventory and administration state under the same active root.

Minimal invocation:

```ts
import { runStagedDurableMigration } from '@cortx-ai/runtime';

const report = await runStagedDurableMigration({
  sourceRoot: '/tmp/my-project.cortx-source',
  targetRoot: '/tmp/my-project.cortx-schema-v2',
  markerPath: '/tmp/.cortx.active-schema.json',
  targetSchemaVersion: 2,
  migrationId: 'project-2026-09-01-v2',
});
```

The report contains only paths, schema versions, digests, status and reference counts, not Provider secrets, API keys, file contents or user conversations.

## Startup and rollback

The default marker is `.cortx.active-schema.json`, a sibling of the product root. `CORTX_PRODUCT_STORAGE_MARKER` can specify an absolute path instead. `CORTX_DURABLE_DIR` can still explicitly override the Runtime durable store; when using it, the operator must ensure it belongs to the same migration batch as the active product root.

Rollback only moves the activation pointer; it neither deletes the target nor rewrites the source:

```ts
import { rollbackStagedDurableMigration } from '@cortx-ai/runtime';

await rollbackStagedDurableMigration({
  markerPath: '/tmp/.cortx.active-schema.json',
  migrationId: 'project-2026-09-01-v2',
});
```

Restart Server after rollback. Retain both the original source directory and migration report until the operator has completed export or confirmed the new version is stable.

## Troubleshooting

| Error | Action |
| --- | --- |
| `preflight_failed` | Repair or export the named records; do not delete the source directory. |
| `reference_validation_failed` | Repair the mismatched Project/Session/Artifact/runtime-domain and other references in the report, then retry with the same migration ID. |
| `interrupted` | Retain the target's `.migration/state.json` and retry with the same source, target, schema and migration ID. |
| `target_conflict` | Do not take over another migration's staging root; choose a new sibling or restore the original migration ID. |
| `source_changed` | Freeze and copy the source root again, then start a new migration ID. |
| `activation_invalid` | Check the marker's source, whether the active root exists and whether the marker was externally corrupted; roll back to the source if necessary. |

No failure may automatically clear Runtime, recreate an empty Project or silently skip records that cannot be migrated.

## Release evidence

- `packages/runtime/tests/staged-migration.test.ts`: real directory layout, interruption recovery, wrong versions, reference mismatches, byte-identical source, atomic activation and rollback.
- `tests/capability-parity.test.ts`: zero `planned` and zero placeholder-only rows in the capability matrix.
- `packages/web/e2e/release-contract.test.ts` and `bun run test:web-e2e`: real production pages, 19 focused suites/155 fixed browser assertions, four layout sizes and 320 reflow, using a locally controlled Provider. This does not prove completion of historical AE1–AE26; Runtime/HTTP/migration requirements must each be checked against their test results and cannot be inferred from browser flow labels.
