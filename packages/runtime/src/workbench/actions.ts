import type { PortableActionCommandClass, PortableActionDescriptor, PortableEgressPolicy } from '@cortx-ai/sdk';
import { ACTION_CAPABILITIES } from '../actors/index.js';
import { defineActionDescriptor } from '../policy/index.js';

export type WorkbenchCommandUseCaseId =
  | 'uc.workspace.create'
  | 'uc.workspace.rename'
  | 'uc.workspace.move'
  | 'uc.workspace.trash'
  | 'uc.workspace.upload'
  | 'uc.workspace.save'
  | 'uc.artifact.create';

const WORKSPACE_EGRESS: PortableEgressPolicy = {
  destinations: [{ kind: 'workspace', value: 'session-workspace' }],
  dataClasses: ['workspace.content'],
};

const INTERNAL_EGRESS: PortableEgressPolicy = { destinations: [], dataClasses: [] };

export const WORKBENCH_COMMAND_DESCRIPTORS: Readonly<Record<WorkbenchCommandUseCaseId, PortableActionDescriptor>> = Object.freeze({
  'uc.workspace.create': workbenchWrite('uc.workspace.create', 'create', WORKSPACE_EGRESS),
  'uc.workspace.rename': workbenchWrite('uc.workspace.rename', 'mutation', WORKSPACE_EGRESS),
  'uc.workspace.move': workbenchWrite('uc.workspace.move', 'mutation', WORKSPACE_EGRESS),
  'uc.workspace.trash': workbenchWrite('uc.workspace.trash', 'mutation', WORKSPACE_EGRESS),
  'uc.workspace.upload': workbenchWrite('uc.workspace.upload', 'mutation', WORKSPACE_EGRESS),
  'uc.workspace.save': workbenchWrite('uc.workspace.save', 'mutation', WORKSPACE_EGRESS),
  'uc.artifact.create': workbenchWrite('uc.artifact.create', 'create', INTERNAL_EGRESS),
});

function workbenchWrite(
  useCaseId: WorkbenchCommandUseCaseId,
  commandClass: PortableActionCommandClass,
  egress: PortableEgressPolicy,
): PortableActionDescriptor {
  return defineActionDescriptor({
    useCaseId,
    inputSchema: { id: `schema.${useCaseId}.input`, version: 1 },
    outputSchema: { id: `schema.${useCaseId}.output`, version: 1 },
    commandClass,
    applicableScopes: [
      { kind: 'project', presence: 'required', revision: 'none' },
      { kind: 'session', presence: 'required', revision: 'none' },
    ],
    versionFence: { kind: 'runtime-incarnation' },
    agentClass: 'proposal',
    effects: [{ kind: 'workspace.write' }],
    approvalPolicy: 'authenticated-human',
    unattendedEligibility: 'attention-required',
    resumability: 'not-resumable',
    requiredCapabilities: [ACTION_CAPABILITIES.workspaceWrite],
    egress: structuredClone(egress),
  });
}
