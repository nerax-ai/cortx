import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrchestrationController, OrchestrationControllerSnapshot } from '@cortx-ai/client';
import { OrchestrationHub, SessionOrchestrationSummary } from '../src/features/orchestration/OrchestrationHub';
import { SessionSidebar } from '../src/components/SessionSidebar';

describe('U10 orchestration Web surfaces', () => {
  test('renders complete Goal/Plan, Template Library, Workflow history and Automation recovery surfaces', () => {
    const html = renderToStaticMarkup(<OrchestrationHub controller={controller()} snapshot={snapshot()} projectId="project-1" sessionId="session-1" onSessionCreated={() => undefined} onClose={() => undefined} />);
    expect(html).toContain('Goal &amp; Plan');
    expect(html).toContain('Template Library');
    expect(html).toContain('Workflow editor');
    expect(html).toContain('Run history');
    expect(html).toContain('Automation schedule');
    expect(html).toContain('Run now');
    expect(html).toContain('Resume with human confirmation');
    expect(html).toContain('attention_required');
  });

  test('keeps Goal and checklist progress in Session context without a permanent Project setup row', () => {
    const summary = renderToStaticMarkup(<SessionOrchestrationSummary context={snapshot().sessionContext} onOpen={() => undefined} />);
    expect(summary).toContain('Ship durable U10');
    expect(summary).toContain('1 of 2 complete');
    expect(summary).toContain('Open planning');
    expect(renderToStaticMarkup(<SessionOrchestrationSummary context={null} onOpen={() => undefined} />)).toBe('');

    const sidebar = renderToStaticMarkup(<SessionSidebar
      navigation={{
        attentionCount: 0,
        goHome: () => undefined,
        openSearch: () => undefined,
        openActivity: () => undefined,
        openCapabilities: () => undefined,
        openSettings: () => undefined,
        openProject: () => undefined,
        openSession: () => undefined,
      }}
      projects={[project()]}
      sessionsByProject={{ 'project-1': [session()] }}
      runtimeSessions={[]}
      activeProjectId="project-1"
      activeSessionId="session-1"
      selectedWorkingDirectory="/workspace"
      onCreateProject={() => undefined}
      onBrowseWorkspaceDirectories={async () => ({ roots: ['/workspace'], current: '/workspace', entries: [] })}
      onSelectProject={() => undefined}
      onSelectSession={() => undefined}
      onCreateSession={() => undefined}
      renderSessionActions={() => null}
    />);
    expect(sidebar).not.toContain('Project setup');
    expect(sidebar).toContain('Capabilities');
    expect(sidebar).toContain('Settings');
  });
});

