import { describe, expect, test } from 'bun:test';
import type {
  PortableCommandEnvelope,
  PortableProject,
  PortableProjectSession,
  PortableQueryEnvelope,
} from '@cortx-ai/sdk';
import {
  ProductController,
  type PortableTransport,
  type PortableTransportResult,
  type SessionControllerSnapshot,
  type WebCreateSessionRequest,
  type WebRuntimeSessionInfo,
} from '@cortx-ai/client';
import {
  ProductWorkspaceController,
  type ProductSelection,
  type ProductSelectionLocation,
  type SessionDraftStore,
  type WorkspaceSessionController,
} from '../src/features/sessions/product-workspace-controller';

describe('ProductWorkspaceController Project → Session model', () => {
  test('selecting a registered Agent preserves its already active Runtime stream', async () => {
    const fixture = createFixture({ projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2)],
      location: { projectId: 'project-1', sessionId: 'session-1' } });
    await fixture.workspace.start();
    await fixture.runtime.activate('session-2');
    await fixture.workspace.registerRuntimeSession({ projectId: 'project-1', runtimeSession: runtimeSession('session-2', 2) });
    const activations = fixture.runtime.activated.length;
    await fixture.workspace.selectSession('session-2');
    expect(fixture.runtime.activated.length).toBe(activations);
    expect(fixture.workspace.getSnapshot().activeSessionId).toBe('session-2');
    expect(fixture.location.read().sessionId).toBe('session-2');
    const selected = fixture.workspace.productController.getSnapshot();
    await fixture.workspace.selectSession('session-2');
    expect(fixture.workspace.productController.getSnapshot()).toBe(selected);
    fixture.workspace.close();
  });
  for (const change of ['none', 'select', 'stop', 'close'] as const) test(`registering an Agent Session does not navigate after ${change}`, async () => {
    const fixture = createFixture({ projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2), runtimeSession('session-3', 3)],
      location: { projectId: 'project-1', sessionId: 'session-1' } });
    await fixture.workspace.start();
    const register = fixture.workspace.productController.registerSession.bind(fixture.workspace.productController);
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    fixture.workspace.productController.registerSession = async input => {
      const result = await register(input); arrived.resolve(); await release.promise; return result;
    };
    const pending = fixture.workspace.registerRuntimeSession({ projectId: 'project-1', runtimeSession: runtimeSession('session-3', 3) });
    await arrived.promise;
    if (change === 'select') await fixture.workspace.selectSession('session-2');
    else if (change !== 'none') fixture.workspace[change]();
    const selection = fixture.location.read(), active = fixture.runtime.activeSessionId;
    release.resolve();
    expect((await pending).sessionId).toBe('session-3');
    expect(fixture.location.read()).toEqual(selection);
    expect(fixture.runtime.activeSessionId).toBe(active);
    if (change !== 'close') fixture.workspace.close();
  });
  test('connection validation blocks startup and explicit recovery retries it first', async () => {
    let compatible = false, validations = 0, starts = 0;
    const fixture = createFixture({ validateConnection: async () => {
      validations++;
      if (!compatible) throw new Error('Server protocol is incompatible');
    } });
    const start = fixture.runtime.start.bind(fixture.runtime);
    fixture.runtime.start = async () => { starts++; await start(); };
    await expect(fixture.workspace.start()).rejects.toThrow('incompatible');
    expect(starts).toBe(0);
    expect(fixture.workspace.getSnapshot().phase).toBe('failed');
    let resumed = 0;
    const live = fixture.workspace.productController.setLiveUpdates.bind(fixture.workspace.productController);
    fixture.workspace.productController.setLiveUpdates = async enabled => { if (enabled) resumed++; return live(enabled); };
    await fixture.workspace.setLiveUpdates(false);
    await fixture.workspace.setLiveUpdates(true);
    expect(resumed).toBe(0);
    expect(fixture.workspace.getSnapshot().error).toContain('incompatible');
    compatible = true;
    await fixture.workspace.recoverLiveUpdates();
    expect(validations).toBe(2);
    expect(starts).toBe(1);
    expect(fixture.runtime.liveUpdates).toBe(true);
    expect(fixture.transport.subscriptions).toBeGreaterThan(0);
    expect(fixture.workspace.getSnapshot().phase).toBe('ready');
    fixture.workspace.close();
  });
  for (const online of [true, false]) test(`connection validation preserves desired live updates (online=${online})`, async () => {
    const gate = Promise.withResolvers<void>();
    const fixture = createFixture({ validateConnection: () => gate.promise });
    const pending = fixture.workspace.start();
    await fixture.workspace.setLiveUpdates(false);
    if (online) await fixture.workspace.setLiveUpdates(true);
    expect(fixture.transport.subscriptions).toBe(0);
    expect(fixture.runtime.liveUpdates).toBe(false);
    gate.resolve();
    await pending;
    expect(fixture.workspace.getSnapshot().phase).toBe('ready');
    expect(fixture.runtime.liveUpdates).toBe(online);
    expect(fixture.transport.subscriptions > 0).toBe(online);
    fixture.workspace.close();
  });
  test('late handshake after stop cannot start or reopen the workspace', async () => {
    const gate = Promise.withResolvers<void>();
    const fixture = createFixture({ validateConnection: () => gate.promise });
    let starts = 0;
    fixture.runtime.start = async () => { starts++; };
    const pending = fixture.workspace.start();
    fixture.workspace.stop();
    const stopped = fixture.workspace.getSnapshot();
    gate.resolve();
    await pending;
    expect(starts).toBe(0);
    expect(fixture.workspace.getSnapshot()).toBe(stopped);
    fixture.workspace.close();
  });
  for (const child of ['product', 'session'] as const) test(`Retry after a transient ${child} startup feed failure preserves the latest online intent`, async () => {
    const gate = Promise.withResolvers<void>();
    const fixture = createFixture({ validateConnection: () => gate.promise });
    const controller = child === 'product' ? fixture.workspace.productController : fixture.runtime;
    const live = controller.setLiveUpdates.bind(controller);
    let fail = true;
    controller.setLiveUpdates = async enabled => {
      if (enabled && fail) { fail = false; throw new Error('Temporary feed failure'); }
      await live(enabled);
    };
    const pending = fixture.workspace.start();
    await fixture.workspace.setLiveUpdates(false);
    await fixture.workspace.setLiveUpdates(true);
    gate.resolve();
    await expect(pending).rejects.toThrow('Temporary feed failure');
    expect(fixture.workspace.getSnapshot().phase).toBe('failed');
    expect(fixture.runtime.liveUpdates).toBe(false);
    const beforeRetry = fixture.transport.subscriptions;
    await fixture.workspace.recoverLiveUpdates();
    expect(fixture.workspace.getSnapshot().phase).toBe('ready');
    expect(fixture.runtime.liveUpdates).toBe(true);
    expect(fixture.transport.subscriptions).toBeGreaterThan(beforeRetry);
    fixture.workspace.close();
  });
  for (const change of ['none', 'select', 'same', 'stop', 'close'] as const) test(`late Project creation cannot replace selection after ${change}`, async () => {
    const fixture = createFixture({ projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2)],
      location: { projectId: 'project-1', sessionId: 'session-1' } });
    await fixture.workspace.start();
    const create = fixture.workspace.productController.createProject.bind(fixture.workspace.productController);
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    fixture.workspace.productController.createProject = async input => {
      const result = await create(input); arrived.resolve(); await release.promise; return result;
    };
    const pending = fixture.workspace.createProject({ title: 'Late project', workspacePath: '/late-workspace' });
    await arrived.promise;
    if (change === 'select') await fixture.workspace.selectSession('session-2');
    else if (change === 'same') await fixture.workspace.selectSession('session-1');
    else if (change !== 'none') fixture.workspace[change]();
    const selection = fixture.location.read(), snapshot = fixture.workspace.getSnapshot();
    release.resolve();
    const created = await pending;
    expect(created.title).toBe('Late project');
    expect(fixture.location.read()).toEqual(selection);
    expect(fixture.workspace.getSnapshot().activeSessionId).toBe(snapshot.activeSessionId);
    if (change === 'stop' || change === 'close') expect(fixture.workspace.getSnapshot()).toBe(snapshot);
    if (change !== 'close') fixture.workspace.close();
  });
  test('selecting a Session while its deletion is pending restores a valid fallback', async () => {
    const fixture = createFixture({ projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2)],
      location: { projectId: 'project-1', sessionId: 'session-1' } });
    await fixture.workspace.start();
    const deleting = fixture.runtime.deleteSession.bind(fixture.runtime);
    const gate = Promise.withResolvers<void>();
    fixture.runtime.deleteSession = async id => { await gate.promise; await deleting(id); };
    const pending = fixture.workspace.deleteSession('session-2');
    await fixture.workspace.selectSession('session-2');
    gate.resolve();
    await pending;
    expect(fixture.workspace.getSnapshot().activeSessionId).toBe('session-1');
    expect(fixture.location.read().sessionId).toBe('session-1');
    fixture.workspace.close();
  });
  for (const late of [false, true]) test(`deleting a ${late ? 'previously active' : 'different'} Session does not change the current selection`, async () => {
    const fixture = createFixture({ projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2), productSession('session-3', 'project-1', 3)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2), runtimeSession('session-3', 3)],
      location: { projectId: 'project-1', sessionId: late ? 'session-2' : 'session-1' } });
    await fixture.workspace.start();
    const deleting = fixture.runtime.deleteSession.bind(fixture.runtime);
    const gate = Promise.withResolvers<void>();
    fixture.runtime.deleteSession = async id => { if (late) await gate.promise; await deleting(id); };
    const pending = fixture.workspace.deleteSession('session-2');
    if (late) { await fixture.workspace.selectSession('session-1'); gate.resolve(); }
    fixture.workspace.setDraft('current draft');
    await pending;
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeSessionId: 'session-1', draft: 'current draft' });
    expect(fixture.location.read().sessionId).toBe('session-1');
    fixture.workspace.close();
  });
  test('an activation pending before suspension cannot restore a selection removed while hidden', async () => {
    const fixture = createFixture({ projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2)],
      location: { projectId: 'project-1', sessionId: 'session-1' } });
    await fixture.workspace.start();
    const activate = fixture.runtime.activate.bind(fixture.runtime);
    const gate = Promise.withResolvers<void>();
    fixture.runtime.activate = async id => { await activate(id); if (id === 'session-2') await gate.promise; };
    const pending = fixture.workspace.selectSession('session-2');
    await fixture.workspace.setLiveUpdates(false);
    fixture.transport.sessions = [];
    await fixture.workspace.setLiveUpdates(true);
    const location = fixture.location.read();
    gate.resolve(); await pending;
    expect(fixture.workspace.getSnapshot().activeSessionId).toBeNull();
    expect(fixture.location.read()).toEqual(location);
    expect(fixture.location.read().sessionId).toBeUndefined();
    fixture.workspace.close();
  });
  test('foreground restoration checks Product selection before resuming Runtime observation', async () => {
    const fixture = createFixture();
    await fixture.workspace.start();
    const project = await fixture.workspace.createProject({ title: 'Cortx', workspacePath: '/workspace' });
    await fixture.workspace.createSession({ projectId: project.projectId });
    fixture.workspace.setDraft('keep this draft');
    await fixture.workspace.setLiveUpdates(false);
    fixture.transport.sessions = [];
    await fixture.workspace.setLiveUpdates(true);
    expect(fixture.runtime.resumedSelections).toEqual([null]);
    expect(fixture.runtime.activeSessionId).toBeNull();
    fixture.workspace.close();
  });

  test('failed background refresh has an explicit recovery without replacing the ready workspace', async () => {
    const fixture = createFixture();
    await fixture.workspace.start();
    await fixture.workspace.setLiveUpdates(false);
    const query = fixture.transport.query.bind(fixture.transport);
    fixture.transport.query = async () => { throw new Error('offline'); };
    await expect(fixture.workspace.setLiveUpdates(true)).rejects.toThrow('offline');
    expect(fixture.workspace.getSnapshot()).toMatchObject({ phase: 'ready', error: 'offline' });
    fixture.transport.query = query;
    await fixture.workspace.recoverLiveUpdates();
    expect(fixture.workspace.getSnapshot()).toMatchObject({ phase: 'ready', error: null });
    fixture.workspace.close();
  });
  test('creates a Project without a third layer, then registers the Runtime Session under its real id', async () => {
    const fixture = createFixture();
    await fixture.workspace.start();

    const project = await fixture.workspace.createProject({ title: 'Cortx', workspacePath: '/workspace' });
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeProjectId: null, activeSessionId: null });
    await fixture.workspace.selectProject(project.projectId);
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeProjectId: project.projectId, activeSessionId: null });
    expect(fixture.workspace.getSnapshot().sessionsByProject[project.projectId] ?? []).toEqual([]);

    const session = await fixture.workspace.createSession({ projectId: project.projectId, title: 'Direct Session' });
    expect(session.sessionId).toBe('session-1');
    expect(session).not.toHaveProperty('taskId');
    expect(fixture.runtime.sessions.map((item) => item.id)).toEqual(['session-1']);
    expect(fixture.workspace.getSnapshot()).toMatchObject({
      activeProjectId: project.projectId,
      activeSessionId: 'session-1',
      sessionsByProject: { [project.projectId]: [{ sessionId: 'session-1', title: 'Direct Session' }] },
    });
    expect(fixture.location.read()).toEqual({ projectId: project.projectId, sessionId: 'session-1' });
  });

  test('isolates drafts by Session and restores history by selecting the same Runtime Session', async () => {
    const fixture = createFixture();
    await fixture.workspace.start();
    const project = await fixture.workspace.createProject({ title: 'Cortx', workspacePath: '/workspace' });
    const first = await fixture.workspace.createSession({ projectId: project.projectId, title: 'First' });
    fixture.workspace.setDraft('draft-one');
    const second = await fixture.workspace.createSession({ projectId: project.projectId, title: 'Second' });
    fixture.workspace.setDraft('draft-two');

    await fixture.workspace.selectSession(first.sessionId);
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeSessionId: first.sessionId, draft: 'draft-one' });
    expect(fixture.runtime.activated).toContain(first.sessionId);

    await fixture.workspace.selectSession(second.sessionId);
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeSessionId: second.sessionId, draft: 'draft-two' });
  });

  test('opens duplicated and forked Sessions directly without introducing another product layer', async () => {
    const fixture = createFixture();
    await fixture.workspace.start();
    const project = await fixture.workspace.createProject({ title: 'Cortx', workspacePath: '/workspace' });
    const source = await fixture.workspace.createSession({ projectId: project.projectId, title: 'Source' });

    const forked = await fixture.workspace.forkSession({
      sessionId: source.sessionId,
      expectedRevision: source.revision,
      title: 'Source fork',
    });
    const duplicated = await fixture.workspace.duplicateSession({
      sessionId: source.sessionId,
      expectedRevision: source.revision,
      title: 'Source copy',
    });

    expect(forked.lineage).toEqual({ forkedFromSessionId: source.sessionId });
    expect(duplicated.lineage).toEqual({ duplicatedFromSessionId: source.sessionId });
    expect(fixture.workspace.getSnapshot()).toMatchObject({
      activeProjectId: project.projectId,
      activeSessionId: duplicated.sessionId,
    });
    expect(fixture.location.read()).toEqual({ projectId: project.projectId, sessionId: duplicated.sessionId });
    expect(fixture.workspace.getSnapshot()).not.toHaveProperty('activeTaskId');
  });

  test('a late draft update stays bound to its originating Session', async () => {
    const fixture = createFixture();
    await fixture.workspace.start();
    const project = await fixture.workspace.createProject({ title: 'Cortx', workspacePath: '/workspace' });
    const first = await fixture.workspace.createSession({ projectId: project.projectId });
    fixture.workspace.setDraft('submitted A', first.sessionId);
    const second = await fixture.workspace.createSession({ projectId: project.projectId });
    fixture.workspace.setDraft('unsent B', second.sessionId);
    fixture.workspace.setDraft('', first.sessionId);
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeSessionId: second.sessionId, draft: 'unsent B' });
    await fixture.workspace.selectSession(first.sessionId);
    expect(fixture.workspace.getSnapshot().draft).toBe('');
    await fixture.workspace.selectSession(second.sessionId);
    expect(fixture.workspace.getSnapshot().draft).toBe('unsent B');
  });

  test('deletes Runtime history and Product metadata, then activates the newest remaining Session', async () => {
    const fixture = createFixture();
    await fixture.workspace.start();
    const project = await fixture.workspace.createProject({ title: 'Cortx', workspacePath: '/workspace' });
    const first = await fixture.workspace.createSession({ projectId: project.projectId, title: 'First' });
    const second = await fixture.workspace.createSession({ projectId: project.projectId, title: 'Second' });

    await fixture.workspace.deleteSession(second.sessionId);

    expect(fixture.runtime.deleted).toEqual([second.sessionId]);
    expect(fixture.runtime.sessions.map((session) => session.id)).toEqual([first.sessionId]);
    expect(fixture.transport.sessions.map((session) => session.sessionId)).toEqual([first.sessionId]);
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeSessionId: first.sessionId });
    expect(fixture.location.read()).toEqual({ projectId: project.projectId, sessionId: first.sessionId });
  });

  test('does not fabricate a replacement when persisted Product metadata points to a missing Runtime Session', async () => {
    const fixture = createFixture({
      projects: [project('project-1')],
      productSessions: [productSession('session-missing', 'project-1', 10)],
      location: { projectId: 'project-1', sessionId: 'session-missing' },
    });

    await expect(fixture.workspace.start()).rejects.toThrow('Runtime Session not found: session-missing');
    expect(fixture.runtime.created).toHaveLength(0);
    expect(fixture.transport.sessions.map((session) => session.sessionId)).toEqual(['session-missing']);
  });

  test('restart reuses existing Sessions and never creates duplicates', async () => {
    const fixture = createFixture();
    await fixture.workspace.start();
    const createdProject = await fixture.workspace.createProject({ title: 'Cortx', workspacePath: '/workspace' });
    const createdSession = await fixture.workspace.createSession({ projectId: createdProject.projectId });
    const creationCount = fixture.runtime.created.length;

    fixture.workspace.stop();
    await fixture.workspace.start();

    expect(fixture.runtime.created).toHaveLength(creationCount);
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeSessionId: createdSession.sessionId });
    expect(fixture.transport.sessions).toHaveLength(1);
  });

  test('selection is idempotent and a late activation cannot restore an older Session', async () => {
    const fixture = createFixture({
      projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2)],
      location: { projectId: 'project-1', sessionId: 'session-1' },
    });
    await fixture.workspace.start();
    const initial = fixture.runtime.activated.length;
    await fixture.workspace.selectSession('session-1');
    expect(fixture.runtime.activated).toHaveLength(initial);
    const activate = fixture.runtime.activate.bind(fixture.runtime);
    const gate = Promise.withResolvers<void>();
    fixture.runtime.activate = async (id) => { await activate(id); if (id === 'session-2') await gate.promise; };
    const older = fixture.workspace.selectSession('session-2');
    await fixture.workspace.selectSession('session-1');
    gate.resolve();
    await older;
    expect(fixture.workspace.getSnapshot().activeSessionId).toBe('session-1');
    expect(fixture.location.read().sessionId).toBe('session-1');
  });

  test('a late activation failure does not replace the selected Session error', async () => {
    const fixture = createFixture({
      projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2)],
      location: { projectId: 'project-1', sessionId: 'session-1' },
    });
    await fixture.workspace.start();
    const activate = fixture.runtime.activate.bind(fixture.runtime);
    const gate = Promise.withResolvers<void>();
    fixture.runtime.activate = async id => { await activate(id); if (id === 'session-2') await gate.promise; };
    const stale = fixture.workspace.selectSession('session-2');
    await fixture.workspace.selectSession('session-1');
    gate.reject(new Error('Only Session 2 failed'));
    await expect(stale).rejects.toThrow('Only Session 2 failed');
    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeSessionId: 'session-1', error: null });
  });

  test('restores a valid URL selection using only project and session keys', async () => {
    const fixture = createFixture({
      projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 5)],
      runtimeSessions: [runtimeSession('session-1', 5)],
      location: { projectId: 'project-1', sessionId: 'session-1' },
    });

    await fixture.workspace.start();

    expect(fixture.workspace.getSnapshot()).toMatchObject({ activeProjectId: 'project-1', activeSessionId: 'session-1' });
    expect(Object.keys(fixture.location.read()).sort()).toEqual(['projectId', 'sessionId']);
  });

  test('A → B → A starts a fresh activation and stale success cannot clear a current error', async () => {
    const fixture = createFixture({
      projects: [project('project-1')],
      productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2)],
      runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2)],
      location: { projectId: 'project-1', sessionId: 'session-1' },
    });
    await fixture.workspace.start();
    const activate = fixture.runtime.activate.bind(fixture.runtime);
    const gate = Promise.withResolvers<void>();
    let attempts = 0;
    fixture.runtime.activate = async id => {
      await activate(id);
      if (id !== 'session-2') return;
      if (++attempts === 1) await gate.promise;
      else throw new Error('Current selection failed');
    };
    const old = fixture.workspace.selectSession('session-2');
    await fixture.workspace.selectSession('session-1');
    await expect(fixture.workspace.selectSession('session-2')).rejects.toThrow('Current selection failed');
    expect(attempts).toBe(2);
    gate.resolve();
    await old;
    expect(fixture.workspace.getSnapshot().error).toBe('Current selection failed');
  });

  for (const shutdown of ['stop', 'close'] as const) {
    test(`late selection rejection does not publish after ${shutdown}`, async () => {
      const fixture = createFixture({
        projects: [project('project-1')],
        productSessions: [productSession('session-1', 'project-1', 1), productSession('session-2', 'project-1', 2)],
        runtimeSessions: [runtimeSession('session-1', 1), runtimeSession('session-2', 2)],
        location: { projectId: 'project-1', sessionId: 'session-1' },
      });
      await fixture.workspace.start();
      const gate = Promise.withResolvers<void>();
      fixture.runtime.activate = () => gate.promise;
      const old = fixture.workspace.selectSession('session-2');
      fixture.workspace[shutdown]();
      const stopped = fixture.workspace.getSnapshot();
      gate.reject(new Error('Stopped selection'));
      await expect(old).rejects.toThrow('Stopped selection');
      expect(fixture.workspace.getSnapshot()).toBe(stopped);
      expect(fixture.location.read().sessionId).toBe('session-1');
    });
  }
});

