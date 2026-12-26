import { CHECKPOINT_FILE_FORMAT, CHECKPOINT_FILE_VERSION, decodeCheckpointFile } from './checkpoint-file.js';

export type DurableSchemaId =
  | 'agent-run-checkpoint'
  | 'artifact-store'
  | 'plugin-secret-state'
  | 'plugin-supply-state'
  | 'product-domain-state'
  | 'runtime-event-envelope'
  | 'runtime-session-snapshot'
  | 'runtime-sub-agent-session-snapshot'
  | 'agent-plugin-inventory';

export interface DurableSchemaEvidence {
  path: string;
  symbol: string;
}

export interface DurableMigrationManifestEntry {
  id: DurableSchemaId;
  currentVersion: number;
  supportedVersions: readonly number[];
  versionWhenMarkerAbsent?: number;
  sourceOwner: '@cortx-ai/runtime' | '@cortx-ai/sdk' | '@nerax-ai/plugin';
  sourcePattern: string;
  fileFormat?: { format: string; version: number };
  evidence: readonly DurableSchemaEvidence[];
}

export const DURABLE_MIGRATION_MANIFEST = [
  {
    id: 'agent-run-checkpoint',
    currentVersion: 1,
    supportedVersions: [1],
    sourceOwner: '@cortx-ai/sdk',
    sourcePattern: '{runtime/,}checkpoints/*.json',
    fileFormat: { format: CHECKPOINT_FILE_FORMAT, version: CHECKPOINT_FILE_VERSION },
    evidence: [
      { path: 'packages/sdk/src/runtime.ts', symbol: 'AGENT_RUN_CHECKPOINT_SCHEMA_VERSION' },
      { path: 'packages/runtime/src/durable/migrations.ts', symbol: 'parseAgentRunCheckpoint' },
      { path: 'packages/runtime/src/durable/checkpoint-file.ts', symbol: 'decodeCheckpointFile' },
    ],
  },
  {
    id: 'artifact-store',
    currentVersion: 1,
    supportedVersions: [1],
    sourceOwner: '@cortx-ai/runtime',
    sourcePattern: 'artifacts/state.json',
    evidence: [
      { path: 'packages/runtime/src/artifacts/repository.ts', symbol: 'ARTIFACT_STORE_SCHEMA_VERSION' },
      { path: 'packages/runtime/src/artifacts/repository.ts', symbol: 'FileArtifactRepository' },
    ],
  },
  {
    id: 'plugin-secret-state',
    currentVersion: 1,
    supportedVersions: [1],
    sourceOwner: '@nerax-ai/plugin',
    sourcePattern: 'plugin-domains/*/secrets/secrets.json',
    evidence: [{ path: '../nerax/packages/plugin/src/registry-storage.ts', symbol: 'FileSecretsState' }],
  },
  {
    id: 'plugin-supply-state',
    currentVersion: 2,
    supportedVersions: [0, 1, 2],
    versionWhenMarkerAbsent: 0,
    sourceOwner: '@nerax-ai/plugin',
    sourcePattern: 'plugin-domains/*/desired-state/*.json',
    evidence: [
      { path: '../nerax/packages/plugin/src/supply/state-store.ts', symbol: 'SUPPLY_STATE_SCHEMA_VERSION' },
      { path: '../nerax/packages/plugin/src/supply/state-store.ts', symbol: 'normalizeSupplyState' },
    ],
  },
  {
    id: 'product-domain-state',
    currentVersion: 4,
    supportedVersions: [1, 2, 3, 4],
    sourceOwner: '@cortx-ai/runtime',
    sourcePattern: 'product-domain/state.json',
    evidence: [
      { path: 'packages/runtime/src/projects/types.ts', symbol: 'PRODUCT_DOMAIN_STORE_SCHEMA_VERSION' },
      { path: 'packages/runtime/src/projects/file-repository.ts', symbol: 'parseProductDomainSnapshot' },
    ],
  },
  {
    id: 'runtime-event-envelope',
    currentVersion: 1,
    supportedVersions: [0, 1],
    sourceOwner: '@cortx-ai/runtime',
    sourcePattern: '{runtime/,}events/*/*.json',
    evidence: [
      { path: 'packages/runtime/src/durable/types.ts', symbol: 'RUNTIME_EVENT_ENVELOPE_SNAPSHOT_SCHEMA_VERSION' },
      { path: 'packages/runtime/src/durable/migrations.ts', symbol: 'parseRuntimeEventEnvelopeSnapshot' },
    ],
  },
  {
    id: 'runtime-session-snapshot',
    currentVersion: 3,
    supportedVersions: [0, 1, 2, 3],
    sourceOwner: '@cortx-ai/runtime',
    sourcePattern: '{runtime/,}sessions/*.json',
    evidence: [
      { path: 'packages/runtime/src/durable/types.ts', symbol: 'RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION' },
      { path: 'packages/runtime/src/durable/migrations.ts', symbol: 'parseRuntimeSessionSnapshot' },
    ],
  },
  {
    id: 'runtime-sub-agent-session-snapshot',
    currentVersion: 1,
    supportedVersions: [0, 1],
    sourceOwner: '@cortx-ai/runtime',
    sourcePattern: '{runtime/,}sub-agents/*/*.json',
    evidence: [
      { path: 'packages/runtime/src/durable/types.ts', symbol: 'RUNTIME_SUB_AGENT_SESSION_SNAPSHOT_SCHEMA_VERSION' },
      { path: 'packages/runtime/src/durable/migrations.ts', symbol: 'parseRuntimeSubAgentSessionSnapshot' },
    ],
  },
  {
    id: 'agent-plugin-inventory',
    currentVersion: 3,
    supportedVersions: [0, 1, 2, 3],
    versionWhenMarkerAbsent: 0,
    sourceOwner: '@cortx-ai/runtime',
    sourcePattern: '{agent-plugins/registry.json,skill-packs.json,skill-packs/registry.json}',
    evidence: [
      {
        path: 'packages/runtime/src/assets/agent-plugin-registry.ts',
        symbol: 'AGENT_PLUGIN_INVENTORY_SCHEMA_VERSION',
      },
      { path: 'packages/runtime/src/assets/agent-plugin-registry.ts', symbol: 'parseAgentPluginInventory' },
      { path: 'packages/runtime/src/assets/legacy-plugin-data.ts', symbol: 'readLegacyPluginRecords' },
    ],
  },
] as const satisfies readonly DurableMigrationManifestEntry[];

