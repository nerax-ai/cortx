import { randomUUID } from 'node:crypto';
import {
  ACTION_PROPOSAL_SCHEMA_VERSION,
  type PortableActionExecutionReceipt,
  type PortableActionProposal,
  type PortableStructuredResult,
} from '@cortx-ai/sdk';
import { isAuthenticatedHuman } from '../actors/index.js';
import { normalizeEgressPolicy, normalizeDestination } from '../policy/egress.js';
import { ActionProposalError } from './errors.js';
import { hashActionProposal } from './hash.js';
import type {
  ActionProposalBinding,
  ActionProposalRepository,
  ApproveActionProposalInput,
  ProposeActionInput,
} from './types.js';

export interface ActionProposalServiceOptions {
  now?: () => number;
  createId?: () => string;
  executionWaitMs?: number;
}

export class ActionProposalService {
  readonly #repository: ActionProposalRepository;
  readonly #now: () => number;
  readonly #createId: () => string;
  readonly #executionWaitMs: number;
  readonly #executions = new Map<string, Promise<PortableActionExecutionReceipt>>();

  constructor(repository: ActionProposalRepository, options: ActionProposalServiceOptions = {}) {
    this.#repository = repository;
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? randomUUID;
    this.#executionWaitMs = options.executionWaitMs ?? 5_000;
  }

