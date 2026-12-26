import type {
  PortableActionProposal,
  PortableActorEnvelope,
  PortableEffectFact,
  PortableEgressDestination,
  PortableEgressPolicy,
  PortableJsonValue,
  PortableResourceReference,
} from '@cortx-ai/sdk';

export interface ActionProposalBinding {
  parameters: PortableJsonValue;
  effects: PortableEffectFact[];
  revisions: PortableResourceReference[];
  destinations: PortableEgressDestination[];
  egress: PortableEgressPolicy;
}

export interface ProposeActionInput {
  proposalId?: string;
  useCaseId: string;
  actor: PortableActorEnvelope;
  binding: ActionProposalBinding;
  expiresAt: number;
}

export type ActionProposalApprovalInteraction =
  | { kind: 'action-proposal-approval'; proposalId: string }
  | { kind: 'question-answer'; requestId: string; answer: string };

export interface ApproveActionProposalInput {
  actor: PortableActorEnvelope;
  interaction: ActionProposalApprovalInteraction;
  expectedActionHash: string;
}

export interface ActionProposalCasExpectation {
  revision: number;
  state: PortableActionProposal['state'];
}

export interface ActionProposalRepository {
  create(proposal: PortableActionProposal): Promise<PortableActionProposal>;
  get(proposalId: string): Promise<PortableActionProposal | undefined>;
  list(): Promise<PortableActionProposal[]>;
  compareAndSwap(
    proposalId: string,
    expected: ActionProposalCasExpectation,
    next: PortableActionProposal,
  ): Promise<{ applied: boolean; proposal: PortableActionProposal }>;
}
