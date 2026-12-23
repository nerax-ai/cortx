export const ACTOR_ENVELOPE_SCHEMA_VERSION = 1 as const;

export type PortableActorKind = 'human' | 'agent' | 'child-agent' | 'workflow' | 'automation' | 'server';
export type PortableExecutionProfile = 'standard' | 'full-access';

export interface PortableDelegationHop {
  actorId: string;
  kind: PortableActorKind;
  capabilities: string[];
}

export interface PortableActorEnvelope {
  schemaVersion: typeof ACTOR_ENVELOPE_SCHEMA_VERSION;
  actorId: string;
  kind: PortableActorKind;
  principalId: string;
  authenticated: boolean;
  capabilities: string[];
  delegationChain: PortableDelegationHop[];
  executionProfile: PortableExecutionProfile;
}
