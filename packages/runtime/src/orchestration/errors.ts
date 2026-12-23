export type OrchestrationErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'forbidden'
  | 'revision_conflict'
  | 'command_conflict'
  | 'invalid_state'
  | 'attention_required';

export class OrchestrationDomainError extends Error {
  readonly code: OrchestrationErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: OrchestrationErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OrchestrationDomainError';
    this.code = code;
    this.details = details;
  }
}
