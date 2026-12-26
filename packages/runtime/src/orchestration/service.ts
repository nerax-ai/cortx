import { createHash } from 'node:crypto';
import {
  ORCHESTRATION_SCHEMA_VERSION,
  type PortableActorEnvelope,
  type PortableAutomation,
  type PortableAutomationRun,
  type PortableCommandEnvelope,
  type PortableGoal,
  type PortableJsonValue,
  type PortablePlan,
  type PortablePlanStep,
  type PortableQueryEnvelope,
  type PortableResourceRevision,
  type PortableProjectSession,
  type PortableSessionOrchestrationContext,
  type PortableTemplate,
  type PortableTemplateBody,
  type PortableTemplateList,
  type PortableTemplateScope,
  type PortableTodo,
  type PortableWorkflowDefinition,
  type PortableWorkflowRun,
  type PortableWorkflowStageRun,
  type PortableWorkflowStopReason,
} from '@cortx-ai/sdk';
import { createActor, isAuthenticatedHuman } from '../actors/actor.js';
import { AggregateCommitLog, type AggregateCommitInput } from '../commit-log/index.js';
import { OPERATION_KIND_DESCRIPTORS, createOperation } from '../operations/index.js';
import type { ProductDomainService } from '../product-sessions/service.js';
import { parseAgentPresetSelection } from '../product-sessions/preset.js';
import { SessionCommandQueue } from '../runs/session-command-queue.js';
import { stableJson } from '../serialization/stable-json.js';
import { OrchestrationDomainError } from './errors.js';
import type { OrchestrationRepository, OrchestrationStoreSnapshot } from './repository.js';

export type OrchestrationAdapterSource = 'web' | 'http' | 'agent-tool' | 'automation';
type IdKind = 'goal' | 'plan' | 'todo' | 'template' | 'workflow' | 'workflow-run' | 'automation' | 'automation-run';

export interface OrchestrationServiceOptions {
  repository: OrchestrationRepository;
  products: ProductDomainService;
  sessions: OrchestrationSessionPort;
  profileId: string;
  commitLog?: AggregateCommitLog;
  now?: () => number;
  createId?: (kind: IdKind) => string;
}

export interface OrchestrationSessionPort {
  ensure(input: {
    sessionId: string;
    creatorPrincipalId: string;
    projectId: string;
    workingDirectory: string;
    configuration: Record<string, PortableJsonValue>;
    source: OrchestrationAdapterSource;
  }): Promise<{ sessionId: string; ownerPrincipalId: string; profileId: string; workingDirectory: string }>;
}

interface Mutation<T> {
  result: T;
  commits: AggregateCommitInput[];
}

export class OrchestrationService {
  readonly #repository: OrchestrationRepository;
  readonly #products: ProductDomainService;
  readonly #sessions: OrchestrationSessionPort;
  readonly #profileId: string;
  readonly #now: () => number;
  readonly #createId: (kind: IdKind) => string;
  readonly #queue = new SessionCommandQueue();
  readonly commitLog: AggregateCommitLog;

