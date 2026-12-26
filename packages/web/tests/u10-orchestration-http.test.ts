import { describe, expect, test } from 'bun:test';
import { OrchestrationController } from '@cortx-ai/client';
import { HttpProductTransport } from '@cortx-ai/client';

describe('U10 orchestration HTTP conformance', () => {
  test('maps the client controller to canonical Goal, Template, Workflow and Automation routes', async () => {
    const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
    const request = async (path: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ path, method: init.method ?? 'GET', body });
      if (path === '/sessions/session-1/orchestration') return json(context());
      if (path === '/templates?projectId=project-1&q=review') return json({ schemaVersion: 1, projectId: 'project-1', templates: [] });
      if (path === '/workflows?projectId=project-1') return json({ schemaVersion: 1, workflows: [] });
      if (path === '/projects/project-1/automations') return json({ schemaVersion: 1, automations: [] });
      if (path === '/sessions/session-1/goals') return json({ goal: goal() });
      if (path === '/templates/template-1/apply') return json({ application: { template: template(), session: { sessionId: 'session-2', projectId: 'project-1', title: 'Review' }, inheritance: 'project' } });
      if (path === '/projects/project-1/automations/automation-1/activate') return json({ automation: automation() });
      throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${path}`);
    };
    const controller = new OrchestrationController({ transport: new HttpProductTransport({ apiKey: 'key', baseUrl: 'https://cortx.test', request }), actor: { principalId: 'principal-a', delegationChain: [] }, runtimeIncarnation: 'runtime-u10', createCommandId: sequence() });
    await controller.loadSessionContext({ projectId: 'project-1', sessionId: 'session-1' });
    await controller.listTemplates({ projectId: 'project-1', query: 'review' });
    await controller.listWorkflows({ projectId: 'project-1' });
    await controller.listAutomations({ projectId: 'project-1' });
    await controller.putGoal({ projectId: 'project-1', sessionId: 'session-1', title: 'Ship' });
    await controller.applyTemplate({ projectId: 'project-1', templateId: 'template-1', expectedRevision: 1 });
    await controller.activateAutomation({ projectId: 'project-1', automationId: 'automation-1', expectedRevision: 2 });

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /sessions/session-1/orchestration',
      'GET /templates?projectId=project-1&q=review',
      'GET /workflows?projectId=project-1',
      'GET /projects/project-1/automations',
      'POST /sessions/session-1/goals',
      'POST /templates/template-1/apply',
      'POST /projects/project-1/automations/automation-1/activate',
    ]);
    expect(calls[4]?.body).toMatchObject({ commandId: 'command-1', sessionId: 'session-1', title: 'Ship' });
    expect(calls[5]?.body).toMatchObject({ commandId: 'command-2', expectedRevision: 1, templateId: 'template-1', projectId: 'project-1' });
    expect(calls[6]?.body).toMatchObject({ commandId: 'command-3', expectedRevision: 2, automationId: 'automation-1' });
  });
});

function json(body: unknown) { return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }); }
function context() { return { context: { schemaVersion: 1, projectId: 'project-1', sessionId: 'session-1', goal: goal(), todos: [], workflowRuns: [], progress: { total: 0, completed: 0, failed: 0 } } }; }
function goal() { return { schemaVersion: 1, goalId: 'goal-1', projectId: 'project-1', sessionId: 'session-1', ownerPrincipalId: 'principal-a', title: 'Ship', description: '', state: 'active', revision: 1, createdAt: 1, updatedAt: 1, history: [] }; }
function template() { return { schemaVersion: 1, templateId: 'template-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a', scope: { kind: 'project', projectId: 'project-1' }, kind: 'session', name: 'Review', description: '', body: { title: 'Review' }, state: 'active', revision: 1, createdAt: 1, updatedAt: 1, history: [] }; }
function automation() { return { schemaVersion: 1, automationId: 'automation-1', projectId: 'project-1', ownerPrincipalId: 'principal-a', name: 'Daily', templateId: 'template-1', schedule: { kind: 'interval', everyMs: 1000 }, delegatedCapabilities: [], state: 'active', nextRunAt: 2, runs: [], revision: 3, createdAt: 1, updatedAt: 2, history: [] }; }
function sequence() { let value = 0; return () => `command-${++value}`; }