  async propose(input: ProposeActionInput): Promise<PortableActionProposal> {
    const now = this.#now();
    if (!Number.isFinite(input.expiresAt) || input.expiresAt <= now) {
      throw new ActionProposalError(
        'proposal_expired',
        'Action proposal expiry must be in the future',
        input.proposalId,
      );
    }
    const binding = normalizeBinding(input.binding);
    const proposalId = input.proposalId ?? this.#createId();
    return this.#repository.create({
      schemaVersion: ACTION_PROPOSAL_SCHEMA_VERSION,
      proposalId,
      useCaseId: input.useCaseId,
      proposedBy: structuredClone(input.actor),
      parameters: structuredClone(binding.parameters),
      effects: structuredClone(binding.effects),
      revisions: structuredClone(binding.revisions),
      destinations: structuredClone(binding.destinations),
      egress: structuredClone(binding.egress),
      createdAt: now,
      expiresAt: input.expiresAt,
      actionHash: hashActionProposal(input.useCaseId, binding),
      state: 'proposed',
      revision: 1,
    });
  }

  async approve(proposalId: string, input: ApproveActionProposalInput): Promise<PortableActionProposal> {
    if (!isAuthenticatedHuman(input.actor)) {
      throw new ActionProposalError(
        'authenticated_human_required',
        'Action Proposal approval requires an authenticated human actor',
        proposalId,
      );
    }
    if (input.interaction.kind !== 'action-proposal-approval' || input.interaction.proposalId !== proposalId) {
      throw new ActionProposalError(
        'invalid_approval_channel',
        'Ordinary question answers cannot approve an Action Proposal',
        proposalId,
      );
    }
    const proposal = await this.#require(proposalId);
    await this.#assertNotExpired(proposal);
    if (input.expectedActionHash !== proposal.actionHash) {
      throw new ActionProposalError(
        'proposal_invalidated',
        'Action Proposal contents changed before approval',
        proposalId,
      );
    }
    if (['approved', 'executing', 'executed'].includes(proposal.state) && proposal.approvedActionHash === proposal.actionHash) return proposal;
    if (proposal.state !== 'proposed') {
      throw new ActionProposalError(
        'proposal_conflict',
        `Cannot approve proposal in state ${proposal.state}`,
        proposalId,
      );
    }
    const next: PortableActionProposal = {
      ...proposal,
      state: 'approved',
      revision: proposal.revision + 1,
      approvedBy: structuredClone(input.actor),
      approvedAt: this.#now(),
      approvedActionHash: proposal.actionHash,
    };
    const result = await this.#repository.compareAndSwap(
      proposalId,
      { revision: proposal.revision, state: 'proposed' },
      next,
    );
    if (!result.applied) return this.approve(proposalId, input);
    return result.proposal;
  }

  async execute(
    proposalId: string,
    binding: ActionProposalBinding,
    executor: () => Promise<PortableStructuredResult>,
  ): Promise<PortableActionExecutionReceipt> {
    const proposal = await this.#require(proposalId);
    const actionHash = hashActionProposal(proposal.useCaseId, normalizeBinding(binding));
    if (actionHash !== proposal.actionHash || proposal.approvedActionHash !== proposal.actionHash) {
      throw new ActionProposalError(
        'proposal_invalidated',
        'Parameters, effects, revision, destination or egress changed after approval',
        proposalId,
      );
    }
    if (proposal.state === 'executed' && proposal.executionReceipt) return structuredClone(proposal.executionReceipt);
    await this.#assertNotExpired(proposal);
    if (proposal.state === 'execution-failed') {
      throw new ActionProposalError(
        'proposal_execution_failed',
        'Action Proposal reached an uncertain execution failure and cannot be replayed automatically',
        proposalId,
      );
    }
    if (proposal.state === 'executing') {
      const inFlight = this.#executions.get(proposalId);
      if (inFlight) return inFlight;
      return this.#waitForReceipt(proposalId);
    }
    if (proposal.state !== 'approved') {
      throw new ActionProposalError(
        'proposal_not_approved',
        `Cannot execute proposal in state ${proposal.state}`,
        proposalId,
      );
    }

    const executing: PortableActionProposal = {
      ...proposal,
      state: 'executing',
      revision: proposal.revision + 1,
    };
    const claimed = await this.#repository.compareAndSwap(
      proposalId,
      { revision: proposal.revision, state: 'approved' },
      executing,
    );
    if (!claimed.applied) return this.execute(proposalId, binding, executor);

    const execution = this.#finishExecution(claimed.proposal, executor);
    this.#executions.set(proposalId, execution);
    try {
      return await execution;
    } finally {
      this.#executions.delete(proposalId);
    }
  }

  async #finishExecution(
    proposal: PortableActionProposal,
    executor: () => Promise<PortableStructuredResult>,
  ): Promise<PortableActionExecutionReceipt> {
    try {
      const result = await executor();
      const receipt: PortableActionExecutionReceipt = {
        receiptId: this.#createId(),
        proposalId: proposal.proposalId,
        actionHash: proposal.actionHash,
        executedAt: this.#now(),
        result: structuredClone(result),
      };
      const executed: PortableActionProposal = {
        ...proposal,
        state: 'executed',
        revision: proposal.revision + 1,
        executionReceipt: receipt,
      };
      const stored = await this.#repository.compareAndSwap(
        proposal.proposalId,
        { revision: proposal.revision, state: 'executing' },
        executed,
      );
      if (!stored.applied || !stored.proposal.executionReceipt) {
        throw new ActionProposalError('proposal_conflict', 'Action Proposal receipt CAS failed', proposal.proposalId);
      }
      return structuredClone(stored.proposal.executionReceipt);
    } catch (error) {
      if (error instanceof ActionProposalError) throw error;
      const failed: PortableActionProposal = {
        ...proposal,
        state: 'execution-failed',
        revision: proposal.revision + 1,
        failure: { code: 'executor_failed', message: error instanceof Error ? error.message : String(error) },
      };
      await this.#repository.compareAndSwap(
        proposal.proposalId,
        { revision: proposal.revision, state: 'executing' },
        failed,
      );
      throw error;
    }
  }

  async #require(proposalId: string): Promise<PortableActionProposal> {
    const proposal = await this.#repository.get(proposalId);
    if (!proposal) throw new ActionProposalError('proposal_not_found', 'Action proposal does not exist', proposalId);
    return proposal;
  }

  async #waitForReceipt(proposalId: string): Promise<PortableActionExecutionReceipt> {
    const deadline = Date.now() + this.#executionWaitMs;
    while (Date.now() < deadline) {
      const proposal = await this.#require(proposalId);
      if (proposal.state === 'executed' && proposal.executionReceipt) {
        return structuredClone(proposal.executionReceipt);
      }
      if (proposal.state === 'execution-failed') {
        throw new ActionProposalError(
          'proposal_execution_failed',
          'Action Proposal execution failed before a receipt was committed',
          proposalId,
        );
      }
      if (proposal.state !== 'executing') {
        throw new ActionProposalError('proposal_conflict', `Proposal changed to ${proposal.state}`, proposalId);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }
    throw new ActionProposalError(
      'proposal_conflict',
      'Timed out waiting for the durable Action Proposal receipt',
      proposalId,
    );
  }

  async #assertNotExpired(proposal: PortableActionProposal): Promise<void> {
    // Expiry limits admission, not an execution already claimed by CAS. Changing
    // executing would strand its physical effect without a committed receipt.
    if (proposal.state !== 'proposed' && proposal.state !== 'approved' && proposal.state !== 'expired') return;
    if (this.#now() < proposal.expiresAt) return;
    if (proposal.state !== 'expired') {
      const expired = { ...proposal, state: 'expired' as const, revision: proposal.revision + 1 };
      await this.#repository.compareAndSwap(
        proposal.proposalId,
        { revision: proposal.revision, state: proposal.state },
        expired,
      );
    }
    throw new ActionProposalError('proposal_expired', 'Action Proposal approval has expired', proposal.proposalId);
  }
}

function normalizeBinding(binding: ActionProposalBinding): ActionProposalBinding {
  return {
    parameters: structuredClone(binding.parameters),
    effects: structuredClone(binding.effects),
    revisions: structuredClone(binding.revisions),
    destinations: binding.destinations.map(normalizeDestination),
    egress: normalizeEgressPolicy(binding.egress),
  };
}
