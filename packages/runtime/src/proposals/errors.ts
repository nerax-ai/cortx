export type ActionProposalErrorCode =
  | 'proposal_not_found'
  | 'proposal_conflict'
  | 'proposal_expired'
  | 'proposal_invalidated'
  | 'proposal_not_approved'
  | 'proposal_execution_failed'
  | 'invalid_approval_channel'
  | 'authenticated_human_required';

export class ActionProposalError extends Error {
  readonly code: ActionProposalErrorCode;
  readonly proposalId?: string;

  constructor(code: ActionProposalErrorCode, message: string, proposalId?: string) {
    super(message);
    this.name = 'ActionProposalError';
    this.code = code;
    this.proposalId = proposalId;
  }
}
