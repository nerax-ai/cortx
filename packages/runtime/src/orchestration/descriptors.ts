import type { PortableActionDescriptor } from '@cortx-ai/sdk';
import { defineActionDescriptor } from '../policy/descriptor.js';

const localEgress = { destinations: [], dataClasses: [] };
const readEffect = [{ kind: 'workspace.read' as const, target: { type: 'orchestration', id: 'scoped' } }];
const writeEffect = [{ kind: 'workspace.write' as const, target: { type: 'orchestration', id: 'scoped' } }];

function descriptor(
  useCaseId: string,
  options: Partial<PortableActionDescriptor> & Pick<PortableActionDescriptor, 'commandClass'>,
): PortableActionDescriptor {
  return defineActionDescriptor({
    useCaseId,
    inputSchema: { id: `${useCaseId}.input`, version: 1 },
    outputSchema: { id: `${useCaseId}.output`, version: 1 },
    commandClass: options.commandClass,
    applicableScopes: options.applicableScopes ?? [],
    versionFence: options.versionFence ?? { kind: 'runtime-incarnation' },
    agentClass: options.agentClass ?? 'direct',
    effects: options.effects ?? writeEffect,
    approvalPolicy: options.approvalPolicy ?? 'none',
    unattendedEligibility: options.unattendedEligibility ?? 'allowed',
    resumability: options.resumability ?? 'not-resumable',
    requiredCapabilities: options.requiredCapabilities ?? [],
    egress: options.egress ?? localEgress,
  });
}

const sessionScopes: PortableActionDescriptor['applicableScopes'] = [
  { kind: 'project', presence: 'required', revision: 'none' },
  { kind: 'session', presence: 'required', revision: 'none' },
];
const projectScopes: PortableActionDescriptor['applicableScopes'] = [{ kind: 'project', presence: 'required', revision: 'none' }];

export const ORCHESTRATION_ACTION_DESCRIPTORS = Object.freeze({
  'uc.goal.put': descriptor('uc.goal.put', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.goal.complete': descriptor('uc.goal.complete', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.goal.clear': descriptor('uc.goal.clear', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.plan.put': descriptor('uc.plan.put', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.plan.review.request-revision': descriptor('uc.plan.review.request-revision', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.plan.review.approve': descriptor('uc.plan.review.approve', { commandClass: 'mutation', applicableScopes: sessionScopes, agentClass: 'human-only', approvalPolicy: 'authenticated-human', unattendedEligibility: 'denied' }),
  'uc.plan.step.update': descriptor('uc.plan.step.update', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.plan.step.retry': descriptor('uc.plan.step.retry', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.plan.complete': descriptor('uc.plan.complete', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.todo.put': descriptor('uc.todo.put', { commandClass: 'mutation', applicableScopes: sessionScopes }),
  'uc.template.create': descriptor('uc.template.create', { commandClass: 'create' }),
  'uc.template.update': descriptor('uc.template.update', { commandClass: 'mutation' }),
  'uc.template.apply': descriptor('uc.template.apply', { commandClass: 'create', applicableScopes: projectScopes }),
  'uc.workflow.create': descriptor('uc.workflow.create', { commandClass: 'create' }),
  'uc.workflow.update': descriptor('uc.workflow.update', { commandClass: 'mutation' }),
  'uc.workflow.run.start': descriptor('uc.workflow.run.start', { commandClass: 'create', applicableScopes: sessionScopes, resumability: 'operation-managed' }),
  'uc.workflow.run.advance': descriptor('uc.workflow.run.advance', { commandClass: 'mutation', applicableScopes: sessionScopes, resumability: 'operation-managed' }),
  'uc.workflow.run.control': descriptor('uc.workflow.run.control', { commandClass: 'mutation', applicableScopes: sessionScopes, resumability: 'operation-managed', unattendedEligibility: 'attention-required' }),
  'uc.automation.create': descriptor('uc.automation.create', { commandClass: 'create', applicableScopes: projectScopes }),
  'uc.automation.update': descriptor('uc.automation.update', { commandClass: 'mutation', applicableScopes: projectScopes, unattendedEligibility: 'denied' }),
  'uc.automation.activate': descriptor('uc.automation.activate', { commandClass: 'mutation', applicableScopes: projectScopes, agentClass: 'human-only', approvalPolicy: 'authenticated-human', unattendedEligibility: 'denied' }),
  'uc.automation.pause': descriptor('uc.automation.pause', { commandClass: 'mutation', applicableScopes: projectScopes, agentClass: 'human-only', approvalPolicy: 'authenticated-human', unattendedEligibility: 'denied' }),
  'uc.automation.run-now': descriptor('uc.automation.run-now', { commandClass: 'create', applicableScopes: projectScopes, agentClass: 'human-only', approvalPolicy: 'authenticated-human', unattendedEligibility: 'denied' }),
  'uc.automation.resume': descriptor('uc.automation.resume', { commandClass: 'mutation', applicableScopes: projectScopes, agentClass: 'human-only', approvalPolicy: 'authenticated-human', unattendedEligibility: 'denied' }),
  'uc.automation.run-due': descriptor('uc.automation.run-due', { commandClass: 'create', applicableScopes: projectScopes, agentClass: 'direct', unattendedEligibility: 'attention-required' }),
  'uc.orchestration.session-context': descriptor('uc.orchestration.session-context', { commandClass: 'mutation', applicableScopes: sessionScopes, effects: readEffect }),
  'uc.template.list': descriptor('uc.template.list', { commandClass: 'mutation', effects: readEffect }),
  'uc.workflow.list': descriptor('uc.workflow.list', { commandClass: 'mutation', effects: readEffect }),
  'uc.automation.list': descriptor('uc.automation.list', { commandClass: 'mutation', applicableScopes: projectScopes, effects: readEffect }),
} satisfies Record<string, PortableActionDescriptor>);
