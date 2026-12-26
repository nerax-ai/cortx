import { describe, expect, test } from 'bun:test';
import { AgentsController, OperationsController, OrchestrationController, type PortableTransport, type PortableTransportResult } from '../src';
import type { PortableCommandEnvelope, PortableProcessOperation, PortableQueryEnvelope } from '@cortx-ai/sdk';

const actor = { principalId: 'owner', delegationChain: [] };
const scope = (sessionId: string) => ({ projectId: 'project', sessionId });
const context = (sessionId: string, title = sessionId) => ({ schemaVersion: 1, ...scope(sessionId), goal: { title, goalId: `goal-${title}`, revision: 1 }, plan: null, todos: [], workflowRuns: [], progress: { total: 0, completed: 0, failed: 0 } });
const operation = (sessionId: string): PortableProcessOperation => ({
  schemaVersion: 1, ...scope(sessionId),
  operation: { schemaVersion: 1, operationId: `op-${sessionId}`, kind: 'process', state: 'running', revision: 1, owner: { type: 'session', id: sessionId }, createdAt: 1, updatedAt: 1, resultArtifacts: [] },
  command: { text: 'read', trust: 'untrusted' }, mode: 'foreground', attempt: 1, target: { kind: 'terminal', label: 'read' },
  workspace: { effectiveWorkspace: '/workspace', deniedPaths: [], permissionBoundary: 'workspace-only', isolation: 'test' },
  output: { generation: 1, earliestSequence: 1, nextSequence: 1, chunks: [], trust: 'untrusted' },
  audit: { commandId: 'command', actorId: 'owner', principalId: 'owner', source: 'web', effects: ['process.spawn'], startedAt: 1 },
  controls: { input: true, background: true, cancel: true, retry: false }, notifications: [],
});
const child = (parentSessionId: string) => ({ sessionId: `child-${parentSessionId}`, projectId: 'project', parentSessionId, childWork: { parentSessionId } });

class DeferredTransport implements PortableTransport {
  readonly pending: Array<{ envelope: PortableCommandEnvelope | PortableQueryEnvelope; resolve(value: unknown): void; reject(error: Error): void }> = [];
  command<T>(envelope: PortableCommandEnvelope) { return this.enqueue<T>(envelope); }
  query<T>(envelope: PortableQueryEnvelope) { return this.enqueue<T>(envelope); }
  subscribe() { return { close() {}, done: Promise.resolve() }; }
  private enqueue<T>(envelope: PortableCommandEnvelope | PortableQueryEnvelope): Promise<PortableTransportResult<T>> {
    return new Promise((resolve, reject) => this.pending.push({ envelope, resolve: value => resolve({ ok: true, value: value as T }), reject }));
  }
  deliver(index: number, value: unknown) { this.pending[index]!.resolve(value); }
}