function controller() { return { putGoal: async () => ({}), putPlan: async () => ({}), approvePlan: async () => ({}), updatePlanStep: async () => ({}), retryPlanStep: async () => ({}), createTemplate: async () => ({}), applyTemplate: async () => ({ session: { sessionId: 'session-2' } }), createWorkflow: async () => ({}), startWorkflow: async () => ({}), controlWorkflow: async () => ({}), createAutomation: async () => ({}), activateAutomation: async () => ({}), pauseAutomation: async () => ({}), runAutomationNow: async () => ({}), resumeAutomation: async () => ({}), listTemplates: async () => ({}), listWorkflows: async () => ({}), listAutomations: async () => ({}) } as unknown as OrchestrationController; }
function snapshot(): OrchestrationControllerSnapshot { return { revision: 1, phase: 'ready', error: null, sessionContext: { schemaVersion: 1, projectId: 'project-1', sessionId: 'session-1', goal: { schemaVersion: 1, goalId: 'goal-1', projectId: 'project-1', sessionId: 'session-1', ownerPrincipalId: 'principal-a', title: 'Ship durable U10', description: 'Finish', state: 'active', revision: 2, createdAt: 1, updatedAt: 2, history: [] }, plan: { schemaVersion: 1, planId: 'plan-1', projectId: 'project-1', sessionId: 'session-1', ownerPrincipalId: 'principal-a', title: 'Delivery', reviewState: 'approved', completionState: 'active', steps: [{ stepId: 'one', title: 'Runtime', status: 'completed', attempt: 1 }, { stepId: 'two', title: 'Web', status: 'failed', attempt: 1, failure: 'test failed' }], revision: 4, createdAt: 1, updatedAt: 4, history: [] }, todos: [], workflowRuns: [{ schemaVersion: 1, workflowRunId: 'run-1', workflowId: 'workflow-1', workflowRevision: 1, projectId: 'project-1', sessionId: 'session-1', ownerPrincipalId: 'principal-a', operation: { schemaVersion: 1, operationId: 'operation-1', kind: 'workflow', revision: 2, state: 'attention_required', owner: { type: 'workflow', id: 'run-1' }, createdAt: 1, updatedAt: 2, resultArtifacts: [] }, operationDescriptor: { schemaVersion: 1, kind: 'workflow', controls: { pause: true, resume: true, retry: true, cancel: true }, transitions: { queued: [], running: [], waiting: [], attention_required: [], paused: [], succeeded: [], failed: [], cancelled: [] }, attentionRequired: { supported: true, waitsFor: ['approval'] }, checkpoint: { supported: true, schema: 'workflow' }, cancellationGuarantee: 'cooperative', retryIdempotency: 'checkpointed', resumability: 'durable-checkpoint', ownership: 'workflow', resultSemantics: 'workflow-output' }, stages: [{ stageId: 'one', title: 'Review', state: 'running', attempt: 1 }], currentStageIndex: 0, stopReason: { code: 'approval', message: 'Needs review', recovery: 'human-resume' }, revision: 2, createdAt: 1, updatedAt: 2, history: [] }], progress: { total: 2, completed: 1, failed: 1 } }, templates: [{ schemaVersion: 1, templateId: 'template-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a', scope: { kind: 'project', projectId: 'project-1' }, kind: 'session', name: 'Review session', description: 'Reusable', body: { title: 'Review' }, state: 'active', revision: 1, createdAt: 1, updatedAt: 1, history: [], inheritance: 'project' }], workflows: [{ schemaVersion: 1, workflowId: 'workflow-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a', scope: { kind: 'project', projectId: 'project-1' }, name: 'Review then test', description: '', stages: [{ stageId: 'one', title: 'Review', operationKind: 'workflow' }], state: 'active', revision: 1, createdAt: 1, updatedAt: 1, history: [] }], automations: [{ schemaVersion: 1, automationId: 'automation-1', projectId: 'project-1', ownerPrincipalId: 'principal-a', name: 'Daily review', templateId: 'template-1', schedule: { kind: 'interval', everyMs: 60_000 }, delegatedCapabilities: ['workspace.read'], state: 'attention_required', runs: [{ automationRunId: 'automation-run-1', trigger: 'scheduled', scheduledFor: 1, state: 'attention_required', stopReason: { code: 'credential', message: 'Credential required', recovery: 'human-resume' }, createdAt: 1 }], revision: 3, createdAt: 1, updatedAt: 3, history: [] }] }; }
function project() { return { schemaVersion: 2 as const, projectId: 'project-1', profileId: 'profile-1', runtimeDomainId: 'runtime-1', ownerPrincipalId: 'principal-a', title: 'Cortx', workspace: { canonicalPath: '/workspace', trusted: true as const }, defaults: {}, pinned: false, state: 'active' as const, revision: 1, createdAt: 1, updatedAt: 1 }; }
function session() { return { schemaVersion: 2 as const, sessionId: 'session-1', projectId: 'project-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a', title: 'U10', state: 'active' as const, pinned: false, revision: 1, createdAt: 1, updatedAt: 1, lineage: {}, effectiveConfiguration: {} }; }