export type DurableMigrationPreflightErrorCode =
  'invalid_json' | 'invalid_schema_marker' | 'unknown_schema' | 'unsupported_schema_version';

export class DurableMigrationPreflightError extends Error {
  readonly code: DurableMigrationPreflightErrorCode;
  readonly schemaId: string;
  readonly detectedVersion?: number;
  readonly supportedVersions: readonly number[];

  constructor(input: {
    code: DurableMigrationPreflightErrorCode;
    schemaId: string;
    message: string;
    detectedVersion?: number;
    supportedVersions?: readonly number[];
  }) {
    super(input.message);
    this.name = 'DurableMigrationPreflightError';
    this.code = input.code;
    this.schemaId = input.schemaId;
    this.detectedVersion = input.detectedVersion;
    this.supportedVersions = input.supportedVersions ?? [];
  }
}

export interface DurableMigrationPreflightInput {
  schemaId: string;
  sourceBytes: Uint8Array;
}

export interface DurableMigrationPreflightResult {
  schemaId: DurableSchemaId;
  sourceVersion: number;
  targetVersion: number;
  sourceBytes: Uint8Array;
}

export function preflightDurableMigrationSource(
  input: DurableMigrationPreflightInput,
): DurableMigrationPreflightResult {
  const entry = DURABLE_MIGRATION_MANIFEST.find((candidate) => candidate.id === input.schemaId);
  if (!entry) {
    throw new DurableMigrationPreflightError({
      code: 'unknown_schema',
      schemaId: input.schemaId,
      message: `Unknown durable schema: ${input.schemaId}`,
    });
  }

  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.sourceBytes.slice())) as unknown;
  } catch {
    throw new DurableMigrationPreflightError({
      code: 'invalid_json',
      schemaId: entry.id,
      message: `Durable source is not valid UTF-8 JSON: ${entry.id}`,
      supportedVersions: entry.supportedVersions,
    });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DurableMigrationPreflightError({
      code: 'invalid_schema_marker',
      schemaId: entry.id,
      message: `Durable source must be an object: ${entry.id}`,
      supportedVersions: entry.supportedVersions,
    });
  }

  if (entry.id === 'agent-run-checkpoint') {
    try { value = decodeCheckpointFile(value); } catch {
      throw new DurableMigrationPreflightError({
        code: 'invalid_schema_marker', schemaId: entry.id,
        message: 'Invalid or unsupported checkpoint file envelope', supportedVersions: entry.supportedVersions,
      });
    }
  }
  const marker = (value as Record<string, unknown>).schemaVersion;
  const sourceVersion =
    marker === undefined && 'versionWhenMarkerAbsent' in entry ? entry.versionWhenMarkerAbsent : marker;
  if (typeof sourceVersion !== 'number' || !Number.isInteger(sourceVersion) || sourceVersion < 0) {
    throw new DurableMigrationPreflightError({
      code: 'invalid_schema_marker',
      schemaId: entry.id,
      message: `Durable source has an invalid schemaVersion: ${entry.id}`,
      supportedVersions: entry.supportedVersions,
    });
  }
  if (!(entry.supportedVersions as readonly number[]).includes(sourceVersion)) {
    throw new DurableMigrationPreflightError({
      code: 'unsupported_schema_version',
      schemaId: entry.id,
      detectedVersion: sourceVersion,
      supportedVersions: entry.supportedVersions,
      message: `Unsupported ${entry.id} schemaVersion ${sourceVersion}; supported: ${entry.supportedVersions.join(', ')}`,
    });
  }

  return {
    schemaId: entry.id,
    sourceVersion,
    targetVersion: entry.currentVersion,
    sourceBytes: input.sourceBytes,
  };
}
