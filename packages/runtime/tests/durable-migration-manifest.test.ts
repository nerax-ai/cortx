import { describe, expect, test } from 'bun:test';
import { serializeCheckpointFile } from '../src/durable/checkpoint-file';
import {
  DURABLE_MIGRATION_MANIFEST,
  DurableMigrationPreflightError,
  preflightDurableMigrationSource,
} from '../src/index';

describe('durable migration support manifest', () => {
  test('preflights the versioned checkpoint envelope and rejects unknown disk versions', () => {
    const value = serializeCheckpointFile({ schemaVersion: 1, sessionId: 's1', iteration: 1, kind: 'terminal',
      state: { terminal: true, phase: 'completion', lastEvent: { type: 'done' }, messages: [] } });
    const encoded = JSON.parse(JSON.stringify(value));
    expect(encoded.schemaVersion).toBeUndefined(); // Old logical-schema readers reject the envelope.
    const sourceBytes = new TextEncoder().encode(JSON.stringify(encoded));
    expect(preflightDurableMigrationSource({ schemaId: 'agent-run-checkpoint', sourceBytes })).toMatchObject({ sourceVersion: 1, targetVersion: 1 });
    encoded.version = 2;
    expect(() => preflightDurableMigrationSource({ schemaId: 'agent-run-checkpoint', sourceBytes: new TextEncoder().encode(JSON.stringify(encoded)) })).toThrow(DurableMigrationPreflightError);
  });

  test('enumerates every currently supported persisted schema family from code evidence', () => {
    expect(
      DURABLE_MIGRATION_MANIFEST.map((entry) => [entry.id, entry.currentVersion, entry.supportedVersions]),
    ).toEqual([
      ['agent-run-checkpoint', 1, [1]],
      ['artifact-store', 1, [1]],
      ['plugin-secret-state', 1, [1]],
      ['plugin-supply-state', 2, [0, 1, 2]],
      ['product-domain-state', 4, [1, 2, 3, 4]],
      ['runtime-event-envelope', 1, [0, 1]],
      ['runtime-session-snapshot', 3, [0, 1, 2, 3]],
      ['runtime-sub-agent-session-snapshot', 1, [0, 1]],
      ['agent-plugin-inventory', 3, [0, 1, 2, 3]],
    ]);
    expect(DURABLE_MIGRATION_MANIFEST.every((entry) => entry.evidence.length > 0)).toBe(true);
  });

  test('preflights a supported schema without changing source bytes', () => {
    const sourceBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, sessionId: 's1' }));
    const before = sourceBytes.slice();

    const result = preflightDurableMigrationSource({ schemaId: 'agent-run-checkpoint', sourceBytes });

    expect(result).toEqual({
      schemaId: 'agent-run-checkpoint',
      sourceVersion: 1,
      targetVersion: 1,
      sourceBytes,
    });
    expect(sourceBytes).toEqual(before);
  });

  test('rejects an unknown version with a typed diagnostic and leaves source bytes untouched', () => {
    const sourceBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 999, id: 's1' }));
    const before = sourceBytes.slice();

    expect(() => preflightDurableMigrationSource({ schemaId: 'runtime-session-snapshot', sourceBytes })).toThrow(
      DurableMigrationPreflightError,
    );
    try {
      preflightDurableMigrationSource({ schemaId: 'runtime-session-snapshot', sourceBytes });
    } catch (error) {
      expect(error).toMatchObject({
        code: 'unsupported_schema_version',
        schemaId: 'runtime-session-snapshot',
        detectedVersion: 999,
        supportedVersions: [0, 1, 2, 3],
      });
    }
    expect(sourceBytes).toEqual(before);
  });

  test('rejects an unknown schema family with a typed diagnostic and leaves source bytes untouched', () => {
    const sourceBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1 }));
    const before = sourceBytes.slice();

    try {
      preflightDurableMigrationSource({ schemaId: 'future-project-schema', sourceBytes });
      throw new Error('Expected unknown schema rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(DurableMigrationPreflightError);
      expect(error).toMatchObject({
        code: 'unknown_schema',
        schemaId: 'future-project-schema',
        supportedVersions: [],
      });
    }
    expect(sourceBytes).toEqual(before);
  });
});
