import {
  ACTOR_ENVELOPE_SCHEMA_VERSION,
  type PortableActorEnvelope,
  type PortableActorKind,
  type PortableExecutionProfile,
} from '@cortx-ai/sdk';

export const ACTION_CAPABILITIES = {
  workspaceRead: 'workspace.read',
  workspaceWrite: 'workspace.write',
  processExecute: 'process.execute',
  networkRead: 'network.read',
  externalWrite: 'external.write',
  serverAdmin: 'server.admin',
  secretSubmit: 'secret.submit',
  secretUse: 'secret.use',
  permissionManage: 'permission.manage',
  trustManage: 'trust.manage',
  pluginManage: 'plugin.manage',
  humanApprove: 'human.approve',
  childDelegate: 'child.delegate',
  childMessage: 'child.message',
  childInterrupt: 'child.interrupt',
} as const;

const FULL_ACCESS_FORBIDDEN_CAPABILITIES = new Set<string>([
  ACTION_CAPABILITIES.serverAdmin,
  ACTION_CAPABILITIES.secretSubmit,
  ACTION_CAPABILITIES.secretUse,
  ACTION_CAPABILITIES.permissionManage,
  ACTION_CAPABILITIES.trustManage,
  ACTION_CAPABILITIES.pluginManage,
  ACTION_CAPABILITIES.humanApprove,
]);

export interface CreateActorInput {
  actorId: string;
  kind: PortableActorKind;
  principalId: string;
  authenticated: boolean;
  capabilities: readonly string[];
  executionProfile?: PortableExecutionProfile;
}

export interface DelegateActorInput {
  actorId: string;
  kind: Exclude<PortableActorKind, 'human'>;
  capabilities: readonly string[];
  executionProfile?: PortableExecutionProfile;
}

export function createActor(input: CreateActorInput): PortableActorEnvelope {
  return {
    schemaVersion: ACTOR_ENVELOPE_SCHEMA_VERSION,
    actorId: requireIdentifier(input.actorId, 'actorId'),
    kind: input.kind,
    principalId: requireIdentifier(input.principalId, 'principalId'),
    authenticated: input.authenticated,
    capabilities: normalizeCapabilities(input.capabilities, input.kind, input.executionProfile ?? 'standard'),
    delegationChain: [],
    executionProfile: input.executionProfile ?? 'standard',
  };
}

export function delegateActor(parent: PortableActorEnvelope, input: DelegateActorInput): PortableActorEnvelope {
  const parentCapabilities = new Set(parent.capabilities);
  const delegated = input.capabilities.filter((capability) => parentCapabilities.has(capability));
  const executionProfile = input.executionProfile ?? 'standard';
  return {
    schemaVersion: ACTOR_ENVELOPE_SCHEMA_VERSION,
    actorId: requireIdentifier(input.actorId, 'actorId'),
    kind: input.kind,
    principalId: parent.principalId,
    authenticated: parent.authenticated,
    capabilities: normalizeCapabilities(delegated, input.kind, executionProfile),
    delegationChain: [
      ...parent.delegationChain.map((hop) => ({ ...hop, capabilities: [...hop.capabilities] })),
      { actorId: parent.actorId, kind: parent.kind, capabilities: [...parent.capabilities] },
    ],
    executionProfile,
  };
}

export function isAuthenticatedHuman(actor: PortableActorEnvelope): boolean {
  return actor.kind === 'human' && actor.authenticated;
}

export function actorHasCapabilities(actor: PortableActorEnvelope, capabilities: readonly string[]): boolean {
  const available = new Set(actor.capabilities);
  return capabilities.every((capability) => available.has(capability));
}

function normalizeCapabilities(
  capabilities: readonly string[],
  kind: PortableActorKind,
  executionProfile: PortableExecutionProfile,
): string[] {
  const normalized = [...new Set(capabilities.map((value) => value.trim()).filter(Boolean))].sort();
  return normalized.filter((capability) => {
    if (kind !== 'human' && capability === ACTION_CAPABILITIES.humanApprove) return false;
    if (executionProfile === 'full-access' && FULL_ACCESS_FORBIDDEN_CAPABILITIES.has(capability)) return false;
    return true;
  });
}

function requireIdentifier(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${field} must be non-empty`);
  return normalized;
}
