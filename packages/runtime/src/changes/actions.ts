import type { PortableActionDescriptor, PortableAgentActionClass, PortableEffectFact } from '@cortx-ai/sdk';
import { ACTION_CAPABILITIES } from '../actors/index.js';
import { defineActionDescriptor } from '../policy/index.js';

export type ChangesCommandUseCaseId =
  | 'uc.git.stage'
  | 'uc.git.commit'
  | 'uc.git.publish'
  | 'uc.git.discard'
  | 'uc.git.reset';

export const CHANGES_COMMAND_DESCRIPTORS: Readonly<Record<ChangesCommandUseCaseId, PortableActionDescriptor>> = Object.freeze({
  'uc.git.stage': gitAction('uc.git.stage', 'direct', [{ kind: 'workspace.write' }], false),
  'uc.git.commit': gitAction('uc.git.commit', 'proposal', [{ kind: 'workspace.write' }], true),
  'uc.git.publish': gitAction('uc.git.publish', 'proposal', [{ kind: 'workspace.write' }, { kind: 'external.write' }], true, true),
  'uc.git.discard': gitAction('uc.git.discard', 'proposal', [{ kind: 'workspace.write' }, { kind: 'irreversible' }], true),
  'uc.git.reset': gitAction('uc.git.reset', 'human-only', [{ kind: 'workspace.write' }, { kind: 'irreversible' }], true),
});

function gitAction(
  useCaseId: ChangesCommandUseCaseId,
  agentClass: PortableAgentActionClass,
  effects: PortableEffectFact[],
  approval: boolean,
  publish = false,
): PortableActionDescriptor {
  return defineActionDescriptor({
    useCaseId,
    inputSchema: { id: `schema.${useCaseId}.input`, version: 1 },
    outputSchema: { id: `schema.${useCaseId}.output`, version: 1 },
    commandClass: 'mutation',
    applicableScopes: [
      { kind: 'project', presence: 'required', revision: 'none' },
      { kind: 'session', presence: 'required', revision: 'none' },
    ],
    versionFence: { kind: 'runtime-incarnation' },
    agentClass,
    effects,
    approvalPolicy: approval ? 'authenticated-human' : 'none',
    unattendedEligibility: approval ? 'attention-required' : 'allowed',
    resumability: 'not-resumable',
    requiredCapabilities: [ACTION_CAPABILITIES.workspaceWrite],
    egress: publish
      ? { destinations: [{ kind: 'provider', value: 'git-remote' }], dataClasses: ['git.refs', 'workspace.content'] }
      : { destinations: [{ kind: 'workspace', value: 'session-workspace' }], dataClasses: ['workspace.content'] },
  });
}
