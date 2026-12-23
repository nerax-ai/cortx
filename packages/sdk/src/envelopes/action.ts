import type { PortableEffectFact } from './effect.js';
import type { PortableEgressPolicy } from './egress.js';

export interface PortableSchemaReference {
  id: string;
  version: number;
}

export type PortableActionCommandClass = 'create' | 'mutation';
export type PortableAgentActionClass = 'direct' | 'proposal' | 'human-only';
export type PortableApprovalPolicy = 'none' | 'authenticated-human';
export type PortableUnattendedEligibility = 'allowed' | 'attention-required' | 'denied';
export type PortableActionResumability = 'not-resumable' | 'operation-managed';
export type PortableScopePresence = 'required' | 'optional';
export type PortableScopeRevision = 'none' | 'optional' | 'required';

export interface PortableScopeRequirement {
  kind: string;
  presence: PortableScopePresence;
  revision: PortableScopeRevision;
}

export type PortableVersionFence = { kind: 'runtime-incarnation' } | { kind: 'scope-revision'; scope: string };

export interface PortableActionDescriptor {
  useCaseId: string;
  inputSchema: PortableSchemaReference;
  outputSchema: PortableSchemaReference;
  commandClass: PortableActionCommandClass;
  applicableScopes: PortableScopeRequirement[];
  versionFence: PortableVersionFence;
  agentClass: PortableAgentActionClass;
  effects: PortableEffectFact[];
  approvalPolicy: PortableApprovalPolicy;
  unattendedEligibility: PortableUnattendedEligibility;
  resumability: PortableActionResumability;
  requiredCapabilities: string[];
  egress: PortableEgressPolicy;
}
