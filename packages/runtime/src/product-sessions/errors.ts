export type ProductDomainErrorCode =
  | 'command_conflict'
  | 'forbidden'
  | 'invalid_request'
  | 'invalid_state'
  | 'invalid_workspace'
  | 'profile_mismatch'
  | 'project_not_found'
  | 'revision_conflict'
  | 'session_already_registered'
  | 'session_not_found';

export class ProductDomainError extends Error {
  readonly code: ProductDomainErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ProductDomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ProductDomainError';
    this.code = code;
    this.details = details;
  }
}