function createFixture(options: {
  projects?: PortableProject[];
  productSessions?: PortableProjectSession[];
  runtimeSessions?: WebRuntimeSessionInfo[];
  location?: ProductSelection;
  validateConnection?: () => Promise<void>;
} = {}) {
  const runtime = new MemoryRuntimeSessionController(options.runtimeSessions ?? []);
  const transport = new MemoryProductTransport(
    options.projects ?? [],
    options.productSessions ?? [],
    (sessionId) => runtime.addCopiedSession(sessionId),
  );
  const productController = new ProductController({
    transport,
    actor: { principalId: 'principal-a', delegationChain: [] },
    runtimeIncarnation: 'runtime-1',
    createCommandId: sequence('command'),
    createQueryId: sequence('query'),
  });
  const location = new MemoryLocation(options.location);
  const workspace = new ProductWorkspaceController({
    productController,
    sessionController: runtime,
    location,
    drafts: new MemoryDrafts(),
    validateConnection: options.validateConnection,
  });
  return { workspace, transport, runtime, location };
}

class MemoryLocation implements ProductSelectionLocation {
  #selection: ProductSelection;
  constructor(selection: ProductSelection = {}) { this.#selection = structuredClone(selection); }
  read() { return structuredClone(this.#selection); }
  write(selection: ProductSelection) { this.#selection = structuredClone(selection); }
}

class MemoryDrafts implements SessionDraftStore {
  readonly #drafts = new Map<string, string>();
  read(sessionId: string) { return this.#drafts.get(sessionId) ?? ''; }
  write(sessionId: string, draft: string) { this.#drafts.set(sessionId, draft); }
}

class MemoryRuntimeSessionController implements WorkspaceSessionController {
  readonly resumedSelections: Array<string | null> = [];
  liveUpdates = true;
  async setLiveUpdates(enabled: boolean) {
    if (this.liveUpdates === enabled) return;
    this.liveUpdates = enabled;
    if (enabled) this.resumedSelections.push(this.activeSessionId);
  }
  readonly listeners = new Set<() => void>();
  readonly created: string[] = [];
  readonly activated: string[] = [];
  readonly deleted: string[] = [];
  sessions: WebRuntimeSessionInfo[];
  activeSessionId: string | null = null;
  #nextId = 1;

  constructor(sessions: WebRuntimeSessionInfo[]) {
    this.sessions = structuredClone(sessions);
    const numericIds = sessions.map((session) => Number(session.id.match(/(\d+)$/)?.[1] ?? 0));
    this.#nextId = Math.max(0, ...numericIds) + 1;
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  getSnapshot = () => ({
    phase: 'ready',
    sessions: this.sessions,
    activeSessionId: this.activeSessionId,
    session: this.sessions.find((session) => session.id === this.activeSessionId) ?? null,
    error: null,
  }) as SessionControllerSnapshot;
  async start() { this.emit(); }
  async activate(sessionId: string) {
    if (!this.sessions.some((session) => session.id === sessionId)) throw new Error(`Runtime Session not found: ${sessionId}`);
    this.activeSessionId = sessionId;
    this.activated.push(sessionId);
    this.emit();
  }
  deactivate() { this.activeSessionId = null; this.emit(); }
  async createSession(_request: WebCreateSessionRequest) {
    const id = `session-${this.#nextId++}`;
    const session = runtimeSession(id, Date.now());
    this.sessions = [...this.sessions, session];
    this.activeSessionId = id;
    this.created.push(id);
    this.emit();
    return session;
  }
  async deleteSession(sessionId: string) {
    this.deleted.push(sessionId);
    this.sessions = this.sessions.filter((session) => session.id !== sessionId);
    if (this.activeSessionId === sessionId) this.activeSessionId = null;
    this.emit();
  }
  addCopiedSession(sessionId: string) {
    if (this.sessions.some((session) => session.id === sessionId)) return;
    this.sessions = [...this.sessions, runtimeSession(sessionId, Date.now())];
    this.emit();
  }
  close() { this.activeSessionId = null; this.emit(); }
  private emit() { for (const listener of this.listeners) listener(); }
}

class MemoryProductTransport implements PortableTransport {
  projects: PortableProject[];
  sessions: PortableProjectSession[];
  #nextProject = 1;

  constructor(
    projects: PortableProject[],
    sessions: PortableProjectSession[],
    private readonly onCopy: (sessionId: string) => void,
  ) {
    this.projects = structuredClone(projects);
    this.sessions = structuredClone(sessions);
    this.#nextProject = Math.max(0, ...projects.map((item) => Number(item.projectId.match(/(\d+)$/)?.[1] ?? 0))) + 1;
  }

  async query<TOutput>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<TOutput>> {
    if (envelope.useCaseId === 'uc.product.projection') {
      return { ok: true, value: { cursor: 'cursor-1', projects: this.projects, sessions: this.sessions } as TOutput };
    }
    throw new Error(`Unexpected query: ${envelope.useCaseId}`);
  }

  async command<TOutput>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<TOutput>> {
    if (envelope.useCaseId === 'uc.project.create') {
      const value = project(`project-${this.#nextProject++}`, String(envelope.input.title), String(envelope.input.workspacePath));
      this.projects.push(value);
      return { ok: true, value: structuredClone(value) as TOutput };
    }
    if (envelope.useCaseId === 'uc.session.register') {
      const projectId = String(envelope.input.projectId);
      const value = productSession(String(envelope.input.sessionId), projectId, Date.now(), String(envelope.input.title));
      this.sessions.push(value);
      return { ok: true, value: structuredClone(value) as TOutput };
    }
    if (envelope.useCaseId === 'uc.session.fork' || envelope.useCaseId === 'uc.session.duplicate') {
      const sourceSessionId = envelope.scopes.find((scope) => scope.type === 'session')?.id;
      const source = this.sessions.find((session) => session.sessionId === sourceSessionId);
      if (!source) throw new Error(`Unknown source Session: ${sourceSessionId}`);
      const mode = envelope.useCaseId.endsWith('.fork') ? 'fork' : 'duplicate';
      const sessionId = `session-${mode}`;
      const value = productSession(sessionId, source.projectId, Date.now(), String(envelope.input.title));
      value.effectiveConfiguration = structuredClone(source.effectiveConfiguration);
      value.lineage = mode === 'fork'
        ? { forkedFromSessionId: source.sessionId }
        : { duplicatedFromSessionId: source.sessionId };
      this.sessions.push(value);
      this.onCopy(sessionId);
      return { ok: true, value: structuredClone(value) as TOutput };
    }
    const sessionId = envelope.scopes.find((scope) => scope.type === 'session')?.id;
    const index = this.sessions.findIndex((session) => session.sessionId === sessionId);
    if (index < 0) throw new Error(`Unknown Session: ${sessionId}`);
    const current = this.sessions[index]!;
    if (envelope.useCaseId === 'uc.session.remove') {
      this.sessions.splice(index, 1);
      return { ok: true, value: structuredClone(current) as TOutput };
    }
    const state = envelope.useCaseId === 'uc.session.archive'
      ? 'archived'
      : envelope.useCaseId === 'uc.session.restore'
        ? 'active'
        : envelope.useCaseId === 'uc.session.trash'
          ? 'trashed'
          : current.state;
    const next = {
      ...current,
      state,
      title: envelope.useCaseId === 'uc.session.rename' ? String(envelope.input.title) : current.title,
      pinned: envelope.useCaseId === 'uc.session.pin' ? Boolean(envelope.input.pinned) : current.pinned,
      revision: current.revision + 1,
      updatedAt: current.updatedAt + 1,
    };
    this.sessions[index] = next;
    return { ok: true, value: structuredClone(next) as TOutput };
  }

  subscriptions = 0;
  subscribe() { this.subscriptions++; return { close() {}, done: Promise.resolve() }; }
}

function project(projectId: string, title = 'Project', workspacePath = '/workspace'): PortableProject {
  return {
    schemaVersion: 2,
    projectId,
    profileId: 'profile-1',
    runtimeDomainId: 'runtime-1',
    ownerPrincipalId: 'principal-a',
    title,
    workspace: { canonicalPath: workspacePath, trusted: true },
    defaults: {},
    pinned: false,
    state: 'active',
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function productSession(sessionId: string, projectId: string, updatedAt: number, title = sessionId): PortableProjectSession {
  return {
    schemaVersion: 2,
    sessionId,
    projectId,
    profileId: 'profile-1',
    ownerPrincipalId: 'principal-a',
    title,
    state: 'active',
    pinned: false,
    revision: 1,
    createdAt: updatedAt,
    updatedAt,
    lineage: {},
    effectiveConfiguration: {},
  };
}

function runtimeSession(id: string, lastActivityAt: number): WebRuntimeSessionInfo {
  return {
    id,
    model: 'test-model',
    workingDirectory: '/workspace',
    runPhase: 'idle',
    sessionHealth: 'healthy',
    resumable: false,
    isRunning: false,
    lastActivityAt,
    queuedInputs: [],
    promptHistory: [],
    toolMode: 'none',
    approvalMode: 'interactive',
    runtimeIncarnation: 'runtime-1',
  } as WebRuntimeSessionInfo;
}

function sequence(prefix: string) {
  let value = 0;
  return () => `${prefix}-${++value}`;
}
