import type { PortableJsonValue, PortableResourceReference } from './common.js';

export const OPERATION_ENVELOPE_SCHEMA_VERSION = 1 as const;

export type PortableOperationState =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'attention_required'
  | 'paused'
  | 'succeeded'
  | 'failed'
  | 'cancelled';
export type PortableOperationControl = 'pause' | 'resume' | 'retry' | 'cancel';

export interface PortableOperationProgress {
  completed: number;
  total?: number;
  unit?: string;
  message?: string;
}

export interface PortableOperationEnvelope {
  schemaVersion: typeof OPERATION_ENVELOPE_SCHEMA_VERSION;
  operationId: string;
  kind: string;
  revision: number;
  state: PortableOperationState;
  owner: PortableResourceReference;
  createdAt: number;
  updatedAt: number;
  progress?: PortableOperationProgress;
  checkpoint?: { schema: string; value: PortableJsonValue };
  resultArtifacts: PortableResourceReference[];
  failure?: { code: string; message: string; retryable: boolean };
}

export interface PortableOperationKindDescriptor {
  schemaVersion: typeof OPERATION_ENVELOPE_SCHEMA_VERSION;
  kind: string;
  controls: Record<PortableOperationControl, boolean>;
  transitions: Record<PortableOperationState, PortableOperationState[]>;
  attentionRequired: {
    supported: boolean;
    waitsFor: Array<'approval' | 'credential' | 'trust' | 'irreversible-confirmation'>;
  };
  checkpoint: { supported: boolean; schema?: string };
  cancellationGuarantee: 'unsupported' | 'best-effort' | 'cooperative' | 'rollback-before-commit';
  retryIdempotency: 'unsupported' | 'command-id' | 'checkpointed' | 'new-attempt';
  resumability: 'not-resumable' | 'same-runtime' | 'durable-checkpoint';
  ownership: 'session' | 'server-profile' | 'workflow';
  resultSemantics: 'artifact-stream' | 'resource-change' | 'workflow-output' | 'import-summary' | 'export-artifact';
}
