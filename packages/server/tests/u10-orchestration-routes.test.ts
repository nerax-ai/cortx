import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import {
  MemoryOrchestrationRepository,
  MemoryProductDomainRepository,
  OrchestrationService,
  ProductDomainService,
  ProjectDomain,
  createActor,
  type BrowserPreviewDomainService,
  type ChangesDomainService,
  type ProcessDomainService,
  type WorkbenchDomainService,
} from '@cortx-ai/runtime';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server';
import type { ServerConfig } from '../src/types';
import { HttpProductTransport, OrchestrationController } from '../../client/src';

describe('U10 orchestration Server routes', () => {
  let root: string;
  let workspace: string;
  let projectDomain: ProjectDomain;
  let products: ProductDomainService;
  let orchestration: OrchestrationService;
  let handle: ServerRuntimeHandle;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cortx-u10-server-'));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    projectDomain = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: `u10:${crypto.randomUUID()}`, root, secretsBackend: new MemoryPluginSecretsBackend('u10') }) });
    await projectDomain.start();
    products = new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [root], createId: sequenceByKind() });
    const human = createActor({ actorId: 'seed', kind: 'human', principalId: 'principal-a', authenticated: true, capabilities: ['workspace.read'] });
    const project = await products.createProject({ actor: human, commandId: 'seed-project', profileId: 'profile-1', runtimeDomainId: projectDomain.runtimeDomainId, workspacePath: workspace, title: 'Cortx' });
    await products.registerSession({
      actor: human,
      commandId: 'seed-session',
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: { sessionId: 'session-1', ownerPrincipalId: human.principalId, profileId: project.profileId, workingDirectory: workspace },
      title: 'U10',
    });
    orchestration = new OrchestrationService({
      repository: new MemoryOrchestrationRepository(),
      products,
      sessions: {
        ensure: async ({ sessionId, creatorPrincipalId, workingDirectory }) => ({
          sessionId,
          ownerPrincipalId: creatorPrincipalId,
          profileId: 'profile-1',
          workingDirectory,
        }),
      },
      profileId: 'profile-1',
      createId: sequence(),
    });
    handle = createServerRuntime(config());
  });

  afterEach(async () => {
    await handle.close();
    await projectDomain.close();
    await rm(root, { recursive: true, force: true });
  });

  test('maps Goal, Plan, Template and Automation HTTP actions onto the shared typed use cases', async () => {
    const goal = await jsonRequest('/sessions/session-1/goals', { commandId: 'goal-create', title: 'Ship', description: 'Durable' });
    expect(goal.status).toBe(201);
    expect(await goal.json()).toMatchObject({ goal: { sessionId: 'session-1', revision: 1 } });

    const plan = await jsonRequest('/sessions/session-1/plans', { commandId: 'plan-create', title: 'Plan', steps: [{ stepId: 'one', title: 'One' }] });
    const planBody = await plan.json() as { plan: { planId: string; revision: number } };
    const approved = await jsonRequest(`/sessions/session-1/plans/${planBody.plan.planId}/approve`, { commandId: 'plan-approve', expectedRevision: planBody.plan.revision });
    expect(await approved.json()).toMatchObject({ plan: { reviewState: 'approved', revision: 2 } });

    const template = await jsonRequest('/templates', { commandId: 'template-create', scope: { kind: 'project', projectId: 'project-1' }, kind: 'session', name: 'Review', body: { title: 'Review', prompt: 'Review repository' } });
    const templateBody = await template.json() as { template: { templateId: string; revision: number } };
    const applied = await jsonRequest(`/templates/${templateBody.template.templateId}/apply`, { commandId: 'template-apply', expectedRevision: templateBody.template.revision, projectId: 'project-1' });
    expect(await applied.json()).toMatchObject({ application: { session: { projectId: 'project-1', title: 'Review' }, inheritance: 'project' } });

    const context = await request('/sessions/session-1/orchestration');
    expect(await context.json()).toMatchObject({ context: { goal: { title: 'Ship' }, plan: { reviewState: 'approved' }, progress: { total: 1 } } });
    const templates = await request('/templates?projectId=project-1&q=review');
    expect(await templates.json()).toMatchObject({ templates: [{ templateId: templateBody.template.templateId, inheritance: 'project' }] });
  });

  test('keeps activation and attention recovery authenticated-human-only at the HTTP boundary', async () => {
    const template = await jsonRequest('/templates', { commandId: 'template', scope: { kind: 'project', projectId: 'project-1' }, kind: 'session', name: 'Deploy', body: { title: 'Deploy' } });
    const templateBody = await template.json() as { template: { templateId: string } };
    const created = await jsonRequest('/projects/project-1/automations', { commandId: 'automation', name: 'Deploy', templateId: templateBody.template.templateId, schedule: { kind: 'interval', everyMs: 1_000 }, delegatedCapabilities: ['workspace.read'], stopFor: 'credential' });
    const body = await created.json() as { automation: { automationId: string; revision: number } };
    const deniedSchedule = await agentRequest(`/projects/project-1/automations/${body.automation.automationId}/update`, { commandId: 'agent-schedule', expectedRevision: body.automation.revision, schedule: { kind: 'interval', everyMs: 2_000 } });
    expect(deniedSchedule.status).toBe(403);
    expect(await deniedSchedule.json()).toMatchObject({ error: { code: 'forbidden' } });
    const denied = await agentRequest(`/projects/project-1/automations/${body.automation.automationId}/activate`, { commandId: 'agent-activate', expectedRevision: body.automation.revision });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: 'forbidden' } });

    const activated = await jsonRequest(`/projects/project-1/automations/${body.automation.automationId}/activate`, { commandId: 'human-activate', expectedRevision: body.automation.revision });
    const activatedBody = await activated.json() as { automation: { revision: number } };
    const attention = await jsonRequest(`/projects/project-1/automations/${body.automation.automationId}/run-now`, { commandId: 'run-now', expectedRevision: activatedBody.automation.revision });
    expect(await attention.json()).toMatchObject({ automation: { state: 'attention_required', runs: [{ state: 'attention_required', stopReason: { code: 'credential' } }] } });
  });

  test('rejects orchestration access to another Server profile even for the same principal', async () => {
    const otherWorkspace = join(root, 'other-workspace');
    await mkdir(otherWorkspace);
    const human = createActor({ actorId: 'seed-other', kind: 'human', principalId: 'principal-a', authenticated: true, capabilities: ['workspace.read'] });
    const other = await products.createProject({ actor: human, commandId: 'seed-other-project', profileId: 'profile-2', runtimeDomainId: 'runtime-other', workspacePath: otherWorkspace, title: 'Other' });
    const response = await request(`/projects/${other.projectId}/automations`);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'forbidden' } });
  });

  test('runs the real @cortx-ai/client and Web HTTP adapter through Server into file-independent Runtime authority', async () => {
    const controller = new OrchestrationController({
      transport: new HttpProductTransport({
        apiKey: 'human-key',
        baseUrl: 'https://cortx.test',
        request: async (path, init = {}) => authorizedRequest('human-key', path, init),
      }),
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'server-u10',
      createCommandId: sequenceCommand(),
    });
    await controller.putGoal({ projectId: 'project-1', sessionId: 'session-1', title: 'Cross-layer Goal' });
    const context = await controller.loadSessionContext({ projectId: 'project-1', sessionId: 'session-1' });
    expect(context).toMatchObject({ goal: { title: 'Cross-layer Goal', revision: 1 }, progress: { total: 0 } });
    expect(controller.getSnapshot()).toMatchObject({ phase: 'ready', sessionContext: { sessionId: 'session-1' } });
  });

  function config(): ServerConfig {
    return {
      apiKey: 'root-key',
      apiKeys: [
        { id: 'principal-a', key: 'human-key', allowedWorkspaceRoots: [root], actionCapabilities: ['workspace.read'] },
        { id: 'principal-a', key: 'agent-key', actorKind: 'automation', allowedWorkspaceRoots: [root], actionCapabilities: ['workspace.read'] },
      ],
      serverProfileId: 'profile-1', projectDomain, productDomainService: products, orchestrationService: orchestration,
      workbenchDomainService: noopService() as WorkbenchDomainService,
      changesDomainService: noopService() as ChangesDomainService,
      processDomainService: noopService() as ProcessDomainService,
      browserPreviewDomainService: noopService() as BrowserPreviewDomainService,
      browserPreviewOrigin: 'https://preview.cortx.test',
      language: { stream: async function* () {} } as never, model: 'test', defaultWorkingDirectory: root,
      allowedWorkspaceRoots: [root], toolMode: 'none', workspaceProviderRequired: false, automationSchedulerIntervalMs: false,
    };
  }
  function request(path: string, init: RequestInit = {}) { return authorizedRequest('human-key', path, init); }
  function jsonRequest(path: string, body: Record<string, unknown>) { return request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
  function agentRequest(path: string, body: Record<string, unknown>) { return authorizedRequest('agent-key', path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
  function authorizedRequest(key: string, path: string, init: RequestInit) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${key}`);
    return handle.app.request(path, { ...init, headers }, { remoteAddress: '127.0.0.1' });
  }
});

function noopService() { return { executeQuery: async () => ({}), executeCommand: async () => ({}), approveProposal: async () => ({}), readOperation: async () => ({}), close: async () => {} } as any; }
function sequence() { let value = 0; return (kind: string) => `${kind}-${++value}`; }
function sequenceByKind() { let project = 0; return (_kind: 'project') => `project-${++project}`; }
function sequenceCommand() { let value = 0; return () => `controller-${++value}`; }
