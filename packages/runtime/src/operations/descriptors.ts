import { OPERATION_ENVELOPE_SCHEMA_VERSION, type PortableOperationKindDescriptor } from '@cortx-ai/sdk';

export const OPERATION_KIND_DESCRIPTORS = {
  process: {
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
    kind: 'process',
    controls: { pause: false, resume: false, retry: true, cancel: true },
    transitions: processTransitions(),
    attentionRequired: { supported: true, waitsFor: ['approval', 'credential', 'trust', 'irreversible-confirmation'] },
    checkpoint: { supported: false },
    cancellationGuarantee: 'best-effort',
    retryIdempotency: 'new-attempt',
    resumability: 'same-runtime',
    ownership: 'session',
    resultSemantics: 'artifact-stream',
  },
  'plugin-mutation': {
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
    kind: 'plugin-mutation',
    controls: { pause: false, resume: false, retry: true, cancel: true },
    transitions: durableTransitions(),
    attentionRequired: { supported: true, waitsFor: ['approval', 'credential', 'trust', 'irreversible-confirmation'] },
    checkpoint: { supported: true, schema: 'operation.plugin-mutation.checkpoint.v1' },
    cancellationGuarantee: 'rollback-before-commit',
    retryIdempotency: 'command-id',
    resumability: 'durable-checkpoint',
    ownership: 'server-profile',
    resultSemantics: 'resource-change',
  },
  workflow: {
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
    kind: 'workflow',
    controls: { pause: true, resume: true, retry: true, cancel: true },
    transitions: durableTransitions(),
    attentionRequired: { supported: true, waitsFor: ['approval', 'credential', 'trust', 'irreversible-confirmation'] },
    checkpoint: { supported: true, schema: 'operation.workflow.checkpoint.v1' },
    cancellationGuarantee: 'cooperative',
    retryIdempotency: 'checkpointed',
    resumability: 'durable-checkpoint',
    ownership: 'workflow',
    resultSemantics: 'workflow-output',
  },
  import: {
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
    kind: 'import',
    controls: { pause: true, resume: true, retry: true, cancel: true },
    transitions: durableTransitions(),
    attentionRequired: { supported: true, waitsFor: ['approval', 'credential', 'trust', 'irreversible-confirmation'] },
    checkpoint: { supported: true, schema: 'operation.import.checkpoint.v1' },
    cancellationGuarantee: 'rollback-before-commit',
    retryIdempotency: 'checkpointed',
    resumability: 'durable-checkpoint',
    ownership: 'session',
    resultSemantics: 'import-summary',
  },
  export: {
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
    kind: 'export',
    controls: { pause: false, resume: false, retry: true, cancel: true },
    transitions: durableTransitions(),
    attentionRequired: { supported: true, waitsFor: ['approval', 'credential', 'trust', 'irreversible-confirmation'] },
    checkpoint: { supported: true, schema: 'operation.export.checkpoint.v1' },
    cancellationGuarantee: 'cooperative',
    retryIdempotency: 'checkpointed',
    resumability: 'durable-checkpoint',
    ownership: 'session',
    resultSemantics: 'export-artifact',
  },
} as const satisfies Record<string, PortableOperationKindDescriptor>;

export type FoundationOperationKind = keyof typeof OPERATION_KIND_DESCRIPTORS;

function processTransitions() {
  return {
    queued: ['running', 'waiting', 'attention_required', 'cancelled'],
    running: ['waiting', 'attention_required', 'succeeded', 'failed', 'cancelled'],
    waiting: ['running', 'attention_required', 'failed', 'cancelled'],
    attention_required: ['running', 'failed', 'cancelled'],
    paused: ['running', 'cancelled'],
    succeeded: [],
    failed: ['queued'],
    cancelled: ['queued'],
  } satisfies PortableOperationKindDescriptor['transitions'];
}

function durableTransitions() {
  return {
    queued: ['running', 'waiting', 'attention_required', 'cancelled'],
    running: ['waiting', 'attention_required', 'paused', 'succeeded', 'failed', 'cancelled'],
    waiting: ['running', 'attention_required', 'paused', 'failed', 'cancelled'],
    attention_required: ['running', 'paused', 'failed', 'cancelled'],
    paused: ['running', 'cancelled'],
    succeeded: [],
    failed: ['queued'],
    cancelled: ['queued'],
  } satisfies PortableOperationKindDescriptor['transitions'];
}
