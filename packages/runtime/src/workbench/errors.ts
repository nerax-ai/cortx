export type WorkbenchDomainErrorCode =
  | 'action_admission_denied'
  | 'action_proposal_required'
  | 'artifact_not_found'
  | 'command_conflict'
  | 'invalid_request'
  | 'permission_denied'
  | 'revision_conflict'
  | 'workspace_provider_error'
  | 'workspace_save_committed_unconfirmed';

export class WorkbenchDomainError extends Error {
  readonly code: WorkbenchDomainErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: WorkbenchDomainErrorCode,
    message: string,
    options: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'WorkbenchDomainError';
    this.code = code;
    this.retryable = options.retryable ?? code === 'revision_conflict';
    this.details = options.details;
  }
}