  constructor(options: OrchestrationServiceOptions) {
    this.#repository = options.repository;
    this.#products = options.products;
    this.#sessions = options.sessions;
    this.#profileId = options.profileId.trim();
    if (!this.#profileId) throw new Error('profileId must be non-empty');
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? ((kind) => `${kind}_${crypto.randomUUID()}`);
    this.commitLog = options.commitLog ?? options.products.commitLog;
  }

  async executeQuery<T = unknown>(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    _source: OrchestrationAdapterSource = 'http',
  ): Promise<T> {
    assertActor(envelope, actor);
    return this.#queue.runInternal('orchestration', async () => {
      const snapshot = await this.#drainPendingCommitsInternal();
      const input = recordInput(envelope.input);
      switch (envelope.useCaseId) {
        case 'uc.orchestration.session-context':
          return await this.#sessionContext(snapshot, requiredString(input.sessionId, 'sessionId'), actor, envelope) as T;
        case 'uc.template.list':
          return await this.#templateList(snapshot, optionalString(input.projectId), optionalString(input.query), actor, envelope) as T;
        case 'uc.workflow.list':
          return await this.#workflowList(snapshot, optionalString(input.projectId), actor, envelope) as T;
        case 'uc.automation.list':
          return await this.#automationList(snapshot, requiredString(input.projectId, 'projectId'), actor, envelope) as T;
        default:
          throw invalid(`Unsupported orchestration query: ${envelope.useCaseId}`);
      }
    });
  }

  async executeCommand<T = unknown>(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: OrchestrationAdapterSource = 'http',
  ): Promise<T> {
    assertActor(envelope, actor);
    // Old writes remain invalid even when a historical command receipt could be replayed.
    if (envelope.useCaseId === 'uc.template.create' || envelope.useCaseId === 'uc.template.update') {
      const input = recordInput(envelope.input);
      if (input.body !== undefined) parseTemplateBody(input.body);
    }
    return this.#queue.runInternal('orchestration', async () => {
      await this.#drainPendingCommitsInternal();
      const payloadHash = hashPayload({
        useCaseId: envelope.useCaseId,
        principalId: actor.principalId,
        scopes: envelope.scopes,
        expected: envelope.expected,
        input: envelope.input,
      });
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const snapshot = await this.#repository.load();
        const receipt = snapshot.commands.find((candidate) => candidate.commandId === envelope.commandId);
        if (receipt) {
          if (receipt.useCaseId !== envelope.useCaseId || receipt.payloadHash !== payloadHash) {
            throw new OrchestrationDomainError('command_conflict', 'commandId was already used for a different orchestration mutation');
          }
          return structuredClone(receipt.result) as T;
        }
        const mutation = await this.#apply(snapshot, envelope, actor, source);
        const next: OrchestrationStoreSnapshot = {
          ...snapshot,
          generation: snapshot.generation + 1,
          commands: [...snapshot.commands, {
            commandId: requiredString(envelope.commandId, 'commandId'),
            useCaseId: envelope.useCaseId,
            payloadHash,
            result: structuredClone(mutation.result),
          }],
          pendingCommits: [...snapshot.pendingCommits, ...mutation.commits],
        };
        if (await this.#repository.compareAndSwap(snapshot.generation, next)) {
          await this.#drainPendingCommitsInternal();
          return structuredClone(mutation.result) as T;
        }
      }
      throw new OrchestrationDomainError('revision_conflict', 'Orchestration state changed concurrently; retry the command');
    });
  }

  async runSchedulerTick(): Promise<void> {
    const snapshot = await this.#repository.load();
    const now = this.#now();
    const due = snapshot.automations.filter((automation) =>
      automation.state === 'active' && automation.nextRunAt !== undefined && automation.nextRunAt <= now);
    for (const automation of due) {
      const actor = automationActor(automation);
      const scheduledFor = automation.nextRunAt!;
      await this.executeCommand({
        kind: 'command',
        protocolVersion: 1,
        commandId: `automation:${automation.automationId}:due:${scheduledFor}`,
        useCaseId: 'uc.automation.run-due',
        actor: { principalId: actor.principalId, delegationChain: actor.delegationChain.map((hop) => hop.actorId) },
        scopes: [
          { type: 'project', id: automation.projectId },
          { type: 'automation', id: automation.automationId, revision: String(automation.revision) },
        ],
        expected: { kind: 'resource-revision', value: String(automation.revision) },
        input: { automationId: automation.automationId, expectedRevision: automation.revision, scheduledFor },
      }, actor, 'automation');
    }
  }

  async #apply(
    snapshot: OrchestrationStoreSnapshot,
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: OrchestrationAdapterSource,
  ): Promise<Mutation<unknown>> {
    const input = recordInput(envelope.input);
    switch (envelope.useCaseId) {
      case 'uc.goal.put': return this.#putGoal(snapshot, envelope, input, actor);
      case 'uc.goal.complete': return this.#transitionGoal(snapshot, envelope, input, actor, 'completed');
      case 'uc.goal.clear': return this.#transitionGoal(snapshot, envelope, input, actor, 'cleared');
      case 'uc.plan.put': return this.#putPlan(snapshot, envelope, input, actor);
      case 'uc.plan.review.request-revision': return this.#reviewPlan(snapshot, envelope, input, actor, 'revision_requested');
      case 'uc.plan.review.approve': requireHuman(actor, 'Plan approval'); return this.#reviewPlan(snapshot, envelope, input, actor, 'approved');
      case 'uc.plan.step.update': return this.#updatePlanStep(snapshot, envelope, input, actor);
      case 'uc.plan.step.retry': return this.#retryPlanStep(snapshot, envelope, input, actor);
      case 'uc.plan.complete': return this.#completePlan(snapshot, envelope, input, actor);
      case 'uc.todo.put': return this.#putTodo(snapshot, envelope, input, actor);
      case 'uc.template.create': return this.#createTemplate(snapshot, envelope, input, actor);
      case 'uc.template.update': return this.#updateTemplate(snapshot, envelope, input, actor);
      case 'uc.template.apply': return await this.#applyTemplate(snapshot, envelope, input, actor, source);
      case 'uc.workflow.create': return this.#createWorkflow(snapshot, envelope, input, actor);
      case 'uc.workflow.update': return this.#updateWorkflow(snapshot, envelope, input, actor);
      case 'uc.workflow.run.start': return await this.#startWorkflow(snapshot, envelope, input, actor);
      case 'uc.workflow.run.advance': return await this.#advanceWorkflow(snapshot, envelope, input, actor);
      case 'uc.workflow.run.control': return await this.#controlWorkflow(snapshot, envelope, input, actor);
      case 'uc.automation.create': requireHuman(actor, 'Automation schedule creation'); return await this.#createAutomation(snapshot, envelope, input, actor);
      case 'uc.automation.update': return await this.#updateAutomation(snapshot, envelope, input, actor);
      case 'uc.automation.activate': requireHuman(actor, 'Automation activation'); return this.#activateAutomation(snapshot, envelope, input, actor);
      case 'uc.automation.pause': requireHuman(actor, 'Automation pause'); return this.#pauseAutomation(snapshot, envelope, input, actor);
      case 'uc.automation.run-now': requireHuman(actor, 'Automation run-now'); return await this.#runAutomation(snapshot, envelope, input, actor, 'run-now');
      case 'uc.automation.resume': requireHuman(actor, 'Automation attention recovery'); return await this.#resumeAutomation(snapshot, envelope, input, actor);
      case 'uc.automation.run-due': requireAutomation(actor, source); return await this.#runAutomation(snapshot, envelope, input, actor, 'scheduled');
      default: throw invalid(`Unsupported orchestration command: ${envelope.useCaseId}`);
    }
  }

  async #sessionContext(snapshot: OrchestrationStoreSnapshot, sessionId: string, actor: PortableActorEnvelope, envelope: PortableQueryEnvelope): Promise<PortableSessionOrchestrationContext> {
    const session = await this.#session(sessionId, actor);
    requireScope(envelope, 'project', session.projectId);
    requireScope(envelope, 'session', session.sessionId);
    const plan = latest(snapshot.plans.filter((item) => item.sessionId === sessionId));
    const todos = snapshot.todos.filter((item) => item.sessionId === sessionId && item.state !== 'cancelled').sort(byCreatedAt);
    const steps = plan?.steps ?? [];
    return {
      schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
      projectId: session.projectId,
      sessionId,
      goal: latest(snapshot.goals.filter((item) => item.sessionId === sessionId && item.state !== 'cleared')),
      plan,
      todos,
      workflowRuns: snapshot.workflowRuns.filter((item) => item.sessionId === sessionId).sort(byUpdatedAtDesc),
      progress: {
        total: steps.length + todos.length,
        completed: steps.filter((step) => step.status === 'completed').length + todos.filter((todo) => todo.state === 'completed').length,
        failed: steps.filter((step) => step.status === 'failed').length,
      },
    };
  }

  async #templateList(snapshot: OrchestrationStoreSnapshot, projectId: string | undefined, query: string | undefined, actor: PortableActorEnvelope, envelope: PortableQueryEnvelope): Promise<PortableTemplateList> {
    const project = projectId ? await this.#project(projectId, actor) : undefined;
    if (projectId) {
      requireScope(envelope, 'project', projectId);
    }
    const needle = query?.trim().toLocaleLowerCase();
    const templates = snapshot.templates.filter((template) =>
      template.ownerPrincipalId === actor.principalId &&
      template.profileId === (project?.profileId ?? this.#profileId) &&
      template.state === 'active' &&
      (template.scope.kind === 'global' || template.scope.projectId === projectId) &&
      (!needle || `${template.name}\n${template.description}\n${stableJson(template.body)}`.toLocaleLowerCase().includes(needle)))
      .sort(byUpdatedAtDesc)
      .map((template) => ({ ...structuredClone(template), inheritance: template.scope.kind }));
    return { schemaVersion: ORCHESTRATION_SCHEMA_VERSION, ...(projectId ? { projectId } : {}), ...(query ? { query } : {}), templates };
  }

  async #workflowList(snapshot: OrchestrationStoreSnapshot, projectId: string | undefined, actor: PortableActorEnvelope, envelope: PortableQueryEnvelope) {
    const project = projectId ? await this.#project(projectId, actor) : undefined;
    if (projectId) {
      requireScope(envelope, 'project', projectId);
    }
    return {
      schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
      workflows: snapshot.workflows.filter((workflow) => workflow.ownerPrincipalId === actor.principalId && workflow.profileId === (project?.profileId ?? this.#profileId) && workflow.state === 'active' && (workflow.scope.kind === 'global' || workflow.scope.projectId === projectId)).sort(byUpdatedAtDesc),
    };
  }

  async #automationList(snapshot: OrchestrationStoreSnapshot, projectId: string, actor: PortableActorEnvelope, envelope: PortableQueryEnvelope) {
    await this.#project(projectId, actor);
    requireScope(envelope, 'project', projectId);
    return { schemaVersion: ORCHESTRATION_SCHEMA_VERSION, automations: snapshot.automations.filter((item) => item.projectId === projectId && item.ownerPrincipalId === actor.principalId).sort(byUpdatedAtDesc) };
  }

  async #putGoal(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableGoal>> {
    const session = await this.#sessionScope(envelope, input, actor);
    const expectedRevision = optionalRevision(input.expectedRevision);
    const current = latest(snapshot.goals.filter((goal) => goal.sessionId === session.sessionId && goal.state !== 'cleared'));
    if (current && expectedRevision === undefined) throw invalid('expectedRevision is required to update the current Goal');
    if (!current && expectedRevision !== undefined) throw notFound('Goal not found');
    const now = this.#now();
    const next = current
      ? revise(current, actor, envelope.useCaseId, now, {
          ...current,
          title: requiredString(input.title, 'title'),
          description: optionalString(input.description) ?? '',
          state: 'active' as const,
        }, expectedRevision!)
      : createRevision({
          schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
          goalId: this.#createId('goal'),
          projectId: session.projectId,
          sessionId: session.sessionId,
          ownerPrincipalId: actor.principalId,
          title: requiredString(input.title, 'title'),
          description: optionalString(input.description) ?? '',
          state: 'active' as const,
          revision: 1,
          createdAt: now,
          updatedAt: now,
          history: [],
        }, actor, envelope.useCaseId);
    replaceById(snapshot.goals, next, 'goalId');
    return mutation(next, commit(envelope, actor, 'goal', next.goalId, next));
  }

  async #transitionGoal(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope, state: 'completed' | 'cleared'): Promise<Mutation<PortableGoal>> {
    const session = await this.#sessionScope(envelope, input, actor);
    const goal = requireOwned(snapshot.goals, 'goalId', requiredString(input.goalId, 'goalId'), actor, 'Goal');
    if (goal.sessionId !== session.sessionId) throw forbidden('Goal is outside the Session scope');
    const next = revise(goal, actor, envelope.useCaseId, this.#now(), { ...goal, state }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.goals, next, 'goalId');
    return mutation(next, commit(envelope, actor, 'goal', next.goalId, next));
  }

  async #putPlan(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortablePlan>> {
    const session = await this.#sessionScope(envelope, input, actor);
    const planId = optionalString(input.planId);
    const current = planId ? requireOwned(snapshot.plans, 'planId', planId, actor, 'Plan') : undefined;
    if (current && current.sessionId !== session.sessionId) throw forbidden('Plan is outside the Session scope');
    const steps = parsePlanSteps(input.steps, current?.steps);
    const now = this.#now();
    const next = current
      ? revise(current, actor, envelope.useCaseId, now, {
          ...current,
          goalId: optionalString(input.goalId),
          title: requiredString(input.title, 'title'),
          reviewState: 'draft' as const,
          revisionRequest: undefined,
          completionState: 'active' as const,
          steps,
        }, requiredRevision(input.expectedRevision))
      : createRevision({
          schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
          planId: this.#createId('plan'),
          projectId: session.projectId,
          sessionId: session.sessionId,
          ...(optionalString(input.goalId) ? { goalId: optionalString(input.goalId)! } : {}),
          ownerPrincipalId: actor.principalId,
          title: requiredString(input.title, 'title'),
          reviewState: 'draft' as const,
          completionState: 'active' as const,
          steps,
          revision: 1,
          createdAt: now,
          updatedAt: now,
          history: [],
        }, actor, envelope.useCaseId);
    replaceById(snapshot.plans, next, 'planId');
    return mutation(next, commit(envelope, actor, 'plan', next.planId, next));
  }

  async #reviewPlan(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope, reviewState: 'revision_requested' | 'approved'): Promise<Mutation<PortablePlan>> {
    const plan = await this.#scopedPlan(snapshot, envelope, input, actor);
    const revisionRequest = reviewState === 'revision_requested' ? requiredString(input.message, 'message') : undefined;
    const next = revise(plan, actor, envelope.useCaseId, this.#now(), { ...plan, reviewState, revisionRequest }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.plans, next, 'planId');
    return mutation(next, commit(envelope, actor, 'plan', next.planId, next));
  }

  async #updatePlanStep(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortablePlan>> {
    const plan = await this.#scopedPlan(snapshot, envelope, input, actor);
    if (plan.reviewState !== 'approved') throw invalidState('Only an approved Plan can advance');
    const stepId = requiredString(input.stepId, 'stepId');
    const status = input.status;
    if (!['pending', 'in_progress', 'completed', 'failed'].includes(String(status))) throw invalid('status is invalid');
    const now = this.#now();
    const steps = plan.steps.map((step) => step.stepId === stepId ? {
      ...step,
      status: status as PortablePlanStep['status'],
      ...(status === 'completed' ? { completedAt: now, failure: undefined } : {}),
      ...(status === 'failed' ? { failure: requiredString(input.failure, 'failure'), completedAt: undefined } : {}),
    } : step);
    if (!steps.some((step) => step.stepId === stepId)) throw notFound('Plan step not found');
    const next = revise(plan, actor, envelope.useCaseId, now, { ...plan, steps }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.plans, next, 'planId');
    return mutation(next, commit(envelope, actor, 'plan', next.planId, next));
  }

  async #retryPlanStep(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortablePlan>> {
    const plan = await this.#scopedPlan(snapshot, envelope, input, actor);
    const stepId = requiredString(input.stepId, 'stepId');
    const failed = plan.steps.find((step) => step.stepId === stepId);
    if (!failed) throw notFound('Plan step not found');
    if (failed.status !== 'failed') throw invalidState('Only a failed Plan step can be retried');
    const steps = plan.steps.map((step) => step.stepId === stepId ? { ...step, status: 'pending' as const, attempt: step.attempt + 1, failure: undefined } : step);
    const next = revise(plan, actor, envelope.useCaseId, this.#now(), { ...plan, steps }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.plans, next, 'planId');
    return mutation(next, commit(envelope, actor, 'plan', next.planId, next));
  }

  async #completePlan(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortablePlan>> {
    const plan = await this.#scopedPlan(snapshot, envelope, input, actor);
    if (plan.steps.some((step) => step.status !== 'completed')) throw invalidState('Every Plan step must be completed first');
    const next = revise(plan, actor, envelope.useCaseId, this.#now(), { ...plan, completionState: 'completed' as const }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.plans, next, 'planId');
    return mutation(next, commit(envelope, actor, 'plan', next.planId, next));
  }

  async #putTodo(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableTodo>> {
    const session = await this.#sessionScope(envelope, input, actor);
    const todoId = optionalString(input.todoId);
    const current = todoId ? requireOwned(snapshot.todos, 'todoId', todoId, actor, 'Todo') : undefined;
    if (current && current.sessionId !== session.sessionId) throw forbidden('Todo is outside the Session scope');
    const state = input.state === undefined ? current?.state ?? 'pending' : parseTodoState(input.state);
    const now = this.#now();
    const next = current
      ? revise(current, actor, envelope.useCaseId, now, { ...current, title: requiredString(input.title, 'title'), state }, requiredRevision(input.expectedRevision))
      : createRevision({ schemaVersion: ORCHESTRATION_SCHEMA_VERSION, todoId: this.#createId('todo'), projectId: session.projectId, sessionId: session.sessionId, ownerPrincipalId: actor.principalId, ...(optionalString(input.turnId) ? { turnId: optionalString(input.turnId)! } : {}), title: requiredString(input.title, 'title'), state, revision: 1, createdAt: now, updatedAt: now, history: [] }, actor, envelope.useCaseId);
    replaceById(snapshot.todos, next, 'todoId');
    return mutation(next, commit(envelope, actor, 'todo', next.todoId, next));
  }

  async #createTemplate(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableTemplate>> {
    const { scope, profileId } = await this.#templateScope(input.scope, actor, envelope);
    const now = this.#now();
    const next = createRevision({
      schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
      templateId: this.#createId('template'),
      profileId,
      ownerPrincipalId: actor.principalId,
      scope,
      kind: parseTemplateKind(input.kind),
      name: requiredString(input.name, 'name'),
      description: optionalString(input.description) ?? '',
      body: parseTemplateBody(input.body),
      state: 'active' as const,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      history: [],
    }, actor, envelope.useCaseId);
    snapshot.templates.push(next);
    return mutation(next, commit(envelope, actor, 'template', next.templateId, next));
  }

  async #updateTemplate(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableTemplate>> {
    const current = requireOwned(snapshot.templates, 'templateId', requiredString(input.templateId, 'templateId'), actor, 'Template');
    this.#assertProfile(current.profileId);
    requireScope(envelope, 'template', current.templateId);
    if (current.scope.kind === 'project') await this.#project(current.scope.projectId, actor);
    const next = revise(current, actor, envelope.useCaseId, this.#now(), {
      ...current,
      name: input.name === undefined ? current.name : requiredString(input.name, 'name'),
      description: input.description === undefined ? current.description : requiredString(input.description, 'description'),
      body: input.body === undefined ? current.body : parseTemplateBody(input.body),
      state: input.state === undefined ? current.state : parseActiveState(input.state),
    }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.templates, next, 'templateId');
    return mutation(next, commit(envelope, actor, 'template', next.templateId, next));
  }

  async #applyTemplate(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope, source: OrchestrationAdapterSource): Promise<Mutation<{ template: PortableTemplate; session: PortableProjectSession; inheritance: 'global' | 'project' }>> {
    const projectId = requiredString(input.projectId, 'projectId');
    const project = await this.#project(projectId, actor);
    requireScope(envelope, 'project', projectId);
    const template = requireOwned(snapshot.templates, 'templateId', requiredString(input.templateId, 'templateId'), actor, 'Template');
    this.#assertProfile(template.profileId);
    requireScope(envelope, 'template', template.templateId);
    requireRevision(template.revision, requiredRevision(input.expectedRevision), 'Template');
    if (template.state !== 'active') throw invalidState('Archived Template cannot be applied');
    if (template.profileId !== project.profileId) throw forbidden('Template is outside the Server profile');
    if (template.scope.kind === 'project' && template.scope.projectId !== projectId) throw forbidden('Template is outside the Project scope');
    assertTemplatePresetAvailable(template);
    const overrides = {
      ...(template.body.overrides ?? {}),
      ...(template.body.prompt ? { promptTemplate: template.body.prompt } : {}),
      ...(template.body.command ? { commandPreset: template.body.command } : {}),
      templateReference: { templateId: template.templateId, revision: template.revision, scope: template.scope.kind },
    } as Record<string, PortableJsonValue>;
    const runtimeSession = await this.#sessions.ensure({
      sessionId: stableOrchestrationSessionId(`template:${envelope.commandId}`),
      creatorPrincipalId: actor.principalId,
      projectId,
      workingDirectory: project.workspace.canonicalPath,
      configuration: overrides,
      source,
    });
    const session = await this.#products.registerSession({
      actor,
      commandId: `orchestration:${envelope.commandId}:session`,
      projectId,
      expectedProjectRevision: project.revision,
      session: runtimeSession,
      title: template.body.title ?? template.name,
      ...(template.body.agentPreset ? { agentPreset: template.body.agentPreset } : {}),
      overrides,
    });
    return mutation({ template, session, inheritance: template.scope.kind }, []);
  }

  async #createWorkflow(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableWorkflowDefinition>> {
    const { scope, profileId } = await this.#templateScope(input.scope, actor, envelope);
    const now = this.#now();
    const next = createRevision({ schemaVersion: ORCHESTRATION_SCHEMA_VERSION, workflowId: this.#createId('workflow'), profileId, ownerPrincipalId: actor.principalId, scope, name: requiredString(input.name, 'name'), description: optionalString(input.description) ?? '', stages: parseWorkflowStages(input.stages), state: 'active' as const, revision: 1, createdAt: now, updatedAt: now, history: [] }, actor, envelope.useCaseId);
    snapshot.workflows.push(next);
    return mutation(next, commit(envelope, actor, 'workflow', next.workflowId, next));
  }

  async #updateWorkflow(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableWorkflowDefinition>> {
    const current = requireOwned(snapshot.workflows, 'workflowId', requiredString(input.workflowId, 'workflowId'), actor, 'Workflow');
    this.#assertProfile(current.profileId);
    requireScope(envelope, 'workflow', current.workflowId);
    const next = revise(current, actor, envelope.useCaseId, this.#now(), { ...current, name: input.name === undefined ? current.name : requiredString(input.name, 'name'), description: input.description === undefined ? current.description : requiredString(input.description, 'description'), stages: input.stages === undefined ? current.stages : parseWorkflowStages(input.stages), state: input.state === undefined ? current.state : parseActiveState(input.state) }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.workflows, next, 'workflowId');
    return mutation(next, commit(envelope, actor, 'workflow', next.workflowId, next));
  }

  async #startWorkflow(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableWorkflowRun>> {
    const session = await this.#sessionScope(envelope, input, actor);
    const workflow = requireOwned(snapshot.workflows, 'workflowId', requiredString(input.workflowId, 'workflowId'), actor, 'Workflow');
    this.#assertProfile(workflow.profileId);
    requireScope(envelope, 'workflow', workflow.workflowId);
    requireRevision(workflow.revision, requiredRevision(input.expectedRevision), 'Workflow');
    if (workflow.state !== 'active' || workflow.stages.length === 0) throw invalidState('Workflow must be active and contain a stage');
    if (workflow.profileId !== session.profileId) throw forbidden('Workflow is outside the Server profile');
    if (workflow.scope.kind === 'project' && workflow.scope.projectId !== session.projectId) throw forbidden('Workflow is outside the Project scope');
    const now = this.#now();
    const workflowRunId = this.#createId('workflow-run');
    const operation = { ...createOperation({ operationId: `operation:${workflowRunId}`, kind: 'workflow', owner: { type: 'workflow', id: workflowRunId }, now }), state: 'running' as const, revision: 2 };
    const stages: PortableWorkflowStageRun[] = workflow.stages.map((stage, index) => ({ stageId: stage.stageId, title: stage.title, state: index === 0 ? 'running' : 'pending', attempt: 1, ...(stage.input === undefined ? {} : { input: stage.input }) }));
    const run = createRevision({ schemaVersion: ORCHESTRATION_SCHEMA_VERSION, workflowRunId, workflowId: workflow.workflowId, workflowRevision: workflow.revision, projectId: session.projectId, sessionId: session.sessionId, ownerPrincipalId: actor.principalId, operation, operationDescriptor: OPERATION_KIND_DESCRIPTORS.workflow, stages, currentStageIndex: 0, ...(input.inputs === undefined ? {} : { inputs: toPortableJson(input.inputs) }), revision: 1, createdAt: now, updatedAt: now, history: [] }, actor, envelope.useCaseId);
    snapshot.workflowRuns.push(run);
    return mutation(run, commit(envelope, actor, 'workflow-run', run.workflowRunId, run));
  }

  async #advanceWorkflow(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableWorkflowRun>> {
    const run = await this.#scopedWorkflowRun(snapshot, envelope, input, actor);
    const workflow = requireOwned(snapshot.workflows, 'workflowId', run.workflowId, actor, 'Workflow');
    const stage = run.stages[run.currentStageIndex];
    const definition = workflow.stages[run.currentStageIndex];
    if (!stage || !definition || stage.state !== 'running') throw invalidState('Workflow has no running stage');
    const now = this.#now();
    let next: PortableWorkflowRun;
    if (definition.stopFor && !(input.confirmed === true && isAuthenticatedHuman(actor))) {
      next = revise(run, actor, envelope.useCaseId, now, {
        ...run,
        operation: updateOperation(run, 'attention_required', now),
        stopReason: attentionStop(definition.stopFor, stage.stageId),
      }, requiredRevision(input.expectedRevision));
    } else if (input.failure !== undefined) {
      const stages = run.stages.map((item, index) => index === run.currentStageIndex ? { ...item, state: 'failed' as const, failure: requiredString(input.failure, 'failure') } : item);
      next = revise(run, actor, envelope.useCaseId, now, { ...run, stages, operation: updateOperation(run, 'failed', now, { code: 'stage_failed', message: requiredString(input.failure, 'failure'), retryable: true }), stopReason: { code: 'stage-failed', message: requiredString(input.failure, 'failure'), stageId: stage.stageId, recovery: 'retry-stage' } }, requiredRevision(input.expectedRevision));
    } else {
      const last = run.currentStageIndex === run.stages.length - 1;
      const stages = run.stages.map((item, index) => index === run.currentStageIndex
        ? { ...item, state: 'succeeded' as const, ...(input.output === undefined ? {} : { output: toPortableJson(input.output) }) }
        : index === run.currentStageIndex + 1 ? { ...item, state: 'running' as const } : item);
      next = revise(run, actor, envelope.useCaseId, now, { ...run, stages, currentStageIndex: last ? run.currentStageIndex : run.currentStageIndex + 1, operation: updateOperation(run, last ? 'succeeded' : 'running', now), ...(last && input.output !== undefined ? { outputs: toPortableJson(input.output) } : {}), stopReason: undefined }, requiredRevision(input.expectedRevision));
    }
    replaceById(snapshot.workflowRuns, next, 'workflowRunId');
    return mutation(next, commit(envelope, actor, 'workflow-run', next.workflowRunId, next));
  }

  async #controlWorkflow(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableWorkflowRun>> {
    const run = await this.#scopedWorkflowRun(snapshot, envelope, input, actor);
    const action = requiredString(input.action, 'action');
    const now = this.#now();
    let patch: Partial<PortableWorkflowRun>;
    if (action === 'pause' && ['running', 'waiting'].includes(run.operation.state)) patch = { operation: updateOperation(run, 'paused', now), stopReason: { code: 'paused', message: 'Workflow paused', recovery: 'resume' } };
    else if (action === 'cancel' && ['queued', 'running', 'waiting', 'paused', 'attention_required'].includes(run.operation.state)) patch = { operation: updateOperation(run, 'cancelled', now), stages: run.stages.map((stage) => stage.state === 'running' ? { ...stage, state: 'cancelled' as const } : stage), stopReason: { code: 'cancelled', message: 'Workflow cancelled', recovery: 'none' } };
    else if (action === 'retry' && run.operation.state === 'failed') patch = { operation: updateOperation(run, 'running', now), stages: run.stages.map((stage, index) => index === run.currentStageIndex ? { ...stage, state: 'running' as const, attempt: stage.attempt + 1, failure: undefined } : stage), stopReason: undefined };
    else if (action === 'resume' && ['paused', 'attention_required'].includes(run.operation.state)) {
      if (run.operation.state === 'attention_required') requireHuman(actor, 'Workflow attention recovery');
      patch = { operation: updateOperation(run, 'running', now), stopReason: undefined };
    } else throw invalidState(`Cannot ${action} Workflow while it is ${run.operation.state}`);
    const next = revise(run, actor, envelope.useCaseId, now, { ...run, ...patch }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.workflowRuns, next, 'workflowRunId');
    return mutation(next, commit(envelope, actor, 'workflow-run', next.workflowRunId, next));
  }

  async #createAutomation(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableAutomation>> {
    const projectId = requiredString(input.projectId, 'projectId');
    const project = await this.#project(projectId, actor);
    requireScope(envelope, 'project', projectId);
    const template = requireOwned(snapshot.templates, 'templateId', requiredString(input.templateId, 'templateId'), actor, 'Template');
    this.#assertProfile(template.profileId);
    if (template.profileId !== project.profileId) throw forbidden('Template is outside the Server profile');
    if (template.scope.kind === 'project' && template.scope.projectId !== projectId) throw forbidden('Template is outside the Project scope');
    const workflowId = optionalString(input.workflowId);
    if (workflowId) {
      const workflow = requireOwned(snapshot.workflows, 'workflowId', workflowId, actor, 'Workflow');
      this.#assertProfile(workflow.profileId);
      if (workflow.profileId !== project.profileId) throw forbidden('Workflow is outside the Server profile');
      if (workflow.scope.kind === 'project' && workflow.scope.projectId !== projectId) throw forbidden('Workflow is outside the Project scope');
    }
    const now = this.#now();
    const next = createRevision({ schemaVersion: ORCHESTRATION_SCHEMA_VERSION, automationId: this.#createId('automation'), projectId, ownerPrincipalId: actor.principalId, name: requiredString(input.name, 'name'), templateId: template.templateId, ...(workflowId ? { workflowId } : {}), schedule: parseSchedule(input.schedule), delegatedCapabilities: parseCapabilities(input.delegatedCapabilities), ...(parseAttention(input.stopFor) ? { stopFor: parseAttention(input.stopFor)! } : {}), state: 'draft' as const, runs: [], revision: 1, createdAt: now, updatedAt: now, history: [] }, actor, envelope.useCaseId);
    snapshot.automations.push(next);
    return mutation(next, commit(envelope, actor, 'automation', next.automationId, next));
  }

  async #updateAutomation(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableAutomation>> {
    const current = await this.#scopedAutomation(snapshot, envelope, input, actor);
    const delegatedCapabilities = input.delegatedCapabilities === undefined ? current.delegatedCapabilities : parseCapabilities(input.delegatedCapabilities);
    if (delegatedCapabilities.some((capability) => !current.delegatedCapabilities.includes(capability))) requireHuman(actor, 'Automation capability expansion');
    if (input.schedule !== undefined) requireHuman(actor, 'Automation schedule update');
    if (input.stopFor !== undefined) requireHuman(actor, 'Automation attention policy update');
    const schedule = input.schedule === undefined ? current.schedule : parseSchedule(input.schedule);
    const now = this.#now();
    const next = revise(current, actor, envelope.useCaseId, now, { ...current, name: input.name === undefined ? current.name : requiredString(input.name, 'name'), schedule, delegatedCapabilities, stopFor: input.stopFor === undefined ? current.stopFor : parseAttention(input.stopFor), nextRunAt: current.state === 'active' ? now + schedule.everyMs : current.nextRunAt }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.automations, next, 'automationId');
    return mutation(next, commit(envelope, actor, 'automation', next.automationId, next));
  }

  async #activateAutomation(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableAutomation>> {
    const current = await this.#scopedAutomation(snapshot, envelope, input, actor);
    if (!['draft', 'paused'].includes(current.state)) throw invalidState('Only draft or paused Automation can activate');
    const now = this.#now();
    const next = revise(current, actor, envelope.useCaseId, now, { ...current, state: 'active' as const, nextRunAt: now + current.schedule.everyMs }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.automations, next, 'automationId');
    return mutation(next, commit(envelope, actor, 'automation', next.automationId, next));
  }

  async #pauseAutomation(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableAutomation>> {
    const current = await this.#scopedAutomation(snapshot, envelope, input, actor);
    if (!['active', 'attention_required'].includes(current.state)) throw invalidState('Automation is not active');
    const next = revise(current, actor, envelope.useCaseId, this.#now(), { ...current, state: 'paused' as const, nextRunAt: undefined }, requiredRevision(input.expectedRevision));
    replaceById(snapshot.automations, next, 'automationId');
    return mutation(next, commit(envelope, actor, 'automation', next.automationId, next));
  }

  async #runAutomation(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope, trigger: 'scheduled' | 'run-now'): Promise<Mutation<PortableAutomation>> {
    const current = await this.#scopedAutomation(snapshot, envelope, input, actor);
    if (trigger === 'scheduled' && current.state !== 'active') throw invalidState('Only an active Automation may run on schedule');
    if (trigger === 'run-now' && !['active', 'paused', 'draft'].includes(current.state)) throw invalidState('Automation cannot run now while attention is required');
    const scheduledFor = trigger === 'scheduled' ? requiredTimestamp(input.scheduledFor, 'scheduledFor') : this.#now();
    return this.#performAutomationRun(snapshot, envelope, current, actor, trigger, scheduledFor, false);
  }

  async #resumeAutomation(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<Mutation<PortableAutomation>> {
    const current = await this.#scopedAutomation(snapshot, envelope, input, actor);
    if (current.state !== 'attention_required') throw invalidState('Automation is not waiting for human attention');
    const pending = [...current.runs].reverse().find((run) => run.state === 'attention_required');
    if (!pending) throw invalidState('Automation attention run is missing');
    return this.#performAutomationRun(snapshot, envelope, current, actor, 'human-resume', pending.scheduledFor, true);
  }

  async #performAutomationRun(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, current: PortableAutomation, actor: PortableActorEnvelope, trigger: PortableAutomationRun['trigger'], scheduledFor: number, confirmed: boolean): Promise<Mutation<PortableAutomation>> {
    const now = this.#now();
    const existingAttention = trigger === 'human-resume' ? [...current.runs].reverse().find((run) => run.state === 'attention_required') : undefined;
    const automationRunId = existingAttention?.automationRunId ?? stableAutomationRunId(envelope.commandId);
    if (current.stopFor && !confirmed) {
      const run: PortableAutomationRun = { automationRunId, trigger: trigger === 'human-resume' ? 'human-resume' : trigger, scheduledFor, state: 'attention_required', stopReason: attentionStop(current.stopFor), resumeState: current.state as 'draft' | 'active' | 'paused', ...(current.nextRunAt === undefined ? {} : { resumeNextRunAt: current.nextRunAt }), createdAt: now };
      const next = revise(current, actor, envelope.useCaseId, now, { ...current, state: 'attention_required' as const, nextRunAt: undefined, runs: [...current.runs, run] }, requiredRevision(recordInput(envelope.input).expectedRevision));
      replaceById(snapshot.automations, next, 'automationId');
      return mutation(next, commit(envelope, actor, 'automation', next.automationId, next));
    }
    const template = requireOwned(snapshot.templates, 'templateId', current.templateId, { ...actor, principalId: current.ownerPrincipalId }, 'Template');
    this.#assertProfile(template.profileId);
    assertTemplatePresetAvailable(template);
    const project = await this.#project(current.projectId, { ...actor, principalId: current.ownerPrincipalId });
    const executor = automationActor(current);
    const overrides = { ...(template.body.overrides ?? {}), ...(template.body.prompt ? { promptTemplate: template.body.prompt } : {}), ...(template.body.command ? { commandPreset: template.body.command } : {}), automationReference: { automationId: current.automationId, revision: current.revision, delegatedCapabilities: current.delegatedCapabilities } } as Record<string, PortableJsonValue>;
    const runtimeSession = await this.#sessions.ensure({ sessionId: stableOrchestrationSessionId(`automation:${automationRunId}`), creatorPrincipalId: executor.principalId, projectId: current.projectId, workingDirectory: project.workspace.canonicalPath, configuration: overrides, source: 'automation' });
    const session = await this.#products.registerSession({ actor: executor, commandId: `orchestration:${automationRunId}:session`, projectId: current.projectId, expectedProjectRevision: project.revision, session: runtimeSession, title: template.body.title ?? template.name, ...(template.body.agentPreset ? { agentPreset: template.body.agentPreset } : {}), overrides });
    const completed: PortableAutomationRun = { automationRunId, trigger, scheduledFor, state: 'session_created', sessionId: session.sessionId, createdAt: existingAttention?.createdAt ?? now, completedAt: now };
    const runs = existingAttention ? current.runs.map((run) => run.automationRunId === automationRunId ? completed : run) : [...current.runs, completed];
    const originTrigger = existingAttention?.trigger === 'scheduled' ? 'scheduled' : trigger === 'scheduled' ? 'scheduled' : 'run-now';
    const resumedState = existingAttention?.resumeState ?? current.state;
    const state = originTrigger === 'scheduled' ? 'active' : resumedState;
    const nextRunAt = originTrigger === 'scheduled'
      ? nextScheduledTime(scheduledFor, current.schedule.everyMs, now)
      : existingAttention?.resumeNextRunAt ?? current.nextRunAt;
    const next = revise(current, actor, envelope.useCaseId, now, { ...current, state, ...(nextRunAt === undefined ? { nextRunAt: undefined } : { nextRunAt }), runs }, requiredRevision(recordInput(envelope.input).expectedRevision));
    replaceById(snapshot.automations, next, 'automationId');
    return mutation(next, commit(envelope, actor, 'automation', next.automationId, next));
  }

  async #sessionScope(envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<PortableProjectSession> {
    const sessionId = requiredString(input.sessionId ?? envelope.scopes.find((scope) => scope.type === 'session')?.id, 'sessionId');
    const session = await this.#session(sessionId, actor);
    requireScope(envelope, 'project', session.projectId);
    requireScope(envelope, 'session', session.sessionId);
    return session;
  }

  async #scopedPlan(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<PortablePlan> {
    const plan = requireOwned(snapshot.plans, 'planId', requiredString(input.planId, 'planId'), actor, 'Plan');
    await this.#sessionScope(envelope, { sessionId: plan.sessionId }, actor);
    requireScope(envelope, 'plan', plan.planId);
    return plan;
  }

  async #scopedWorkflowRun(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<PortableWorkflowRun> {
    const run = requireOwned(snapshot.workflowRuns, 'workflowRunId', requiredString(input.workflowRunId, 'workflowRunId'), actor, 'Workflow Run');
    await this.#sessionScope(envelope, { sessionId: run.sessionId }, actor);
    requireScope(envelope, 'workflow-run', run.workflowRunId);
    return run;
  }

  async #scopedAutomation(snapshot: OrchestrationStoreSnapshot, envelope: PortableCommandEnvelope, input: Record<string, unknown>, actor: PortableActorEnvelope): Promise<PortableAutomation> {
    const automation = requireOwned(snapshot.automations, 'automationId', requiredString(input.automationId, 'automationId'), { ...actor, principalId: actor.principalId }, 'Automation');
    await this.#project(automation.projectId, { ...actor, principalId: automation.ownerPrincipalId });
    if (actor.principalId !== automation.ownerPrincipalId) throw forbidden('Automation is outside the principal scope');
    requireScope(envelope, 'project', automation.projectId);
    requireScope(envelope, 'automation', automation.automationId);
    return automation;
  }

  async #templateScope(value: unknown, actor: PortableActorEnvelope, envelope: PortableCommandEnvelope): Promise<{ scope: PortableTemplateScope; profileId: string }> {
    const scope = recordInput(value);
    if (scope.kind === 'global') return { scope: { kind: 'global' }, profileId: this.#profileId };
    if (scope.kind === 'project') {
      const projectId = requiredString(scope.projectId, 'scope.projectId');
      const project = await this.#project(projectId, actor);
      requireScope(envelope, 'project', projectId);
      return { scope: { kind: 'project', projectId }, profileId: project.profileId };
    }
    throw invalid('scope.kind must be global or project');
  }

  async #project(projectId: string, actor: PortableActorEnvelope) {
    const project = await this.#products.getProject(projectId, actor);
    this.#assertProfile(project.profileId);
    return project;
  }

  async #session(sessionId: string, actor: PortableActorEnvelope): Promise<PortableProjectSession> {
    const session = await this.#products.getSession(sessionId, actor);
    this.#assertProfile(session.profileId);
    return session;
  }

  #assertProfile(profileId: string): void {
    if (profileId !== this.#profileId) throw forbidden('Orchestration resource is outside the current Server profile');
  }

  async #drainPendingCommitsInternal(): Promise<OrchestrationStoreSnapshot> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = await this.#repository.load();
      if (snapshot.pendingCommits.length === 0) return snapshot;
      for (const pending of snapshot.pendingCommits) this.commitLog.commit(pending);
      const next = { ...snapshot, generation: snapshot.generation + 1, pendingCommits: [] };
      if (await this.#repository.compareAndSwap(snapshot.generation, next)) return next;
    }
    throw new OrchestrationDomainError('revision_conflict', 'Orchestration outbox changed concurrently; retry recovery');
  }
}

