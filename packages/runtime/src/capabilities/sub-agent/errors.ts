import type { PortableChildSessionStopCode } from '@cortx-ai/sdk';

export type ChildAgentDomainErrorCode =
  | PortableChildSessionStopCode
  | 'command_conflict'
  | 'forbidden'
  | 'invalid_request'
  | 'not_found'
  | 'profile_mismatch'
  | 'revision_conflict';

export class ChildAgentDomainError extends Error {
  readonly code: ChildAgentDomainErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ChildAgentDomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ChildAgentDomainError';
    this.code = code;
    this.details = details;
  }
}
