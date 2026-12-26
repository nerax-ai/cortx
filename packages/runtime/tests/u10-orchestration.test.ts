import { afterEach, describe, expect, test } from 'bun:test';
import {
  FileOrchestrationRepository,
  FileProductDomainRepository,
  OrchestrationService,
  ProductDomainService,
  createActor,
  type OrchestrationRepository,
  type OrchestrationStoreSnapshot,
} from '../src';
import type { PortableActorEnvelope, PortableCommandEnvelope, PortableQueryEnvelope } from '@cortx-ai/sdk';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const roots: string[] = [];

describe('U10 orchestration domain', () => {
  afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

  test('keeps Goal history and approved Plan progress durable across restart without forking Session state', async () => {
    const fixture = await setup();
    const goal = await fixture.service.executeCommand(command('uc.goal.put', 'goal-create', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId),
    ], { sessionId: fixture.sessionId, title: 'Ship U10', description: 'Complete orchestration' }), fixture.actor);
    const updated = await fixture.service.executeCommand(command('uc.goal.put', 'goal-update', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('goal', goal.goalId, goal.revision),
    ], { sessionId: fixture.sessionId, expectedRevision: goal.revision, title: 'Ship durable U10', description: 'Complete orchestration' }), fixture.actor);
    const plan = await fixture.service.executeCommand(command('uc.plan.put', 'plan-create', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId),
    ], { sessionId: fixture.sessionId, goalId: goal.goalId, title: 'Delivery', steps: [{ stepId: 'test', title: 'Test' }, { stepId: 'ship', title: 'Ship' }] }), fixture.actor);
    const revisionRequested = await fixture.service.executeCommand(command('uc.plan.review.request-revision', 'plan-revision-request', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('plan', plan.planId, plan.revision),
    ], { planId: plan.planId, expectedRevision: plan.revision, message: 'Add verification detail' }), fixture.actor);
    const revisedPlan = await fixture.service.executeCommand(command('uc.plan.put', 'plan-revise', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('plan', plan.planId, revisionRequested.revision),
    ], { sessionId: fixture.sessionId, planId: plan.planId, expectedRevision: revisionRequested.revision, goalId: goal.goalId, title: 'Delivery', steps: [{ stepId: 'test', title: 'Test thoroughly' }, { stepId: 'ship', title: 'Ship' }] }), fixture.actor);
    const approved = await fixture.service.executeCommand(command('uc.plan.review.approve', 'plan-approve', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('plan', plan.planId, revisedPlan.revision),
    ], { planId: plan.planId, expectedRevision: revisedPlan.revision }), fixture.actor);
    const failed = await fixture.service.executeCommand(command('uc.plan.step.update', 'plan-fail', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('plan', plan.planId, approved.revision),
    ], { planId: plan.planId, expectedRevision: approved.revision, stepId: 'test', status: 'failed', failure: 'red' }), fixture.actor);
    const retried = await fixture.service.executeCommand(command('uc.plan.step.retry', 'plan-retry', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('plan', plan.planId, failed.revision),
    ], { planId: plan.planId, expectedRevision: failed.revision, stepId: 'test' }), fixture.actor);
    await fixture.service.executeCommand(command('uc.todo.put', 'todo-turn', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId),
    ], { sessionId: fixture.sessionId, turnId: 'turn-7', title: 'Explain retry evidence' }), fixture.actor);

    const restarted = new OrchestrationService({
      repository: new FileOrchestrationRepository(fixture.root), products: fixture.products, profileId: 'profile-1', now: fixture.clock.now,
      sessions: fixture.sessions,
    });
    const context = await restarted.executeQuery(query('uc.orchestration.session-context', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId),
    ], { sessionId: fixture.sessionId }), fixture.actor);

    expect(updated).toMatchObject({ revision: 2, title: 'Ship durable U10', history: [{ revision: 1 }, { revision: 2 }] });
    expect(retried.steps[0]).toMatchObject({ status: 'pending', attempt: 2 });
    expect(context).toMatchObject({ sessionId: fixture.sessionId, goal: { revision: 2 }, plan: { revision: retried.revision }, todos: [{ turnId: 'turn-7' }], progress: { total: 3, completed: 0, failed: 0 } });
  });

  test('creates searchable inherited Templates and applies them through the ordinary Session use case exactly once', async () => {
    const fixture = await setup();
    const global = await fixture.service.executeCommand(command('uc.template.create', 'template-global', fixture.actor, [], {
      scope: { kind: 'global' }, kind: 'prompt', name: 'Review', body: { title: 'Review session', prompt: 'Review this project' },
    }), fixture.actor);
    await fixture.service.executeCommand(command('uc.template.create', 'template-project', fixture.actor, [resource('project', fixture.projectId)], {
      scope: { kind: 'project', projectId: fixture.projectId }, kind: 'command', name: 'Checks', body: { title: 'Run checks', command: 'bun test' },
    }), fixture.actor);
    const listed = await fixture.service.executeQuery(query('uc.template.list', fixture.actor, [resource('project', fixture.projectId)], {
      projectId: fixture.projectId, query: 'review',
    }), fixture.actor);
    const applied = await fixture.service.executeCommand(command('uc.template.apply', 'apply-template', fixture.actor, [
      resource('project', fixture.projectId), resource('template', global.templateId, global.revision),
    ], { templateId: global.templateId, expectedRevision: global.revision, projectId: fixture.projectId }), fixture.actor);
    const replay = await fixture.service.executeCommand(command('uc.template.apply', 'apply-template', fixture.actor, [
      resource('project', fixture.projectId), resource('template', global.templateId, global.revision),
    ], { templateId: global.templateId, expectedRevision: global.revision, projectId: fixture.projectId }), fixture.actor);

    expect(listed).toMatchObject({ templates: [{ templateId: global.templateId, inheritance: 'global' }] });
    expect(applied).toMatchObject({ session: { title: 'Review session' }, inheritance: 'global' });
    expect(replay.session.sessionId).toBe(applied.session.sessionId);
    expect(await fixture.products.listSessions(fixture.projectId, fixture.actor)).toHaveLength(2);
  });

  test('schedules only activated Automations, uses a deterministic clock and pauses unattended risk for human recovery', async () => {
    const fixture = await setup();
    const template = await fixture.service.executeCommand(command('uc.template.create', 'automation-template', fixture.actor, [resource('project', fixture.projectId)], {
      scope: { kind: 'project', projectId: fixture.projectId }, kind: 'session', name: 'Daily check', body: { title: 'Daily check', prompt: 'Inspect health' },
    }), fixture.actor);
    const draft = await fixture.service.executeCommand(command('uc.automation.create', 'automation-create', fixture.actor, [resource('project', fixture.projectId)], {
      projectId: fixture.projectId, name: 'Daily', templateId: template.templateId, schedule: { kind: 'interval', everyMs: 1_000 }, delegatedCapabilities: ['workspace.read'],
    }), fixture.actor);
    expect(draft).toMatchObject({ state: 'draft', runs: [] });
    expect(draft.nextRunAt).toBeUndefined();
    await fixture.service.runSchedulerTick();
    expect(await fixture.products.listSessions(fixture.projectId, fixture.actor)).toHaveLength(1);

    const active = await fixture.service.executeCommand(command('uc.automation.activate', 'automation-activate', fixture.actor, [
      resource('project', fixture.projectId), resource('automation', draft.automationId, draft.revision),
    ], { automationId: draft.automationId, expectedRevision: draft.revision }), fixture.actor);
    fixture.clock.advance(1_000);
    await fixture.service.runSchedulerTick();
    await fixture.service.runSchedulerTick();
    expect(await fixture.products.listSessions(fixture.projectId, fixture.actor)).toHaveLength(2);

    const risky = await fixture.service.executeCommand(command('uc.automation.create', 'automation-risky', fixture.actor, [resource('project', fixture.projectId)], {
      projectId: fixture.projectId, name: 'Deploy', templateId: template.templateId, schedule: { kind: 'interval', everyMs: 1_000 }, delegatedCapabilities: ['workspace.read'], stopFor: 'irreversible-confirmation',
    }), fixture.actor);
    const riskyActive = await fixture.service.executeCommand(command('uc.automation.activate', 'automation-risky-activate', fixture.actor, [
      resource('project', fixture.projectId), resource('automation', risky.automationId, risky.revision),
    ], { automationId: risky.automationId, expectedRevision: risky.revision }), fixture.actor);
    fixture.clock.advance(1_000);
    await fixture.service.runSchedulerTick();
    const attention = (await fixture.service.executeQuery(query('uc.automation.list', fixture.actor, [resource('project', fixture.projectId)], { projectId: fixture.projectId }), fixture.actor))
      .automations.find((item: { automationId: string }) => item.automationId === risky.automationId);
    expect(attention).toMatchObject({ state: 'attention_required', runs: [{ state: 'attention_required', stopReason: { code: 'irreversible-confirmation' } }] });

    const automationActor = createActor({ actorId: 'automation', kind: 'automation', principalId: fixture.actor.principalId, authenticated: true, capabilities: ['workspace.read'] });
    await expect(fixture.service.executeCommand(command('uc.automation.resume', 'automation-self-resume', automationActor, [
      resource('project', fixture.projectId), resource('automation', risky.automationId, attention.revision),
    ], { automationId: risky.automationId, expectedRevision: attention.revision }), automationActor)).rejects.toThrow('authenticated human');
    const resumed = await fixture.service.executeCommand(command('uc.automation.resume', 'automation-human-resume', fixture.actor, [
      resource('project', fixture.projectId), resource('automation', risky.automationId, attention.revision),
    ], { automationId: risky.automationId, expectedRevision: attention.revision }), fixture.actor);
    expect(resumed).toMatchObject({ state: 'active', runs: [{ state: 'session_created', sessionId: expect.any(String) }] });
    expect(active.nextRunAt).toBe(fixture.clock.start + 1_000);
  });

  test('keeps schedules human-controlled and a draft run-now unscheduled', async () => {
    const fixture = await setup();
    const template = await fixture.service.executeCommand(command('uc.template.create', 'automation-template', fixture.actor, [resource('project', fixture.projectId)], {
      scope: { kind: 'project', projectId: fixture.projectId }, kind: 'session', name: 'Check', body: { title: 'Check' },
    }), fixture.actor);
    const automationActor = createActor({ actorId: 'automation', kind: 'automation', principalId: fixture.actor.principalId, authenticated: true, capabilities: ['workspace.read'] });
    await expect(fixture.service.executeCommand(command('uc.automation.create', 'automation-agent-create', automationActor, [resource('project', fixture.projectId)], {
      projectId: fixture.projectId, name: 'Denied', templateId: template.templateId, schedule: { kind: 'interval', everyMs: 1_000 }, delegatedCapabilities: ['workspace.read'],
    }), automationActor)).rejects.toThrow('authenticated human');

    const draft = await fixture.service.executeCommand(command('uc.automation.create', 'automation-create', fixture.actor, [resource('project', fixture.projectId)], {
      projectId: fixture.projectId, name: 'Manual', templateId: template.templateId, schedule: { kind: 'interval', everyMs: 1_000 }, delegatedCapabilities: ['workspace.read'],
    }), fixture.actor);
    await expect(fixture.service.executeCommand(command('uc.automation.update', 'automation-agent-schedule', automationActor, [
      resource('project', fixture.projectId), resource('automation', draft.automationId, draft.revision),
    ], { automationId: draft.automationId, expectedRevision: draft.revision, schedule: { kind: 'interval', everyMs: 2_000 } }), automationActor)).rejects.toThrow('authenticated human');
    await expect(fixture.service.executeCommand(command('uc.automation.update', 'automation-agent-attention', automationActor, [
      resource('project', fixture.projectId), resource('automation', draft.automationId, draft.revision),
    ], { automationId: draft.automationId, expectedRevision: draft.revision, stopFor: 'credential' }), automationActor)).rejects.toThrow('authenticated human');

    const ran = await fixture.service.executeCommand(command('uc.automation.run-now', 'automation-run-now', fixture.actor, [
      resource('project', fixture.projectId), resource('automation', draft.automationId, draft.revision),
    ], { automationId: draft.automationId, expectedRevision: draft.revision }), fixture.actor);
    expect(ran).toMatchObject({ state: 'draft', runs: [{ trigger: 'run-now', state: 'session_created' }] });
    expect(ran.nextRunAt).toBeUndefined();
    await fixture.service.runSchedulerTick();
    expect(await fixture.products.listSessions(fixture.projectId, fixture.actor)).toHaveLength(2);
  });

  test('moves every unattended approval, credential, trust and irreversible boundary to attention_required without creating a Session', async () => {
    const fixture = await setup();
    const template = await fixture.service.executeCommand(command('uc.template.create', 'attention-template', fixture.actor, [resource('project', fixture.projectId)], {
      scope: { kind: 'project', projectId: fixture.projectId }, kind: 'session', name: 'Guarded', body: { title: 'Guarded session' },
    }), fixture.actor);
    const reasons = ['approval', 'credential', 'trust', 'irreversible-confirmation'] as const;
    for (const reason of reasons) {
      const draft = await fixture.service.executeCommand(command('uc.automation.create', `attention-create-${reason}`, fixture.actor, [resource('project', fixture.projectId)], {
        projectId: fixture.projectId, name: reason, templateId: template.templateId, schedule: { kind: 'interval', everyMs: 1_000 }, delegatedCapabilities: ['workspace.read'], stopFor: reason,
      }), fixture.actor);
      await fixture.service.executeCommand(command('uc.automation.activate', `attention-activate-${reason}`, fixture.actor, [
        resource('project', fixture.projectId), resource('automation', draft.automationId, draft.revision),
      ], { automationId: draft.automationId, expectedRevision: draft.revision }), fixture.actor);
    }
    fixture.clock.advance(1_000);
    await fixture.service.runSchedulerTick();
    const listed = await fixture.service.executeQuery(query('uc.automation.list', fixture.actor, [resource('project', fixture.projectId)], { projectId: fixture.projectId }), fixture.actor);
    expect(listed.automations.map((automation: { state: string; runs: Array<{ stopReason?: { code: string } }> }) => ({ state: automation.state, code: automation.runs[0]?.stopReason?.code })))
      .toEqual(reasons.map((code) => ({ state: 'attention_required', code })));
    expect(await fixture.products.listSessions(fixture.projectId, fixture.actor)).toHaveLength(1);
  });

  test('replays a scheduled Session exactly once after a crash between the external effect and orchestration CAS', async () => {
    const fixture = await setup();
    const template = await fixture.service.executeCommand(command('uc.template.create', 'automation-template', fixture.actor, [resource('project', fixture.projectId)], {
      scope: { kind: 'project', projectId: fixture.projectId }, kind: 'session', name: 'Check', body: { title: 'Scheduled check' },
    }), fixture.actor);
    const draft = await fixture.service.executeCommand(command('uc.automation.create', 'automation-create', fixture.actor, [resource('project', fixture.projectId)], {
      projectId: fixture.projectId, name: 'Daily', templateId: template.templateId, schedule: { kind: 'interval', everyMs: 1_000 }, delegatedCapabilities: ['workspace.read'],
    }), fixture.actor);
    await fixture.service.executeCommand(command('uc.automation.activate', 'automation-activate', fixture.actor, [
      resource('project', fixture.projectId), resource('automation', draft.automationId, draft.revision),
    ], { automationId: draft.automationId, expectedRevision: draft.revision }), fixture.actor);
    fixture.clock.advance(1_000);

    const crashing = new OrchestrationService({
      repository: new CrashBeforeAutomationCasRepository(new FileOrchestrationRepository(fixture.root)),
      products: fixture.products,
      sessions: fixture.sessions,
      profileId: 'profile-1',
      now: fixture.clock.now,
      createId: (kind) => `${kind}-before-crash`,
    });
    await expect(crashing.runSchedulerTick()).rejects.toThrow('simulated crash before orchestration CAS');
    expect(await fixture.products.listSessions(fixture.projectId, fixture.actor)).toHaveLength(2);

    const restarted = new OrchestrationService({
      repository: new FileOrchestrationRepository(fixture.root),
      products: fixture.products,
      sessions: fixture.sessions,
      profileId: 'profile-1',
      now: fixture.clock.now,
      createId: (kind) => `${kind}-after-restart`,
    });
    await restarted.runSchedulerTick();
    await restarted.runSchedulerTick();
    expect(await fixture.products.listSessions(fixture.projectId, fixture.actor)).toHaveLength(2);
    const list = await restarted.executeQuery(query('uc.automation.list', fixture.actor, [resource('project', fixture.projectId)], { projectId: fixture.projectId }), fixture.actor);
    expect(list).toMatchObject({ automations: [{ runs: [{ state: 'session_created', sessionId: expect.any(String) }] }] });
  });

  test('recovers a stale file CAS lock left by a crashed process', async () => {
    const fixture = await setup();
    const repository = new FileOrchestrationRepository(fixture.root);
    const snapshot = await repository.load();
    const lockPath = join(fixture.root, 'orchestration', 'state.json.lock');
    await mkdir(join(fixture.root, 'orchestration'), { recursive: true });
    await writeFile(lockPath, JSON.stringify({ pid: 999_999_999, acquiredAt: 1 }), 'utf8');
    expect(await repository.compareAndSwap(snapshot.generation, { ...snapshot, generation: snapshot.generation + 1 })).toBe(true);
  });

  test('isolates global and Project orchestration resources by Server profile', async () => {
    const fixture = await setup();
    const global = await fixture.service.executeCommand(command('uc.template.create', 'template-global', fixture.actor, [], {
      scope: { kind: 'global' }, kind: 'prompt', name: 'Profile one', body: { prompt: 'one' },
    }), fixture.actor);
    expect(global).toMatchObject({ profileId: 'profile-1' });

    const profileTwoRoot = join(fixture.root, 'workspace-two');
    await mkdir(profileTwoRoot);
    const projectTwo = await fixture.products.createProject({ actor: fixture.actor, commandId: 'project-two', profileId: 'profile-2', runtimeDomainId: 'runtime-2', workspacePath: profileTwoRoot, title: 'Other' });
    const profileTwo = new OrchestrationService({ repository: new FileOrchestrationRepository(fixture.root), products: fixture.products, sessions: fixture.sessions, profileId: 'profile-2', now: fixture.clock.now });
    const globals = await profileTwo.executeQuery(query('uc.template.list', fixture.actor, [], {}), fixture.actor);
    expect(globals).toMatchObject({ templates: [] });
    await expect(profileTwo.executeQuery(query('uc.automation.list', fixture.actor, [resource('project', fixture.projectId)], { projectId: fixture.projectId }), fixture.actor)).rejects.toThrow('Server profile');
    await expect(fixture.service.executeQuery(query('uc.automation.list', fixture.actor, [resource('project', projectTwo.projectId)], { projectId: projectTwo.projectId }), fixture.actor)).rejects.toThrow('Server profile');
  });

  test('runs Workflow stages through the shared Operation descriptor with structured stops and human-only attention resume', async () => {
    const fixture = await setup();
    const workflow = await fixture.service.executeCommand(command('uc.workflow.create', 'workflow-create', fixture.actor, [resource('project', fixture.projectId)], {
      scope: { kind: 'project', projectId: fixture.projectId }, name: 'Review and verify', stages: [
        { stageId: 'review', title: 'Review', operationKind: 'workflow', stopFor: 'approval' },
        { stageId: 'verify', title: 'Verify', operationKind: 'workflow' },
      ],
    }), fixture.actor);
    const started = await fixture.service.executeCommand(command('uc.workflow.run.start', 'workflow-start', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('workflow', workflow.workflowId, workflow.revision),
    ], { sessionId: fixture.sessionId, workflowId: workflow.workflowId, expectedRevision: workflow.revision }), fixture.actor);
    const workflowActor = createActor({ actorId: 'workflow', kind: 'workflow', principalId: fixture.actor.principalId, authenticated: true, capabilities: ['workspace.read'] });
    const attention = await fixture.service.executeCommand(command('uc.workflow.run.advance', 'workflow-attention', workflowActor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('workflow-run', started.workflowRunId, started.revision),
    ], { workflowRunId: started.workflowRunId, expectedRevision: started.revision }), workflowActor);
    expect(attention).toMatchObject({ operation: { kind: 'workflow', state: 'attention_required' }, operationDescriptor: { kind: 'workflow', resumability: 'durable-checkpoint' }, stopReason: { code: 'approval', recovery: 'human-resume' } });
    await expect(fixture.service.executeCommand(command('uc.workflow.run.control', 'workflow-self-resume', workflowActor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('workflow-run', started.workflowRunId, attention.revision),
    ], { workflowRunId: started.workflowRunId, expectedRevision: attention.revision, action: 'resume' }), workflowActor)).rejects.toThrow('authenticated human');
    const resumed = await fixture.service.executeCommand(command('uc.workflow.run.control', 'workflow-human-resume', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('workflow-run', started.workflowRunId, attention.revision),
    ], { workflowRunId: started.workflowRunId, expectedRevision: attention.revision, action: 'resume' }), fixture.actor);
    const reviewed = await fixture.service.executeCommand(command('uc.workflow.run.advance', 'workflow-reviewed', fixture.actor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('workflow-run', started.workflowRunId, resumed.revision),
    ], { workflowRunId: started.workflowRunId, expectedRevision: resumed.revision, confirmed: true, output: { reviewed: true } }), fixture.actor);
    const completed = await fixture.service.executeCommand(command('uc.workflow.run.advance', 'workflow-complete', workflowActor, [
      resource('project', fixture.projectId), resource('session', fixture.sessionId), resource('workflow-run', started.workflowRunId, reviewed.revision),
    ], { workflowRunId: started.workflowRunId, expectedRevision: reviewed.revision, output: { verified: true } }), workflowActor);
    expect(completed).toMatchObject({ operation: { state: 'succeeded' }, stages: [{ state: 'succeeded' }, { state: 'succeeded' }], outputs: { verified: true } });
  });
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'cortx-u10-'));
  roots.push(root);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const clock = manualClock(10_000);
  const actor = createActor({ actorId: 'human', kind: 'human', principalId: 'principal-a', authenticated: true, capabilities: ['workspace.read'] });
  const products = new ProductDomainService(new FileProductDomainRepository(root), {
    allowedWorkspaceRoots: [root], now: clock.now, createId: sequenceByKind(),
  });
  const project = await products.createProject({ actor, commandId: 'project-create', profileId: 'profile-1', runtimeDomainId: 'runtime-1', workspacePath: workspace, title: 'Cortx' });
  const session = await products.registerSession({
    actor,
    commandId: 'session-create',
    projectId: project.projectId,
    expectedProjectRevision: project.revision,
    session: { sessionId: 'session-1', ownerPrincipalId: actor.principalId, profileId: project.profileId, workingDirectory: workspace },
    title: 'Original',
  });
  const runtimeSessions = new Map<string, { sessionId: string; ownerPrincipalId: string; profileId: string; workingDirectory: string }>();
  const sessions = {
    async ensure(input: { sessionId: string; creatorPrincipalId: string; workingDirectory: string }) {
      const existing = runtimeSessions.get(input.sessionId);
      if (existing) return structuredClone(existing);
      const created = { sessionId: input.sessionId, ownerPrincipalId: input.creatorPrincipalId, profileId: 'profile-1', workingDirectory: input.workingDirectory };
      runtimeSessions.set(input.sessionId, created);
      return structuredClone(created);
    },
  };
  const service = new OrchestrationService({ repository: new FileOrchestrationRepository(root), products, sessions, profileId: 'profile-1', now: clock.now, createId: sequence() });
  return { root, clock, actor, products, sessions, service, projectId: project.projectId, sessionId: session.sessionId };
}

