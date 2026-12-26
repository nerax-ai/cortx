import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorReference,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableProjectSession,
  type PortableQueryEnvelope,
  type PortableResourceReference,
} from '@cortx-ai/sdk/envelopes';
import type {
  PortableAutomation,
  PortableGoal,
  PortablePlan,
  PortablePlanStepState,
  PortableSessionOrchestrationContext,
  PortableTemplate,
  PortableTemplateBody,
  PortableTemplateKind,
  PortableTemplateList,
  PortableTemplateScope,
  PortableTodo,
  PortableWorkflowDefinition,
  PortableWorkflowRun,
  PortableWorkflowStageDefinition,
} from '@cortx-ai/sdk/orchestration';
import type { PortableTransport } from '../transport/index.js';
import { immutable } from '../shared/immutable.js';
import { stableJson } from '../shared/stable-json.js';
import { ClientCommandReceipts } from '../profile/runtime.js';
import { newerRevision, reconcileResources } from '../shared/reconcile-resources.js';

export type OrchestrationControllerPhase = 'idle' | 'loading' | 'ready' | 'failed' | 'closed';
export interface OrchestrationControllerSnapshot {
  revision: number;
  phase: OrchestrationControllerPhase;
  error: PortableErrorEnvelope | null;
  sessionContext: PortableSessionOrchestrationContext | null;
  templates: readonly (PortableTemplate & { inheritance: 'global' | 'project' })[];
  workflows: readonly PortableWorkflowDefinition[];
  automations: readonly PortableAutomation[];
}
export interface OrchestrationControllerOptions {
  transport: PortableTransport;
  actor: PortableActorReference;
  runtimeIncarnation: string;
  createCommandId?: () => string;
  createQueryId?: () => string;
}

interface SessionScope { projectId: string; sessionId: string }
interface ProjectScope { projectId: string }
interface RevisionInput { expectedRevision: number }
type ProjectCollection = 'templates' | 'workflows' | 'automations';

export class OrchestrationControllerError extends Error {
  readonly error: PortableErrorEnvelope;
  readonly code: string;
  readonly retryable: boolean;
  constructor(error: PortableErrorEnvelope) { super(error.message); this.name = 'OrchestrationControllerError'; this.error = immutable(error); this.code = error.code; this.retryable = error.retryable; }
}

export class OrchestrationController {
  readonly #transport: PortableTransport;
  readonly #actor: PortableActorReference;
  readonly #runtimeIncarnation: string;
  readonly #commands: ClientCommandReceipts;
  readonly #createQueryId: () => string;
  readonly #listeners = new Set<() => void>();
  #snapshot: OrchestrationControllerSnapshot;
  #closed = false;
  #sessionKey: string | undefined;
  #sessionGeneration = 0;
  #contextRequest = 0;
  #projectId: string | null | undefined;
  #projectGeneration = 0;
  readonly #listRequests = { templates: 0, workflows: 0, automations: 0 };

  constructor(options: OrchestrationControllerOptions) {
    this.#transport = options.transport;
    this.#actor = immutable(options.actor);
    this.#runtimeIncarnation = required(options.runtimeIncarnation, 'runtimeIncarnation');
    this.#commands = new ClientCommandReceipts(options.createCommandId);
    this.#createQueryId = options.createQueryId ?? (() => crypto.randomUUID());
    this.#snapshot = snapshot({ revision: 0, phase: 'idle', error: null, sessionContext: null, templates: [], workflows: [], automations: [] });
  }

  readonly subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  readonly getSnapshot = () => this.#snapshot;