describe('controller selection lifetime', () => {
  for (const kind of ['template', 'workflow'] as const) for (const global of [false, true]) test(`selected ${global ? 'global' : 'project'} ${kind} updates still publish`, async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const value = { [`${kind}Id`]: 'selected', scope: global ? { kind: 'global' } : { kind: 'project', projectId: 'A' }, revision: 1, name: 'before' };
    const selected = kind === 'template' ? controller.listTemplates({ projectId: 'A' }) : controller.listWorkflows({ projectId: 'A' });
    transport.deliver(0, { [`${kind}s`]: [value] }); await selected;
    const command = kind === 'template' ? controller.updateTemplate({ templateId: 'selected', expectedRevision: 1, name: 'after' }) : controller.updateWorkflow({ workflowId: 'selected', expectedRevision: 1, name: 'after' });
    transport.deliver(1, { ...value, revision: 2, name: 'after' }); await command;
    expect(controller.getSnapshot()[kind === 'template' ? 'templates' : 'workflows'][0]?.name).toBe('after');
  });
  for (const kind of ['template', 'workflow'] as const) test(`updating an unselected ${kind} cannot publish failure into the current project`, async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const selected = kind === 'template' ? controller.listTemplates({ projectId: 'A' }) : controller.listWorkflows({ projectId: 'A' });
    transport.deliver(0, { templates: [], workflows: [] }); await selected;
    const snapshot = controller.getSnapshot();
    const command = (kind === 'template' ? controller.updateTemplate({ templateId: 'B', expectedRevision: 1, name: 'B' }) : controller.updateWorkflow({ workflowId: 'B', expectedRevision: 1, name: 'B' })).catch(error => error);
    expect(controller.getSnapshot()).toEqual(snapshot);
    transport.pending[1]!.reject(new Error('B denied')); await command;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  test('a later authoritative list still removes unchanged missing resources', async () => {
    const transport = new DeferredTransport();
    const controller = new OperationsController({ transport, actor, runtimeIncarnation: 'runtime' });
    const first = controller.listOperations(scope('A'));
    transport.deliver(0, { operations: [operation('A')], generation: 1 }); await first;
    const removed = controller.listOperations(scope('A'));
    transport.deliver(1, { operations: [], generation: 2 }); await removed;
    expect(controller.getSnapshot().operations).toEqual([]);
  });
  test('context refresh retains another resource update while preserving a concurrent Goal command', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const initial = controller.loadSessionContext(scope('A')); transport.deliver(0, context('A')); await initial;
    const refresh = controller.loadSessionContext(scope('A'));
    const command = controller.putGoal({ ...scope('A'), title: 'new goal' });
    transport.deliver(2, { ...context('A').goal, title: 'new goal', revision: 2 }); await command;
    transport.deliver(1, { ...context('A'), plan: { planId: 'plan', revision: 2, steps: [] } }); await refresh;
    expect(controller.getSnapshot().sessionContext?.goal?.revision).toBe(2);
    expect(controller.getSnapshot().sessionContext?.plan?.revision).toBe(2);
  });
  test('a command completed during the initial context query remains visible', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const initial = controller.loadSessionContext(scope('A'));
    const command = controller.putGoal({ ...scope('A'), title: 'new goal' });
    transport.deliver(1, { ...context('A').goal, title: 'new goal', revision: 2 }); await command;
    transport.deliver(0, { ...context('A'), goal: undefined }); await initial;
    expect(controller.getSnapshot().sessionContext?.goal?.revision).toBe(2);
  });
  test('operations accept unrelated list updates alongside a concurrent start', async () => {
    const transport = new DeferredTransport();
    const controller = new OperationsController({ transport, actor, runtimeIncarnation: 'runtime' });
    const list = controller.listOperations(scope('A'));
    const start = controller.startProcess({ ...scope('A'), command: 'read' });
    transport.deliver(1, operation('new')); await start;
    transport.deliver(0, { operations: [operation('other')], generation: 1 }); await list;
    expect(controller.getSnapshot().operations.map(item => item.operation.operationId).sort()).toEqual(['op-new', 'op-other']);
  });
  test('children accept unrelated list updates alongside a concurrent creation', async () => {
    const transport = new DeferredTransport();
    const controller = new AgentsController({ transport, actor });
    const list = controller.loadChildren({ projectId: 'project', parentSessionId: 'A' });
    const created = controller.createChildSession({ projectId: 'project', parentSessionId: 'A', expectedParentRevision: 1, title: 'child', prompt: 'read', delegation: { capabilities: [], models: [], tools: [], skills: [], egressDestinations: [], permissionProfile: 'standard' } });
    transport.deliver(1, { productSession: child('new'), context: { productSession: child('new') } }); await created;
    transport.deliver(0, [child('other')]); await list;
    expect(controller.getSnapshot().children.map(item => item.sessionId).sort()).toEqual(['child-new', 'child-other']);
  });
  test('project commands do not mix projects before any list has loaded', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const create = (projectId: string) => controller.createAutomation({ projectId, name: projectId, templateId: 't', schedule: { kind: 'interval', everyMs: 1000 }, delegatedCapabilities: [] });
    const a = create('A'); const b = create('B');
    transport.deliver(0, { projectId: 'A', automationId: 'A' }); await a;
    const snapshot = controller.getSnapshot();
    transport.deliver(1, { projectId: 'B', automationId: 'B' }); await b;
    expect(controller.getSnapshot()).toEqual(snapshot);
    expect(controller.getSnapshot().automations.map(item => item.projectId)).toEqual(['A']);
  });
  test('an explicitly off-project command failure does not alter the selected project', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const selected = controller.listAutomations({ projectId: 'A' }); transport.deliver(0, { automations: [] }); await selected;
    const snapshot = controller.getSnapshot();
    const command = controller.activateAutomation({ projectId: 'B', automationId: 'B', expectedRevision: 1 }).catch(error => error);
    expect(controller.getSnapshot()).toEqual(snapshot);
    transport.pending[1]!.reject(new Error('B denied')); await command;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  test('an old context refresh cannot undo a completed Goal command', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const initial = controller.loadSessionContext(scope('A')); transport.deliver(0, context('A')); await initial;
    const refresh = controller.loadSessionContext(scope('A'));
    const command = controller.putGoal({ ...scope('A'), title: 'new goal' });
    transport.deliver(2, { ...context('A').goal, title: 'new goal', revision: 2 }); await command;
    const snapshot = controller.getSnapshot();
    transport.deliver(1, context('A')); await refresh;
    expect(controller.getSnapshot().sessionContext).toEqual(snapshot.sessionContext);
    expect(controller.getSnapshot()).toMatchObject({ phase: 'ready', error: null });
  });
  test('a late Goal command cannot downgrade a newer revision already read', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const initial = controller.loadSessionContext(scope('A')); transport.deliver(0, context('A')); await initial;
    const command = controller.putGoal({ ...scope('A'), title: 'revision 2' });
    const refresh = controller.loadSessionContext(scope('A'));
    transport.deliver(2, { ...context('A'), goal: { ...context('A').goal, title: 'revision 3', revision: 3 } }); await refresh;
    transport.deliver(1, { ...context('A').goal, title: 'revision 2', revision: 2 }); await command;
    expect(controller.getSnapshot().sessionContext?.goal?.revision).toBe(3);
  });
  test('an old operations list cannot erase a newly started process', async () => {
    const transport = new DeferredTransport();
    const controller = new OperationsController({ transport, actor, runtimeIncarnation: 'runtime' });
    const list = controller.listOperations(scope('A'));
    const start = controller.startProcess({ ...scope('A'), command: 'read' });
    transport.deliver(1, operation('A')); await start;
    transport.deliver(0, { operations: [], generation: 0 }); await list;
    expect(controller.getSnapshot().operations).toHaveLength(1);
  });
  test('operations use the latest list and retain a newer operation revision', async () => {
    const transport = new DeferredTransport();
    const controller = new OperationsController({ transport, actor, runtimeIncarnation: 'runtime' });
    const old = controller.listOperations(scope('A')); const latest = controller.listOperations(scope('A'));
    const running = { ...operation('A'), operation: { ...operation('A').operation, state: 'running', revision: 1 } };
    const cancelled = { ...running, operation: { ...running.operation, state: 'cancelled', revision: 2 } };
    transport.deliver(1, { operations: [running], generation: 2 }); await latest;
    transport.deliver(0, { operations: [], generation: 1 }); await old;
    expect(controller.getSnapshot().operations).toHaveLength(1);
    const read = controller.readOperation({ ...scope('A'), operationId: 'op-A' });
    const cancel = controller.cancel({ ...scope('A'), operationId: 'op-A', expectedRevision: 1 });
    transport.deliver(3, cancelled); await cancel;
    transport.deliver(2, running); await read;
    expect(controller.getSnapshot().operations[0]?.operation.state).toBe('cancelled');
  });
  test('clearing a preview invalidates its pending creation', async () => {
    const transport = new DeferredTransport();
    const controller = new OperationsController({ transport, actor, runtimeIncarnation: 'runtime' });
    const preview = controller.createBrowserPreview({ ...scope('A'), operationId: 'op-A', url: 'http://localhost:1/' });
    controller.clearBrowserPreview();
    transport.deliver(0, { previewId: 'late' }); await preview;
    expect(controller.getSnapshot().browserPreview).toBeNull();
    expect(controller.getSnapshot().phase).toBe('ready');
  });
  test('an old children list cannot erase a newly created child', async () => {
    const transport = new DeferredTransport();
    const controller = new AgentsController({ transport, actor });
    const list = controller.loadChildren({ projectId: 'project', parentSessionId: 'A' });
    const created = controller.createChildSession({ projectId: 'project', parentSessionId: 'A', expectedParentRevision: 1, title: 'child', prompt: 'read', delegation: { capabilities: [], models: [], tools: [], skills: [], egressDestinations: [], permissionProfile: 'standard' } });
    transport.deliver(1, { productSession: child('A'), context: { productSession: child('A') } }); await created;
    transport.deliver(0, []); await list;
    expect(controller.getSnapshot().children).toHaveLength(1);
  });
  for (const kind of ['templates', 'workflows', 'automations'] as const) test(`orchestration fences ${kind} across projects and same-project refreshes`, async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const list = (projectId: string) => kind === 'templates' ? controller.listTemplates({ projectId }) : kind === 'workflows' ? controller.listWorkflows({ projectId }) : controller.listAutomations({ projectId });
    const a = list('A'); const b1 = list('B'); const b2 = list('B');
    transport.deliver(2, { [kind]: [{ name: 'current B' }] }); await b2;
    const snapshot = controller.getSnapshot();
    transport.deliver(1, { [kind]: [{ name: 'old B' }] }); await b1;
    transport.deliver(0, { [kind]: [{ name: 'old A' }] }); await a;
    expect(controller.getSnapshot()).toEqual(snapshot);
    const c = controller.loadSessionContext({ projectId: 'C', sessionId: 'C' });
    expect(controller.getSnapshot()[kind]).toEqual([]);
    transport.deliver(3, context('C')); await c;
  });
  for (const kind of ['templates', 'workflows', 'automations'] as const) test(`orchestration late ${kind} mutation cannot repopulate another project`, async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const list = (projectId: string) => kind === 'templates' ? controller.listTemplates({ projectId }) : kind === 'workflows' ? controller.listWorkflows({ projectId }) : controller.listAutomations({ projectId });
    const initial = list('A'); transport.deliver(0, { [kind]: [] }); await initial;
    const old = kind === 'templates' ? controller.createTemplate({ scope: { kind: 'project', projectId: 'A' }, kind: 'session', name: 'old A', body: { title: 'old A' } })
      : kind === 'workflows' ? controller.createWorkflow({ scope: { kind: 'project', projectId: 'A' }, name: 'old A', stages: [] })
      : controller.createAutomation({ projectId: 'A', name: 'old A', templateId: 't', schedule: { kind: 'interval', everyMs: 1000 }, delegatedCapabilities: [] });
    const current = list('B'); transport.deliver(2, { [kind]: [] }); await current;
    const snapshot = controller.getSnapshot();
    transport.deliver(1, { scope: { kind: 'project', projectId: 'A' }, projectId: 'A', name: 'old A' }); await old;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  test('orchestration discards a late A query after selecting B', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const old = controller.loadSessionContext(scope('A'));
    const current = controller.loadSessionContext(scope('B'));
    transport.deliver(1, context('B')); await current;
    const snapshot = controller.getSnapshot();
    transport.deliver(0, context('A')); await old;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  test('orchestration fences A→B→A and same-selection query order', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const a1 = controller.loadSessionContext(scope('A'));
    const b = controller.loadSessionContext(scope('B'));
    const a2 = controller.loadSessionContext(scope('A'));
    const a3 = controller.loadSessionContext(scope('A'));
    transport.deliver(3, context('A', 'new')); await a3;
    const snapshot = controller.getSnapshot();
    transport.deliver(2, context('A', 'stale-refresh')); await a2;
    transport.deliver(1, context('B')); await b;
    transport.deliver(0, context('A', 'old')); await a1;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  for (const rejects of [false, true]) test(`orchestration late command ${rejects ? 'failure' : 'success'} does not publish to B`, async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const initial = controller.loadSessionContext(scope('A'));
    transport.deliver(0, context('A')); await initial;
    const old = controller.putGoal({ ...scope('A'), title: 'old goal' }).catch(error => error);
    const next = controller.loadSessionContext(scope('B'));
    expect(controller.getSnapshot().sessionContext).toBeNull();
    transport.deliver(2, context('B')); await next;
    const snapshot = controller.getSnapshot();
    if (rejects) transport.pending[1]!.reject(new Error('old denied'));
    else transport.deliver(1, { title: 'old goal', goalId: 'old', revision: 2 });
    await old;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  test('orchestration does not publish after close', async () => {
    const transport = new DeferredTransport();
    const controller = new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' });
    const pending = controller.loadSessionContext(scope('A'));
    controller.close(); const closed = controller.getSnapshot();
    transport.deliver(0, context('A')); await pending;
    expect(controller.getSnapshot()).toEqual(closed);
  });

  for (const kind of ['list', 'read', 'start', 'preview', 'failure'] as const) test(`operations fences late ${kind} after A→B→A`, async () => {
    const transport = new DeferredTransport();
    const controller = new OperationsController({ transport, actor, runtimeIncarnation: 'runtime' });
    const old = (kind === 'list' || kind === 'failure' ? controller.listOperations(scope('A'))
      : kind === 'read' ? controller.readOperation({ ...scope('A'), operationId: 'old' })
      : kind === 'preview' ? controller.createBrowserPreview({ ...scope('A'), operationId: 'old', url: 'http://localhost:1/' })
      : controller.startProcess({ ...scope('A'), command: 'old' })).catch(error => error);
    const b = controller.listOperations(scope('B'));
    const current = controller.listOperations(scope('A'));
    transport.deliver(2, { operations: [operation('new-A')], generation: 1 }); await current;
    transport.deliver(1, { operations: [operation('B')], generation: 1 }); await b;
    const snapshot = controller.getSnapshot();
    expect(snapshot.operations[0]!.sessionId).toBe('new-A');
    if (kind === 'failure') transport.pending[0]!.reject(new Error('old failed'));
    else transport.deliver(0, kind === 'list' ? { operations: [operation('old-A')], generation: 0 } : kind === 'preview' ? { sessionId: 'A', previewId: 'old' } : operation('old-A'));
    await old;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  test('operations close fences a pending start without cancelling its real result', async () => {
    const transport = new DeferredTransport();
    const controller = new OperationsController({ transport, actor, runtimeIncarnation: 'runtime' });
    const pending = controller.startProcess({ ...scope('A'), command: 'read-only' });
    controller.close(); const closed = controller.getSnapshot();
    transport.deliver(0, operation('A'));
    expect(await pending).toEqual(operation('A'));
    expect(controller.getSnapshot()).toEqual(closed);
  });

  test('child creation cannot restore an old parent after a newer parent selection', async () => {
    const transport = new DeferredTransport();
    const controller = new AgentsController({ transport, actor });
    const initial = controller.loadChildren({ projectId: 'project', parentSessionId: 'A' });
    transport.deliver(0, []); await initial;
    const pending = controller.createChildSession({ projectId: 'project', parentSessionId: 'A', expectedParentRevision: 1, title: 'old child', prompt: 'read', delegation: { capabilities: [], models: [], tools: [], skills: [], egressDestinations: [], permissionProfile: 'standard' } });
    const selected = controller.loadChildren({ projectId: 'project', parentSessionId: 'B' });
    transport.deliver(2, [child('B')]); await selected;
    const snapshot = controller.getSnapshot();
    transport.deliver(1, { productSession: child('A'), context: { productSession: child('A') } });
    await pending;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  for (const kind of ['message', 'interrupt'] as const) test(`child ${kind} result cannot repopulate a different parent`, async () => {
    const transport = new DeferredTransport();
    const controller = new AgentsController({ transport, actor });
    const initial = controller.loadChildren({ projectId: 'project', parentSessionId: 'A' });
    transport.deliver(0, [child('A')]); await initial;
    const input = { projectId: 'project', parentSessionId: 'A', childSessionId: 'child-A', expectedRevision: 1 };
    const pending = kind === 'message' ? controller.messageChild({ ...input, message: 'old' }) : controller.interruptChild(input);
    const selected = controller.loadChildren({ projectId: 'project', parentSessionId: 'B' });
    transport.deliver(2, [child('B')]); await selected;
    const snapshot = controller.getSnapshot();
    transport.deliver(1, child('A')); await pending;
    expect(controller.getSnapshot()).toEqual(snapshot);
  });
  test('child context selection and close both fence pending responses', async () => {
    const transport = new DeferredTransport();
    const controller = new AgentsController({ transport, actor });
    const initial = controller.loadChildren({ projectId: 'project', parentSessionId: 'A' });
    transport.deliver(0, [child('A'), child('B')]); await initial;
    const first = controller.loadContext({ sessionId: 'child-A' });
    controller.selectChild('child-B');
    const selected = controller.getSnapshot();
    transport.deliver(1, { productSession: child('A') }); await first;
    expect(controller.getSnapshot()).toEqual(selected);
    const next = controller.loadContext({ sessionId: 'child-B' });
    controller.close(); const closed = controller.getSnapshot();
    transport.deliver(2, { productSession: child('B') }); await next;
    expect(controller.getSnapshot()).toEqual(closed);
  });
  for (const kind of ['operations', 'orchestration', 'agents'] as const) test(`${kind} late duplicate settlement preserves a newer pending command ID`, async () => {
    const transport = new DeferredTransport();
    const controller = kind === 'operations' ? new OperationsController({ transport, actor, runtimeIncarnation: 'runtime' })
      : kind === 'orchestration' ? new OrchestrationController({ transport, actor, runtimeIncarnation: 'runtime' })
      : new AgentsController({ transport, actor });
    const invoke = () => controller instanceof OperationsController ? controller.startProcess({ ...scope('A'), command: 'read' })
      : controller instanceof OrchestrationController ? controller.putGoal({ ...scope('A'), title: 'Goal' })
      : controller.messageChild({ projectId: 'project', parentSessionId: 'A', childSessionId: 'child-A', expectedRevision: 1, message: 'read' });
    const value = kind === 'operations' ? operation('A') : kind === 'orchestration' ? context('A').goal : child('A');
    const first = invoke(); const retry = invoke();
    const commandId = (index: number) => (transport.pending[index]!.envelope as PortableCommandEnvelope).commandId;
    expect(commandId(1)).toBe(commandId(0));
    transport.deliver(0, value); await first;
    const next = invoke();
    expect(commandId(2)).not.toBe(commandId(0));
    transport.deliver(1, value); await retry;
    const nextRetry = invoke();
    expect(commandId(3)).toBe(commandId(2));
    transport.deliver(2, value); transport.deliver(3, value);
    await Promise.all([next, nextRetry]);
  });
});