function mutation<T>(result: T, commits: AggregateCommitInput[]): Mutation<T> { return { result, commits }; }
function commit<T extends { revision: number; updatedAt: number }>(envelope: PortableCommandEnvelope, actor: PortableActorEnvelope, aggregateType: string, aggregateId: string, result: T): AggregateCommitInput[] {
  return [{ commitId: `orchestration:${envelope.commandId}`, aggregateType, aggregateId, aggregateRevision: result.revision, factType: envelope.useCaseId, principalId: actor.principalId, committedAt: result.updatedAt, payload: result }];
}

function createRevision<T extends { revision: number; updatedAt: number; history: PortableResourceRevision[] }>(value: T, actor: PortableActorEnvelope, action: string): T {
  const next = structuredClone(value);
  next.history = [{ revision: next.revision, action, actorId: actor.actorId, changedAt: next.updatedAt, state: revisionState(next) }];
  return next;
}

function revise<T extends { revision: number; updatedAt: number; history: PortableResourceRevision[] }>(current: T, actor: PortableActorEnvelope, action: string, now: number, value: T, expectedRevision: number): T {
  requireRevision(current.revision, expectedRevision, 'Resource');
  const next = structuredClone({ ...value, revision: current.revision + 1, updatedAt: now, history: current.history }) as T;
  next.history = [...current.history, { revision: next.revision, action, actorId: actor.actorId, changedAt: now, state: revisionState(next) }];
  return next;
}