  async loadSessionContext(input: SessionScope) {
    this.#assertOpen();
    this.#selectProject(input.projectId);
    const key = sessionKey(input);
    if (key !== this.#sessionKey) {
      this.#sessionKey = key;
      this.#sessionGeneration++;
      this.#patch({ sessionContext: null, error: null });
    }
    const generation = this.#sessionGeneration;
    const request = ++this.#contextRequest;
    const baseline = this.#snapshot.sessionContext;
    const current = () => generation === this.#sessionGeneration && request === this.#contextRequest && !this.#closed;
    return this.#run(async () => {
      const sessionContext = await this.#query<PortableSessionOrchestrationContext>('uc.orchestration.session-context', sessionScopes(input), { sessionId: input.sessionId });
      if (current()) this.#patch({ sessionContext: reconcileContext(sessionContext, this.#snapshot.sessionContext, baseline) });
      return immutable(sessionContext);
    }, current);
  }

  async listTemplates(input: { projectId?: string; query?: string } = {}) {
    const current = this.#listFence('templates', input.projectId);
    const baseline = this.#snapshot.templates;
    return this.#run(async () => {
      const result = await this.#query<PortableTemplateList>('uc.template.list', input.projectId ? [resource('project', input.projectId)] : [], compact({ projectId: input.projectId, query: input.query }));
      if (current()) this.#patch({ templates: reconcileResources(result.templates, this.#snapshot.templates, baseline, item => item.templateId, newerRevision) });
      return immutable(result);
    }, current);
  }

  async listWorkflows(input: { projectId?: string } = {}) {
    const current = this.#listFence('workflows', input.projectId);
    const baseline = this.#snapshot.workflows;
    return this.#run(async () => {
      const result = await this.#query<{ workflows: PortableWorkflowDefinition[] }>('uc.workflow.list', input.projectId ? [resource('project', input.projectId)] : [], compact({ projectId: input.projectId }));
      if (current()) this.#patch({ workflows: reconcileResources(result.workflows, this.#snapshot.workflows, baseline, item => item.workflowId, newerRevision) });
      return immutable(result.workflows);
    }, current);
  }

  async listAutomations(input: ProjectScope) {
    const current = this.#listFence('automations', input.projectId);
    const baseline = this.#snapshot.automations;
    return this.#run(async () => {
      const result = await this.#query<{ automations: PortableAutomation[] }>('uc.automation.list', [resource('project', input.projectId)], { projectId: input.projectId });
      if (current()) this.#patch({ automations: reconcileResources(result.automations, this.#snapshot.automations, baseline, item => item.automationId, newerRevision) });
      return immutable(result.automations);
    }, current);
  }

  putGoal(input: SessionScope & { goalId?: string; expectedRevision?: number; title: string; description?: string }) {
    return this.#sessionResourceCommand<PortableGoal>('uc.goal.put', input, compact({ sessionId: input.sessionId, goalId: input.goalId, expectedRevision: input.expectedRevision, title: input.title, description: input.description }), input.goalId ? revisionResource('goal', input.goalId, input.expectedRevision) : undefined, (goal) => this.#patchContext({ goal }));
  }
  completeGoal(input: SessionScope & { goalId: string } & RevisionInput) { return this.#goalCommand('uc.goal.complete', input); }
  clearGoal(input: SessionScope & { goalId: string } & RevisionInput) { return this.#goalCommand('uc.goal.clear', input); }

  putPlan(input: SessionScope & { planId?: string; expectedRevision?: number; goalId?: string; title: string; steps: Array<{ stepId: string; title: string }> }) {
    return this.#sessionResourceCommand<PortablePlan>('uc.plan.put', input, compact({ sessionId: input.sessionId, planId: input.planId, expectedRevision: input.expectedRevision, goalId: input.goalId, title: input.title, steps: input.steps }), input.planId ? revisionResource('plan', input.planId, input.expectedRevision) : undefined, (plan) => this.#patchContext({ plan }));
  }
  requestPlanRevision(input: SessionScope & { planId: string; expectedRevision: number; message: string }) { return this.#planCommand('uc.plan.review.request-revision', input, { message: input.message }); }
  approvePlan(input: SessionScope & { planId: string } & RevisionInput) { return this.#planCommand('uc.plan.review.approve', input); }
  updatePlanStep(input: SessionScope & { planId: string; stepId: string; expectedRevision: number; status: PortablePlanStepState; failure?: string }) { return this.#planCommand('uc.plan.step.update', input, compact({ stepId: input.stepId, status: input.status, failure: input.failure })); }
  retryPlanStep(input: SessionScope & { planId: string; stepId: string } & RevisionInput) { return this.#planCommand('uc.plan.step.retry', input, { stepId: input.stepId }); }
  completePlan(input: SessionScope & { planId: string } & RevisionInput) { return this.#planCommand('uc.plan.complete', input); }

  putTodo(input: SessionScope & { todoId?: string; expectedRevision?: number; turnId?: string; title: string; state?: PortableTodo['state'] }) {
    return this.#sessionResourceCommand<PortableTodo>('uc.todo.put', input, compact({ sessionId: input.sessionId, todoId: input.todoId, expectedRevision: input.expectedRevision, turnId: input.turnId, title: input.title, state: input.state }), input.todoId ? revisionResource('todo', input.todoId, input.expectedRevision) : undefined, (todo) => this.#patchContext({ todos: upsert(this.#snapshot.sessionContext?.todos ?? [], todo, 'todoId') }));
  }

  async createTemplate(input: { scope: PortableTemplateScope; kind: PortableTemplateKind; name: string; description?: string; body: PortableTemplateBody }) {
    const scopes = input.scope.kind === 'project' ? [resource('project', input.scope.projectId)] : [];
    return this.#projectCommand(() => this.#command<PortableTemplate>('uc.template.create', scopes, compact(input)), (template) => this.#patch({ templates: upsert(this.#snapshot.templates, { ...template, inheritance: template.scope.kind }, 'templateId') }), input.scope.kind === 'project' ? input.scope.projectId : undefined);
  }
  async updateTemplate(input: { templateId: string; expectedRevision: number; name?: string; description?: string; body?: PortableTemplateBody; state?: 'active' | 'archived' }) {
    const selected = this.#snapshot.templates.find(template => template.templateId === input.templateId);
    return this.#projectCommand(() => this.#command<PortableTemplate>('uc.template.update', [revisionResource('template', input.templateId, input.expectedRevision)], compact(input)), (template) => this.#patch({ templates: upsert(this.#snapshot.templates, { ...template, inheritance: template.scope.kind }, 'templateId') }), selected?.scope.kind === 'project' ? selected.scope.projectId : undefined, selected !== undefined);
  }
  applyTemplate(input: ProjectScope & { templateId: string; expectedRevision: number }) {
    if (this.#projectId === undefined) this.#selectProject(input.projectId);
    const generation = this.#projectGeneration;
    return this.#run(() => this.#command<{ template: PortableTemplate; session: PortableProjectSession; inheritance: 'global' | 'project' }>('uc.template.apply', [resource('project', input.projectId), revisionResource('template', input.templateId, input.expectedRevision)], compact(input)), () => !this.#closed && generation === this.#projectGeneration && input.projectId === this.#projectId);
  }

  async createWorkflow(input: { scope: PortableTemplateScope; name: string; description?: string; stages: PortableWorkflowStageDefinition[] }) {
    const scopes = input.scope.kind === 'project' ? [resource('project', input.scope.projectId)] : [];
    return this.#projectCommand(() => this.#command<PortableWorkflowDefinition>('uc.workflow.create', scopes, compact(input)), (workflow) => this.#patch({ workflows: upsert(this.#snapshot.workflows, workflow, 'workflowId') }), input.scope.kind === 'project' ? input.scope.projectId : undefined);
  }
  async updateWorkflow(input: { workflowId: string; expectedRevision: number; name?: string; description?: string; stages?: PortableWorkflowStageDefinition[]; state?: 'active' | 'archived' }) {
    const selected = this.#snapshot.workflows.find(workflow => workflow.workflowId === input.workflowId);
    return this.#projectCommand(() => this.#command<PortableWorkflowDefinition>('uc.workflow.update', [revisionResource('workflow', input.workflowId, input.expectedRevision)], compact(input)), (workflow) => this.#patch({ workflows: upsert(this.#snapshot.workflows, workflow, 'workflowId') }), selected?.scope.kind === 'project' ? selected.scope.projectId : undefined, selected !== undefined);
  }
  startWorkflow(input: SessionScope & { workflowId: string; expectedRevision: number; inputs?: PortableJsonValue }) { return this.#sessionResourceCommand<PortableWorkflowRun>('uc.workflow.run.start', input, compact({ sessionId: input.sessionId, workflowId: input.workflowId, expectedRevision: input.expectedRevision, inputs: input.inputs }), revisionResource('workflow', input.workflowId, input.expectedRevision), (run) => this.#patchContext({ workflowRuns: upsert(this.#snapshot.sessionContext?.workflowRuns ?? [], run, 'workflowRunId') })); }
  advanceWorkflow(input: SessionScope & { workflowRunId: string; expectedRevision: number; output?: PortableJsonValue; failure?: string; confirmed?: boolean }) { return this.#workflowRunCommand('uc.workflow.run.advance', input, compact({ output: input.output, failure: input.failure, confirmed: input.confirmed })); }
  controlWorkflow(input: SessionScope & { workflowRunId: string; expectedRevision: number; action: 'pause' | 'resume' | 'retry' | 'cancel' }) { return this.#workflowRunCommand('uc.workflow.run.control', input, { action: input.action }); }

  async createAutomation(input: ProjectScope & { name: string; templateId: string; workflowId?: string; schedule: PortableAutomation['schedule']; delegatedCapabilities: string[]; stopFor?: PortableAutomation['stopFor'] }) { return this.#automationCommand('uc.automation.create', input, compact(input)); }
  async updateAutomation(input: ProjectScope & { automationId: string; expectedRevision: number; name?: string; schedule?: PortableAutomation['schedule']; delegatedCapabilities?: string[]; stopFor?: PortableAutomation['stopFor'] }) { return this.#automationCommand('uc.automation.update', input, compact(input), true); }
  activateAutomation(input: ProjectScope & { automationId: string } & RevisionInput) { return this.#automationCommand('uc.automation.activate', input, compact(input), true); }
  pauseAutomation(input: ProjectScope & { automationId: string } & RevisionInput) { return this.#automationCommand('uc.automation.pause', input, compact(input), true); }
  runAutomationNow(input: ProjectScope & { automationId: string } & RevisionInput) { return this.#automationCommand('uc.automation.run-now', input, compact(input), true); }
  resumeAutomation(input: ProjectScope & { automationId: string } & RevisionInput) { return this.#automationCommand('uc.automation.resume', input, compact(input), true); }

  clearError() { this.#patch({ phase: 'ready', error: null }); }
  close() { if (this.#closed) return; this.#closed = true; this.#commands.clear(); this.#patch({ phase: 'closed' }); this.#listeners.clear(); }

  #goalCommand(useCaseId: string, input: SessionScope & { goalId: string } & RevisionInput) { return this.#sessionResourceCommand<PortableGoal>(useCaseId, input, { sessionId: input.sessionId, goalId: input.goalId, expectedRevision: input.expectedRevision }, revisionResource('goal', input.goalId, input.expectedRevision), (goal) => this.#patchContext({ goal })); }
  #planCommand(useCaseId: string, input: SessionScope & { planId: string; expectedRevision: number }, extra: Record<string, PortableJsonValue> = {}) { return this.#sessionResourceCommand<PortablePlan>(useCaseId, input, { sessionId: input.sessionId, planId: input.planId, expectedRevision: input.expectedRevision, ...extra }, revisionResource('plan', input.planId, input.expectedRevision), (plan) => this.#patchContext({ plan })); }
  #workflowRunCommand(useCaseId: string, input: SessionScope & { workflowRunId: string; expectedRevision: number }, extra: Record<string, PortableJsonValue>) { return this.#sessionResourceCommand<PortableWorkflowRun>(useCaseId, input, { sessionId: input.sessionId, workflowRunId: input.workflowRunId, expectedRevision: input.expectedRevision, ...extra }, revisionResource('workflow-run', input.workflowRunId, input.expectedRevision), (run) => this.#patchContext({ workflowRuns: upsert(this.#snapshot.sessionContext?.workflowRuns ?? [], run, 'workflowRunId') })); }
  #sessionResourceCommand<T>(useCaseId: string, scope: SessionScope, input: Record<string, PortableJsonValue>, resourceScope: PortableResourceReference | undefined, after: (result: T) => void) {
    const generation = this.#sessionGeneration;
    const current = () => !this.#closed && generation === this.#sessionGeneration && sessionKey(scope) === this.#sessionKey;
    return this.#run(async () => {
      const result = await this.#command<T>(useCaseId, [...sessionScopes(scope), ...(resourceScope ? [resourceScope] : [])], input);
      if (current()) {
        if (!this.#snapshot.sessionContext) this.#patch({ sessionContext: { schemaVersion: 1, ...scope, todos: [], workflowRuns: [], progress: { total: 0, completed: 0, failed: 0 } } });
        after(result);
      }
      return immutable(result);
    }, current);
  }
  #automationCommand(useCaseId: string, input: ProjectScope & { automationId?: string; expectedRevision?: number }, payload: Record<string, PortableJsonValue>, revisioned = false) {
    const scopes = [resource('project', input.projectId), ...(revisioned && input.automationId ? [revisionResource('automation', input.automationId, input.expectedRevision)] : [])];
    return this.#projectCommand(() => this.#command<PortableAutomation>(useCaseId, scopes, payload), (automation) => this.#patch({ automations: upsert(this.#snapshot.automations, automation, 'automationId') }), input.projectId);
  }

  #selectProject(projectId: string | undefined) {
    this.#assertOpen();
    const next = projectId ?? null;
    if (next === this.#projectId) return;
    this.#projectId = next;
    this.#projectGeneration++;
    this.#sessionKey = undefined;
    this.#sessionGeneration++;
    this.#patch({ sessionContext: null, templates: [], workflows: [], automations: [], error: null });
  }

  #listFence(kind: ProjectCollection, projectId: string | undefined) {
    this.#selectProject(projectId);
    const generation = this.#projectGeneration;
    const request = ++this.#listRequests[kind];
    return () => !this.#closed && generation === this.#projectGeneration && request === this.#listRequests[kind];
  }

  #projectCommand<T extends { scope?: PortableTemplateScope; projectId?: string }>(command: () => Promise<T>, publish: (result: T) => void, projectId?: string, selected = true) {
    if (selected && this.#projectId === undefined) this.#selectProject(projectId);
    const generation = this.#projectGeneration;
    const current = () => selected && !this.#closed && generation === this.#projectGeneration && (projectId === undefined || projectId === this.#projectId);
    return this.#run(async () => {
      const result = await command();
      const resultProject = result.scope?.kind === 'project' ? result.scope.projectId : result.projectId;
      if (current() && (resultProject === undefined || resultProject === this.#projectId)) {
        publish(result);
      }
      return immutable(result);
    }, current);
  }

  async #run<T>(operation: () => Promise<T>, current: () => boolean = () => !this.#closed): Promise<T> {
    this.#assertOpen();
    if (current()) this.#patch({ phase: 'loading', error: null });
    try { const value = await operation(); if (current()) this.#patch({ phase: 'ready', error: null }); return value; }
    catch (error) { const normalized = controllerError(error); if (current()) this.#patch({ phase: 'failed', error: normalized.error }); throw normalized; }
  }
  async #query<T>(useCaseId: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> { const envelope: PortableQueryEnvelope = { kind: 'query', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, queryId: this.#createQueryId(), useCaseId, actor: this.#actor, scopes, input }; const result = await this.#transport.query<T>(envelope); if (!result.ok) throw new OrchestrationControllerError(result.error); return immutable(result.value); }
  async #command<T>(useCaseId: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> {
    const revision = input.expectedRevision;
    const expected = typeof revision === 'number' ? { kind: 'resource-revision' as const, value: String(revision) } : { kind: 'runtime-incarnation' as const, value: this.#runtimeIncarnation };
    const key = stableJson({ useCaseId, scopes, expected, input });
    const commandId = this.#commands.commandId(key, stableJson(expected));
    const envelope: PortableCommandEnvelope = { kind: 'command', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, commandId, useCaseId, actor: this.#actor, scopes, expected, input };
    let result;
    try { result = await this.#transport.command<T>(envelope); }
    catch (error) { throw new OrchestrationControllerError({ kind: 'error', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: 'client_transport_error', message: error instanceof Error ? error.message : String(error), retryable: true }); }
    if (!result.ok) { if (!result.error.retryable) this.#commands.settle(key, commandId); throw new OrchestrationControllerError(result.error); }
    this.#commands.settle(key, commandId);
    return immutable(result.value);
  }
  #patchContext(patch: Partial<PortableSessionOrchestrationContext>) {
    const context = this.#snapshot.sessionContext;
    if (!context) return;
    if (patch.goal && context.goal?.goalId === patch.goal.goalId && context.goal.revision > patch.goal.revision) delete patch.goal;
    if (patch.plan && context.plan?.planId === patch.plan.planId && context.plan.revision > patch.plan.revision) delete patch.plan;
    this.#patch({ sessionContext: withProgress({ ...context, ...patch }) });
  }
  #patch(patch: Partial<OrchestrationControllerSnapshot>) { if (this.#closed && patch.phase !== 'closed') return; this.#snapshot = snapshot({ ...this.#snapshot, ...patch, revision: this.#snapshot.revision + 1 }); for (const listener of [...this.#listeners]) listener(); }
  #assertOpen() { if (this.#closed) throw new Error('OrchestrationController is closed'); }
}

function snapshot(value: OrchestrationControllerSnapshot) { return immutable(value); }
function resource(type: string, id: string): PortableResourceReference { return { type, id }; }
function revisionResource(type: string, id: string, revision: number | undefined): PortableResourceReference { if (!Number.isSafeInteger(revision) || Number(revision) < 1) throw new Error('expectedRevision is required'); return { type, id, revision: String(revision) }; }
function sessionScopes(input: SessionScope) { return [resource('project', input.projectId), resource('session', input.sessionId)]; }
function sessionKey(input: SessionScope) { return JSON.stringify([input.projectId, input.sessionId]); }
function reconcileContext(incoming: PortableSessionOrchestrationContext, current: PortableSessionOrchestrationContext | null, baseline: PortableSessionOrchestrationContext | null): PortableSessionOrchestrationContext {
  if (!current) return incoming;
  return withProgress({
    ...incoming,
    goal: reconcileSingleton(incoming.goal, current.goal, baseline?.goal, item => item.goalId),
    plan: reconcileSingleton(incoming.plan, current.plan, baseline?.plan, item => item.planId),
    todos: reconcileResources(incoming.todos, current.todos, baseline?.todos ?? [], item => item.todoId, newerRevision),
    workflowRuns: reconcileResources(incoming.workflowRuns, current.workflowRuns, baseline?.workflowRuns ?? [], item => item.workflowRunId, newerRevision),
  });
}
function reconcileSingleton<T extends { revision: number; updatedAt: number }>(incoming: T | undefined, current: T | undefined, baseline: T | undefined, key: (item: T) => string): T | undefined {
  if (!current) return incoming;
  if (incoming && key(current) === key(incoming)) return newerRevision(current, incoming) ? current : incoming;
  const changed = !baseline || key(current) !== key(baseline) || newerRevision(current, baseline);
  return changed && (!incoming || current.updatedAt >= incoming.updatedAt) ? current : incoming;
}
function withProgress(context: PortableSessionOrchestrationContext): PortableSessionOrchestrationContext {
  const steps = context.plan?.steps ?? [];
  const todos = context.todos.filter(todo => todo.state !== 'cancelled');
  return { ...context, progress: {
    total: steps.length + todos.length,
    completed: steps.filter(step => step.status === 'completed').length + todos.filter(todo => todo.state === 'completed').length,
    failed: steps.filter(step => step.status === 'failed').length,
  } };
}
function upsert<T extends { revision: number }, K extends keyof T>(items: readonly T[], value: T, key: K): T[] {
  const existing = items.find((item) => item[key] === value[key]);
  return existing && existing.revision > value.revision ? [...items] : [...items.filter((item) => item[key] !== value[key]), value];
}
function compact(value: object) { return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined)) as Record<string, PortableJsonValue>; }
function controllerError(error: unknown) { if (error instanceof OrchestrationControllerError) return error; return new OrchestrationControllerError({ kind: 'error', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: 'client_error', message: error instanceof Error ? error.message : String(error), retryable: false }); }
function required(value: string, field: string) { if (!value.trim()) throw new Error(`${field} is required`); return value.trim(); }
