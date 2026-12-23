import type { PortableActorEnvelope } from './actor.js';
import type { PortableEffectFact } from './effect.js';
import type { PortableEgressDestination, PortableEgressPolicy } from './egress.js';
import type { PortableJsonValue, PortableResourceReference } from './common.js';
import type { PortableStructuredResult } from './result.js';

export const ACTION_PROPOSAL_SCHEMA_VERSION = 1 as const;

export type PortableActionProposalState =
  'proposed' | 'approved' | 'executing' | 'executed' | 'rejected' | 'expired' | 'execution-failed';

export interface PortableActionExecutionReceipt {
  receiptId: string;
  proposalId: string;
  actionHash: string;
  executedAt: number;
  result: PortableStructuredResult;
}

export interface PortableActionProposal {
  schemaVersion: typeof ACTION_PROPOSAL_SCHEMA_VERSION;
  proposalId: string;
  useCaseId: string;
  proposedBy: PortableActorEnvelope;
  parameters: PortableJsonValue;
  effects: PortableEffectFact[];
  revisions: PortableResourceReference[];
  destinations: PortableEgressDestination[];
  egress: PortableEgressPolicy;
  createdAt: number;
  expiresAt: number;
  actionHash: string;
  state: PortableActionProposalState;
  revision: number;
  approvedBy?: PortableActorEnvelope;
  approvedAt?: number;
  approvedActionHash?: string;
  executionReceipt?: PortableActionExecutionReceipt;
  failure?: { code: string; message: string };
}