function revisionState(value: { history: PortableResourceRevision[] }): PortableJsonValue {
  const { history: _history, ...state } = value;
  return toPortableJson(state);
}

function updateOperation(run: PortableWorkflowRun, state: PortableWorkflowRun['operation']['state'], now: number, failure?: PortableWorkflowRun['operation']['failure']) {
  return { ...run.operation, state, revision: run.operation.revision + 1, updatedAt: now, ...(failure ? { failure } : { failure: undefined }) };
}

function attentionStop(code: NonNullable<PortableAutomation['stopFor']>, stageId?: string): PortableWorkflowStopReason {
  return { code, message: `Human attention is required for ${code}`, ...(stageId ? { stageId } : {}), recovery: 'human-resume' };
}

function automationActor(automation: PortableAutomation): PortableActorEnvelope {
  return createActor({ actorId: `automation:${automation.automationId}`, kind: 'automation', principalId: automation.ownerPrincipalId, authenticated: true, capabilities: automation.delegatedCapabilities });
}

function nextScheduledTime(scheduledFor: number, everyMs: number, now: number): number {
  let next = scheduledFor + everyMs;
  while (next <= now) next += everyMs;
  return next;
}

function parsePlanSteps(value: unknown, current: PortablePlanStep[] = []): PortablePlanStep[] {
  if (!Array.isArray(value) || value.length === 0) throw invalid('steps must contain at least one Plan step');
  const seen = new Set<string>();
  return value.map((item) => {
    const record = recordInput(item);
    const stepId = requiredString(record.stepId, 'stepId');
    if (seen.has(stepId)) throw invalid(`Duplicate Plan step: ${stepId}`);
    seen.add(stepId);
    const existing = current.find((step) => step.stepId === stepId);
    return { stepId, title: requiredString(record.title, 'step title'), status: existing?.status ?? 'pending', attempt: existing?.attempt ?? 1, ...(existing?.failure ? { failure: existing.failure } : {}), ...(existing?.completedAt ? { completedAt: existing.completedAt } : {}) };
  });
}

