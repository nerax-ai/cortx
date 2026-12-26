import {
  OPERATION_ENVELOPE_SCHEMA_VERSION,
  type PortableOperationControl,
  type PortableOperationEnvelope,
  type PortableOperationKindDescriptor,
  type PortableResourceReference,
} from '@cortx-ai/sdk';

export type OperationTransitionErrorCode =
  'descriptor_mismatch' | 'revision_conflict' | 'unsupported_control' | 'invalid_state';

export class OperationTransitionError extends Error {
  readonly code: OperationTransitionErrorCode;
  readonly operationKind: string;
  readonly control: PortableOperationControl;

  constructor(
    code: OperationTransitionErrorCode,
    message: string,
    operationKind: string,
    control: PortableOperationControl,
  ) {
    super(message);
    this.name = 'OperationTransitionError';
    this.code = code;
    this.operationKind = operationKind;
    this.control = control;
  }
}

export interface CreateOperationInput {
  operationId: string;
  kind: string;
  owner: PortableResourceReference;
  now?: number;
}

export interface OperationControlInput {
  control: PortableOperationControl;
  expectedRevision: number;
  now?: number;
}

export function createOperation(input: CreateOperationInput): PortableOperationEnvelope {
  const now = input.now ?? Date.now();
  return {
    schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
    operationId: input.operationId,
    kind: input.kind,
    revision: 1,
    state: 'queued',
    owner: structuredClone(input.owner),
    createdAt: now,
    updatedAt: now,
    progress: { completed: 0 },
    resultArtifacts: [],
  };
}

export function applyOperationControl(
  operation: PortableOperationEnvelope,
  descriptor: PortableOperationKindDescriptor,
  input: OperationControlInput,
): PortableOperationEnvelope {
  if (operation.kind !== descriptor.kind) {
    throw new OperationTransitionError(
      'descriptor_mismatch',
      `Descriptor ${descriptor.kind} cannot control ${operation.kind}`,
      operation.kind,
      input.control,
    );
  }
  if (operation.revision !== input.expectedRevision) {
    throw new OperationTransitionError(
      'revision_conflict',
      `Expected Operation revision ${input.expectedRevision}, received ${operation.revision}`,
      operation.kind,
      input.control,
    );
  }
  if (!descriptor.controls[input.control]) {
    throw new OperationTransitionError(
      'unsupported_control',
      `${operation.kind} does not support ${input.control}`,
      operation.kind,
      input.control,
    );
  }

  const state = nextState(operation, input.control);
  return {
    ...structuredClone(operation),
    state,
    revision: operation.revision + 1,
    updatedAt: input.now ?? Date.now(),
  };
}

function nextState(
  operation: PortableOperationEnvelope,
  control: PortableOperationControl,
): PortableOperationEnvelope['state'] {
  if (control === 'pause' && (operation.state === 'running' || operation.state === 'waiting')) return 'paused';
  if (control === 'resume' && (operation.state === 'paused' || operation.state === 'waiting' || operation.state === 'attention_required')) return 'running';
  if (control === 'retry' && (operation.state === 'failed' || operation.state === 'cancelled')) return 'queued';
  if (control === 'cancel' && ['queued', 'running', 'waiting', 'attention_required', 'paused'].includes(operation.state)) return 'cancelled';
  throw new OperationTransitionError(
    'invalid_state',
    `Cannot ${control} ${operation.kind} while it is ${operation.state}`,
    operation.kind,
    control,
  );
}
