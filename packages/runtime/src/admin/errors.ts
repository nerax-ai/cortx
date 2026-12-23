export type AdminDomainErrorCode =
  | 'forbidden'
  | 'invalid_request'
  | 'not_found'
  | 'revision_conflict'
  | 'renewed_confirmation_required'
  | 'secret_not_found'
  | 'secret_custodian_unavailable'
  | 'profile_mismatch'
  | 'validation_failed'
  | 'operation_failed';

export class AdminDomainError extends Error {
  constructor(
    readonly code: AdminDomainErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AdminDomainError';
  }
}