function parseWorkflowStages(value: unknown): PortableWorkflowDefinition['stages'] {
  if (!Array.isArray(value) || value.length === 0) throw invalid('stages must contain at least one Workflow stage');
  const seen = new Set<string>();
  return value.map((item) => {
    const record = recordInput(item);
    const stageId = requiredString(record.stageId, 'stageId');
    if (seen.has(stageId)) throw invalid(`Duplicate Workflow stage: ${stageId}`);
    seen.add(stageId);
    const stopFor = parseAttention(record.stopFor);
    return { stageId, title: requiredString(record.title, 'stage title'), operationKind: requiredString(record.operationKind ?? 'workflow', 'operationKind'), ...(record.input === undefined ? {} : { input: toPortableJson(record.input) }), ...(stopFor ? { stopFor } : {}) };
  });
}

function parseTemplateBody(value: unknown): PortableTemplateBody {
  const record = recordInput(value);
  if ('unavailableAgentPreset' in record) throw invalid('unavailableAgentPreset is read-only');
  const body: PortableTemplateBody = {};
  if (record.title !== undefined) body.title = requiredString(record.title, 'body.title');
  if (record.prompt !== undefined) body.prompt = requiredString(record.prompt, 'body.prompt');
  if (record.command !== undefined) body.command = requiredString(record.command, 'body.command');
  if (record.overrides !== undefined) body.overrides = recordInput(record.overrides) as Record<string, PortableJsonValue>;
  if (record.agentPreset !== undefined) {
    try { body.agentPreset = parseAgentPresetSelection(record.agentPreset); }
    catch (error) { throw invalid(error instanceof Error ? error.message : 'Invalid Agent preset'); }
  }
  if (Object.keys(body).length === 0) throw invalid('Template body cannot be empty');
  return body;
}