function command(useCaseId: string, commandId: string, actor: PortableActorEnvelope, scopes: PortableCommandEnvelope['scopes'], input: Record<string, unknown>): PortableCommandEnvelope {
  return { kind: 'command', protocolVersion: 1, commandId, useCaseId, actor: { principalId: actor.principalId, delegationChain: actor.delegationChain.map((hop) => hop.actorId) }, scopes, expected: { kind: 'runtime-incarnation', value: 'u10' }, input } as PortableCommandEnvelope;
}
function query(useCaseId: string, actor: PortableActorEnvelope, scopes: PortableQueryEnvelope['scopes'], input: Record<string, unknown>): PortableQueryEnvelope {
  return { kind: 'query', protocolVersion: 1, queryId: crypto.randomUUID(), useCaseId, actor: { principalId: actor.principalId, delegationChain: actor.delegationChain.map((hop) => hop.actorId) }, scopes, input } as PortableQueryEnvelope;
}
function resource(type: string, id: string, revision?: number) { return { type, id, ...(revision === undefined ? {} : { revision: String(revision) }) }; }
function manualClock(start: number) { let value = start; return { start, now: () => value, advance(ms: number) { value += ms; } }; }
function sequence() { let value = 0; return (kind: string) => `${kind}-${++value}`; }
function sequenceByKind() { let project = 0; return (_kind: 'project') => `project-${++project}`; }

class CrashBeforeAutomationCasRepository implements OrchestrationRepository {
  #crashed = false;
  constructor(private readonly inner: OrchestrationRepository) {}
  load(): Promise<OrchestrationStoreSnapshot> { return this.inner.load(); }
  compareAndSwap(expectedGeneration: number, next: OrchestrationStoreSnapshot): Promise<boolean> {
    if (!this.#crashed && next.automations.some((automation) => automation.runs.some((run) => run.state === 'session_created'))) {
      this.#crashed = true;
      throw new Error('simulated crash before orchestration CAS');
    }
    return this.inner.compareAndSwap(expectedGeneration, next);
  }
}
