import type { PortableAdminCommandResult } from '@cortx-ai/sdk/admin';

/** An accepted HTTP request is not necessarily a successful administration action. */
export function assertAdminActionSucceeded(result: PortableAdminCommandResult): void {
  if (result.kind === 'proposal') throw new Error(`Action Proposal ${result.proposal.proposalId} requires explicit human approval. No action was executed.`);
  if (result.operation.state !== 'succeeded') {
    throw new Error(`Operation ${result.operation.operationId} is ${result.operation.state}. ${result.operation.failure?.message ?? 'Refresh the inventory and check its status before retrying.'}`);
  }
}
