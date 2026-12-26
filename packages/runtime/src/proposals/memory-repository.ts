import type { PortableActionProposal } from '@cortx-ai/sdk';
import { ActionProposalError } from './errors.js';
import type { ActionProposalCasExpectation, ActionProposalRepository } from './types.js';

export class MemoryActionProposalRepository implements ActionProposalRepository {
  readonly #proposals = new Map<string, PortableActionProposal>();

  async create(proposal: PortableActionProposal): Promise<PortableActionProposal> {
    if (this.#proposals.has(proposal.proposalId)) {
      throw new ActionProposalError('proposal_conflict', 'Action proposal already exists', proposal.proposalId);
    }
    const stored = cloneProposal(proposal);
    this.#proposals.set(stored.proposalId, stored);
    return cloneProposal(stored);
  }

  async get(proposalId: string): Promise<PortableActionProposal | undefined> {
    const proposal = this.#proposals.get(proposalId);
    return proposal ? cloneProposal(proposal) : undefined;
  }

  async list(): Promise<PortableActionProposal[]> {
    return [...this.#proposals.values()]
      .sort((left, right) => left.proposalId.localeCompare(right.proposalId))
      .map(cloneProposal);
  }

  async compareAndSwap(
    proposalId: string,
    expected: ActionProposalCasExpectation,
    next: PortableActionProposal,
  ): Promise<{ applied: boolean; proposal: PortableActionProposal }> {
    const current = this.#proposals.get(proposalId);
    if (!current) throw new ActionProposalError('proposal_not_found', 'Action proposal does not exist', proposalId);
    if (current.revision !== expected.revision || current.state !== expected.state) {
      return { applied: false, proposal: cloneProposal(current) };
    }
    const stored = cloneProposal(next);
    this.#proposals.set(proposalId, stored);
    return { applied: true, proposal: cloneProposal(stored) };
  }
}

export function cloneProposal(proposal: PortableActionProposal): PortableActionProposal {
  return structuredClone(proposal);
}