function assertTemplatePresetAvailable(template: PortableTemplate): void {
  if (template.body.unavailableAgentPreset) throw invalidState('Legacy Agent preset is unavailable; explicitly select an installed Plugin Agent before applying this Template');
}

function parseTemplateKind(value: unknown): PortableTemplate['kind'] {
  if (!['session', 'prompt', 'command', 'agent-preset-reference'].includes(String(value))) throw invalid('Template kind is invalid');
  return value as PortableTemplate['kind'];
}
function parseTodoState(value: unknown): PortableTodo['state'] { if (!['pending', 'completed', 'cancelled'].includes(String(value))) throw invalid('Todo state is invalid'); return value as PortableTodo['state']; }
function parseActiveState(value: unknown): 'active' | 'archived' { if (!['active', 'archived'].includes(String(value))) throw invalid('state is invalid'); return value as 'active' | 'archived'; }
function parseSchedule(value: unknown): PortableAutomation['schedule'] { const record = recordInput(value); if (record.kind !== 'interval') throw invalid('Only interval schedules are supported'); const everyMs = requiredTimestamp(record.everyMs, 'schedule.everyMs'); if (everyMs < 1_000) throw invalid('schedule.everyMs must be at least 1000'); return { kind: 'interval', everyMs }; }
function parseCapabilities(value: unknown): string[] { if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) throw invalid('delegatedCapabilities must be strings'); return [...new Set(value.map((item) => String(item).trim()))].sort(); }
function parseAttention(value: unknown): PortableAutomation['stopFor'] | undefined { if (value === undefined || value === null || value === '') return undefined; if (!['approval', 'credential', 'trust', 'irreversible-confirmation'].includes(String(value))) throw invalid('stopFor is invalid'); return value as PortableAutomation['stopFor']; }

