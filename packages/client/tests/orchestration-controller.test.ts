import { describe, expect, test } from 'bun:test';
import type { PortableCommandEnvelope, PortableQueryEnvelope } from '@cortx-ai/sdk';
import { OrchestrationController, type PortableTransport, type PortableTransportResult } from '../src';

describe('@cortx-ai/client OrchestrationController', () => {
  test('projects Session context, inherited Templates, Workflow Runs and Automations through typed scoped envelopes', async () => {
    const transport = new MemoryTransport();
    const controller = new OrchestrationController({ transport, actor: { principalId: 'principal-a', delegationChain: [] }, runtimeIncarnation: 'runtime-u10', createCommandId: sequence('command'), createQueryId: sequence('query') });
    await controller.loadSessionContext({ projectId: 'project-1', sessionId: 'session-1' });
    const goal = await controller.putGoal({ projectId: 'project-1', sessionId: 'session-1', title: 'Ship', description: 'U10' });
    await controller.putPlan({ projectId: 'project-1', sessionId: 'session-1', title: 'Plan', steps: [{ stepId: 'one', title: 'One' }] });
    await controller.listTemplates({ projectId: 'project-1', query: 'review' });
    const template = await controller.createTemplate({ scope: { kind: 'project', projectId: 'project-1' }, kind: 'session', name: 'Review', body: { title: 'Review' } });
    await controller.applyTemplate({ projectId: 'project-1', templateId: template.templateId, expectedRevision: template.revision });
    await controller.listWorkflows({ projectId: 'project-1' });
    await controller.listAutomations({ projectId: 'project-1' });

    expect(goal).toMatchObject({ title: 'Ship' });
    expect(transport.envelopes.map((envelope) => envelope.useCaseId)).toEqual([
      'uc.orchestration.session-context', 'uc.goal.put', 'uc.plan.put', 'uc.template.list', 'uc.template.create', 'uc.template.apply', 'uc.workflow.list', 'uc.automation.list',
    ]);
    expect(transport.envelopes[1]).toMatchObject({ commandId: 'command-1', scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1' }], input: { sessionId: 'session-1', title: 'Ship', description: 'U10' } });
    expect(transport.envelopes[5]).toMatchObject({ expected: { kind: 'resource-revision', value: '1' }, scopes: [{ type: 'project', id: 'project-1' }, { type: 'template', id: 'template-1', revision: '1' }] });
    expect(controller.getSnapshot()).toMatchObject({ phase: 'ready', sessionContext: { sessionId: 'session-1' }, templates: [{ inheritance: 'project' }], automations: [] });
    expect(Object.isFrozen(controller.getSnapshot())).toBe(true);
  });

  test('retains a stable commandId after a lost response and includes expected revision on human-only actions', async () => {
    const envelopes: PortableCommandEnvelope[] = [];
    let attempts = 0;
    const transport: PortableTransport = {
      async command<T>(envelope) {
        envelopes.push(structuredClone(envelope));
        attempts += 1;
        if (attempts === 1) throw new Error('response lost');
        return { ok: true, value: automation() as T };
      },
      async query() { throw new Error('unused'); },
      subscribe() { return { close() {}, done: Promise.resolve() }; },
    };
    const controller = new OrchestrationController({ transport, actor: { principalId: 'principal-a', delegationChain: [] }, runtimeIncarnation: 'runtime-u10', createCommandId: sequence('retry') });
    const input = { projectId: 'project-1', automationId: 'automation-1', expectedRevision: 2 };
    await expect(controller.activateAutomation(input)).rejects.toThrow('response lost');
    await expect(controller.activateAutomation(input)).resolves.toMatchObject({ state: 'draft' });
    expect(envelopes[1]?.commandId).toBe(envelopes[0]?.commandId);
    expect(envelopes[1]).toMatchObject({ expected: { kind: 'resource-revision', value: '2' }, input: { automationId: 'automation-1', expectedRevision: 2 } });
  });
});

class MemoryTransport implements PortableTransport {
  envelopes: Array<PortableCommandEnvelope | PortableQueryEnvelope> = [];
  async query<T>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<T>> {
    this.envelopes.push(structuredClone(envelope));
    const value = envelope.useCaseId === 'uc.orchestration.session-context' ? context()
      : envelope.useCaseId === 'uc.template.list' ? { schemaVersion: 1, projectId: 'project-1', templates: [template()] }
      : envelope.useCaseId === 'uc.workflow.list' ? { schemaVersion: 1, workflows: [] }
      : { schemaVersion: 1, automations: [] };
    return { ok: true, value: value as T };
  }
  async command<T>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<T>> {
    this.envelopes.push(structuredClone(envelope));
    const value = envelope.useCaseId === 'uc.goal.put' ? context().goal
      : envelope.useCaseId === 'uc.plan.put' ? context().plan
      : envelope.useCaseId === 'uc.template.create' ? template()
      : envelope.useCaseId === 'uc.template.apply' ? { template: template(), session: { sessionId: 'session-2', projectId: 'project-1', title: 'Review' }, inheritance: 'project' }
      : automation();
    return { ok: true, value: value as T };
  }
  subscribe() { return { close() {}, done: Promise.resolve() }; }
}

function context() { return { schemaVersion: 1, projectId: 'project-1', sessionId: 'session-1', goal: { schemaVersion: 1, goalId: 'goal-1', projectId: 'project-1', sessionId: 'session-1', ownerPrincipalId: 'principal-a', title: 'Ship', description: 'U10', state: 'active', revision: 1, createdAt: 1, updatedAt: 1, history: [] }, plan: { schemaVersion: 1, planId: 'plan-1', projectId: 'project-1', sessionId: 'session-1', ownerPrincipalId: 'principal-a', title: 'Plan', reviewState: 'draft', completionState: 'active', steps: [], revision: 1, createdAt: 1, updatedAt: 1, history: [] }, todos: [], workflowRuns: [], progress: { total: 0, completed: 0, failed: 0 } }; }
function template() { return { schemaVersion: 1, templateId: 'template-1', ownerPrincipalId: 'principal-a', scope: { kind: 'project', projectId: 'project-1' }, kind: 'session', name: 'Review', description: '', body: { title: 'Review' }, state: 'active', revision: 1, createdAt: 1, updatedAt: 1, history: [], inheritance: 'project' }; }
function automation() { return { schemaVersion: 1, automationId: 'automation-1', projectId: 'project-1', ownerPrincipalId: 'principal-a', name: 'Daily', templateId: 'template-1', schedule: { kind: 'interval', everyMs: 1000 }, delegatedCapabilities: [], state: 'draft', runs: [], revision: 2, createdAt: 1, updatedAt: 2, history: [] }; }
function sequence(prefix: string) { let value = 0; return () => `${prefix}-${++value}`; }
