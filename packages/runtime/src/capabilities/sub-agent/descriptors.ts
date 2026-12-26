import type { PortableActionDescriptor } from '@cortx-ai/sdk';
import { defineActionDescriptor } from '../../policy/descriptor.js';

function childDescriptor(
  useCaseId: string,
  options: Partial<PortableActionDescriptor> = {},
): PortableActionDescriptor {
  return defineActionDescriptor({
    useCaseId,
    inputSchema: { id: `${useCaseId}.input`, version: 1 },
    outputSchema: { id: `${useCaseId}.output`, version: 1 },
    commandClass: useCaseId.endsWith('.create') ? 'create' : 'mutation',
    applicableScopes: [
      { kind: 'project', presence: 'required', revision: 'none' },
      { kind: 'session', presence: 'required', revision: 'required' },
    ],
    versionFence: { kind: 'scope-revision', scope: 'session' },
    agentClass: 'direct',
    effects: [{ kind: useCaseId.endsWith('.context') ? 'workspace.read' : 'workspace.write' }],
    approvalPolicy: 'none',
    unattendedEligibility: 'allowed',
    resumability: 'not-resumable',
    requiredCapabilities: [],
    egress: { destinations: [], dataClasses: [] },
    ...options,
  });
}

export const CHILD_AGENT_ACTION_DESCRIPTORS = Object.freeze({
  'uc.child-session.create': childDescriptor('uc.child-session.create', { resumability: 'operation-managed' }),
  'uc.child-session.message': childDescriptor('uc.child-session.message'),
  'uc.child-session.interrupt': childDescriptor('uc.child-session.interrupt'),
  'uc.child-session.update': childDescriptor('uc.child-session.update'),
});

export type ChildAgentCommandUseCaseId = keyof typeof CHILD_AGENT_ACTION_DESCRIPTORS;