function requireOwned<T extends { ownerPrincipalId: string }>(items: T[], key: keyof T, id: string, actor: PortableActorEnvelope, label: string): T {
  const item = items.find((candidate) => candidate[key] === id);
  if (!item) throw notFound(`${label} not found`);
  if (item.ownerPrincipalId !== actor.principalId) throw forbidden(`${label} is outside the principal scope`);
  return item;
}

function replaceById<T, K extends keyof T>(items: T[], next: T, key: K): void { const index = items.findIndex((item) => item[key] === next[key]); if (index === -1) items.push(next); else items[index] = next; }
function requireScope(envelope: PortableCommandEnvelope | PortableQueryEnvelope, type: string, id: string): void { if (!envelope.scopes.some((scope) => scope.type === type && scope.id === id)) throw invalid(`Missing ${type} scope`); }
function assertActor(envelope: PortableCommandEnvelope | PortableQueryEnvelope, actor: PortableActorEnvelope): void { if (envelope.actor.principalId !== actor.principalId) throw forbidden('Envelope actor does not match the authenticated actor'); const expected = actor.delegationChain.map((hop) => hop.actorId); if (stableJson(envelope.actor.delegationChain) !== stableJson(expected)) throw forbidden('Envelope delegation chain does not match the authenticated actor'); }
function requireHuman(actor: PortableActorEnvelope, action: string): void { if (!isAuthenticatedHuman(actor)) throw forbidden(`${action} requires an authenticated human`); }
function requireAutomation(actor: PortableActorEnvelope, source: OrchestrationAdapterSource): void { if (source !== 'automation' || actor.kind !== 'automation' || !actor.authenticated) throw forbidden('Scheduled Automation execution requires the authenticated Automation scheduler'); }
function recordInput(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('input must be an object'); return value as Record<string, unknown>; }
function requiredString(value: unknown, field: string): string { if (typeof value !== 'string' || !value.trim()) throw invalid(`${field} is required`); return value.trim(); }
function optionalString(value: unknown): string | undefined { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }
function requiredRevision(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 1) throw invalid('expectedRevision is required'); return Number(value); }
function optionalRevision(value: unknown): number | undefined { return value === undefined ? undefined : requiredRevision(value); }
function requiredTimestamp(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || Number(value) < 1) throw invalid(`${field} must be a positive integer`); return Number(value); }
function requireRevision(actual: number, expected: number, label: string): void { if (actual !== expected) throw new OrchestrationDomainError('revision_conflict', `Expected ${label} revision ${expected}, received ${actual}`, { safeContent: 'The current resource remains unchanged', recoveryActions: ['refresh', 'retry-with-current-revision'] }); }
function hashPayload(value: unknown): string { return createHash('sha256').update(stableJson(value)).digest('hex'); }
function stableAutomationRunId(commandId: string): string { return `automation-run_${createHash('sha256').update(commandId).digest('hex').slice(0, 24)}`; }
function stableOrchestrationSessionId(seed: string): string { return `session_${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`; }
function toPortableJson(value: unknown): PortableJsonValue { return JSON.parse(JSON.stringify(value)) as PortableJsonValue; }
function latest<T extends { updatedAt: number }>(items: T[]): T | undefined { return [...items].sort(byUpdatedAtDesc)[0]; }
function byUpdatedAtDesc(left: { updatedAt: number }, right: { updatedAt: number }) { return right.updatedAt - left.updatedAt; }
function byCreatedAt(left: { createdAt: number }, right: { createdAt: number }) { return left.createdAt - right.createdAt; }
function invalid(message: string): OrchestrationDomainError { return new OrchestrationDomainError('invalid_request', message, { safeContent: 'Persisted resources remain unchanged', recoveryActions: ['correct-input', 'retry'] }); }
function invalidState(message: string): OrchestrationDomainError { return new OrchestrationDomainError('invalid_state', message, { safeContent: 'Persisted resources remain unchanged', recoveryActions: ['refresh', 'choose-available-action'] }); }
function notFound(message: string): OrchestrationDomainError { return new OrchestrationDomainError('not_found', message, { safeContent: 'Other orchestration resources remain available', recoveryActions: ['refresh'] }); }
function forbidden(message: string): OrchestrationDomainError { return new OrchestrationDomainError('forbidden', message, { safeContent: 'No resource was changed', recoveryActions: ['use-authenticated-human-or-correct-scope'] }); }
