import type { PortableProject, PortableProjectSession } from '@cortx-ai/sdk';
import { ProductController, type ProductControllerSnapshot } from '@cortx-ai/client';
import type {
  SessionControllerSnapshot,
  WebCreateSessionRequest,
  WebRuntimeSessionInfo,
} from '@cortx-ai/client';

export type ProductWorkspacePhase = 'idle' | 'loading' | 'ready' | 'failed' | 'closed';

export interface ProductSelection {
  projectId?: string;
  sessionId?: string;
}

export interface ProductSelectionLocation {
  read(): ProductSelection;
  write(selection: ProductSelection): void;
}

export interface SessionDraftStore {
  read(sessionId: string): string;
  write(sessionId: string, draft: string): void;
}

export interface WorkspaceSessionController {
  subscribe(listener: () => void): () => void;
  getSnapshot(): SessionControllerSnapshot;
  start(): Promise<void>;
  setLiveUpdates(enabled: boolean): Promise<void>;
  activate(sessionId: string): Promise<void>;
  deactivate(): void;
  createSession(request: WebCreateSessionRequest): Promise<WebRuntimeSessionInfo>;
  deleteSession(sessionId: string, options?: { activateFallback?: boolean }): Promise<void>;
  close(): void;
}

export interface ProductWorkspaceSnapshot {
  revision: number;
  phase: ProductWorkspacePhase;
  error: string | null;
  projects: readonly PortableProject[];
  sessionsByProject: Readonly<Record<string, readonly PortableProjectSession[]>>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  draft: string;
}

export interface ProductWorkspaceControllerOptions {
  productController: ProductController;
  sessionController: WorkspaceSessionController;
  location?: ProductSelectionLocation;
  drafts?: SessionDraftStore;
  /** Remote Web composition uses the existing transport handshake before loading data. */
  validateConnection?: () => Promise<void>;
}

/** Coordinates Product metadata with the one canonical Runtime Session identity. */
export class ProductWorkspaceController {
  readonly productController: ProductController;
  readonly sessionController: WorkspaceSessionController;
  readonly #location: ProductSelectionLocation;
  readonly #drafts: SessionDraftStore;
  readonly #validateConnection?: () => Promise<void>;
  readonly #listeners = new Set<() => void>();
  #sessionActivation?: { sessionId: string; generation: number; promise: Promise<void> };
  #selectionGeneration = 0;
  readonly #unsubscribeProduct: () => void;
  readonly #unsubscribeSession: () => void;
  #snapshot: ProductWorkspaceSnapshot;
  #closed = false;
  #lifecycleGeneration = 0;
  #liveUpdates = true;
  #liveGeneration = 0;

  constructor(options: ProductWorkspaceControllerOptions) {
    this.productController = options.productController;
    this.sessionController = options.sessionController;
    this.#location = options.location ?? browserProductSelectionLocation();
    this.#drafts = options.drafts ?? browserSessionDraftStore();
    this.#validateConnection = options.validateConnection;
    this.#snapshot = workspaceSnapshot({
      revision: 0,
      phase: 'idle',
      error: null,
      projects: [],
      sessionsByProject: {},
      activeProjectId: null,
      activeSessionId: null,
      draft: '',
    });
    this.#unsubscribeProduct = this.productController.subscribe(() => this.#syncChildren());
    this.#unsubscribeSession = this.sessionController.subscribe(() => this.#syncChildren());
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): ProductWorkspaceSnapshot => this.#snapshot;

  async setLiveUpdates(enabled: boolean): Promise<void> {
    if (this.#closed || this.#liveUpdates === enabled) return;
    this.#liveUpdates = enabled;
    this.#liveGeneration++;
    if (!enabled) {
      await Promise.all([this.productController.setLiveUpdates(false), this.sessionController.setLiveUpdates(false)]);
      return;
    }
    // Visibility/network events cannot bypass a failed or pending handshake.
    if (this.#snapshot.phase !== 'ready') return;
    await this.#resumeLiveUpdates();
  }

  async #resumeLiveUpdates(): Promise<void> {
    const generation = ++this.#liveGeneration;
    const lifecycle = this.#lifecycleGeneration;
    const current = () => this.#isCurrent(lifecycle) && generation === this.#liveGeneration;
    this.#selectionGeneration++;
    this.#sessionActivation = undefined;
    try {
      // Product owns selection. Do not resume an invisible Runtime Session
      // removed in another tab while this page was suspended.
      await this.productController.setLiveUpdates(true);
      if (!current()) return;
      const selected = this.productController.getSnapshot().activeSessionId;
      if (!selected) {
        this.sessionController.deactivate();
        this.#writeSelection({ projectId: this.productController.getSnapshot().activeProjectId ?? undefined });
      }
      else if (this.sessionController.getSnapshot().activeSessionId !== selected) await this.sessionController.activate(selected);
      if (!current()) return;
      await this.sessionController.setLiveUpdates(true);
      if (!current()) return;
      if (!this.productController.getSnapshot().activeSessionId) this.sessionController.deactivate();
      this.#patch({ error: null });
    } catch (error) {
      if (current()) {
        // A failed subscription is not a new offline/hidden user intent.
        // Suspend the children, but retain the desired state for startup Retry.
        this.#liveGeneration++;
        await Promise.all([this.productController.setLiveUpdates(false), this.sessionController.setLiveUpdates(false)]);
        this.#patch({ error: errorMessage(error) });
      }
      throw error;
    }
  }

  async recoverLiveUpdates(): Promise<void> {
    if (this.#snapshot.phase !== 'ready') return this.start();
    await this.setLiveUpdates(false);
    await this.setLiveUpdates(true);
    if (this.#snapshot.phase !== 'ready') await this.start();
  }

  async start(): Promise<void> {
    this.#assertOpen();
    const generation = ++this.#lifecycleGeneration;
    this.#patch({ phase: 'loading', error: null });
    try {
      await this.#validateConnection?.();
      if (!this.#isCurrent(generation)) return;
      await Promise.all([this.productController.start(), this.sessionController.start()]);
      if (!this.#isCurrent(generation)) return;
      const selection = restoredSelection(this.productController.getSnapshot(), this.#location.read());
      if (selection.sessionId) await this.#activateSession(selection.sessionId, false);
      else if (selection.projectId) await this.#activateProject(selection.projectId, false);
      else {
        this.productController.selectProject(null);
        this.sessionController.deactivate();
        this.#writeSelection({});
      }
      if (!this.#isCurrent(generation)) return;
      this.#patch({ phase: 'ready', error: null });
      // Apply the latest visibility/network intent after admission. An online
      // event during the handshake must not leave the child feeds suspended.
      if (this.#liveUpdates) await this.#resumeLiveUpdates();
    } catch (error) {
      if (this.#isCurrent(generation)) this.#patch({ phase: 'failed', error: errorMessage(error) });
      throw error;
    }
  }

  async createProject(input: { title: string; workspacePath: string }): Promise<PortableProject> {
    // Adding a workspace is not navigation. Opening it uses the existing route.
    return this.#run(() => this.productController.createProject(input), true);
  }

  async createSession(input: {
    projectId: string;
    title?: string;
    runtime?: Omit<WebCreateSessionRequest, 'workingDirectory'>;
  }): Promise<PortableProjectSession> {
    return this.#run(async () => {
      const project = requireProject(this.productController.getSnapshot(), input.projectId);
      const runtimeSession = await this.sessionController.createSession({
        ...input.runtime,
        workingDirectory: project.workspace.canonicalPath,
      });
      try {
        const productSession = await this.productController.registerSession({
          projectId: project.projectId,
          expectedProjectRevision: project.revision,
          sessionId: runtimeSession.id,
          title: input.title?.trim() || defaultSessionTitle(runtimeSession),
        });
        this.productController.selectSession(productSession.sessionId);
        this.#writeSelection({ projectId: productSession.projectId, sessionId: productSession.sessionId });
        this.#syncChildren();
        return productSession;
      } catch (error) {
        await this.sessionController.deleteSession(runtimeSession.id, { activateFallback: false }).catch(() => undefined);
        throw error;
      }
    });
  }

  async registerRuntimeSession(input: {
    projectId: string;
    runtimeSession: WebRuntimeSessionInfo;
    title?: string;
  }): Promise<PortableProjectSession> {
    return this.#run(async () => {
      const project = requireProject(this.productController.getSnapshot(), input.projectId);
      const productSession = await this.productController.registerSession({
        projectId: project.projectId,
        expectedProjectRevision: project.revision,
        sessionId: input.runtimeSession.id,
        title: input.title?.trim() || defaultSessionTitle(input.runtimeSession),
      });
      // Registration updates inventory. The caller's current navigation owns selection.
      return productSession;
    }, true);
  }

  renameSession(input: { sessionId: string; expectedRevision: number; title: string }): Promise<PortableProjectSession> {
    return this.#run(() => this.productController.renameSession(input));
  }

  setSessionPinned(input: { sessionId: string; expectedRevision: number; pinned: boolean }): Promise<PortableProjectSession> {
    return this.#run(() => this.productController.setSessionPinned(input));
  }

  duplicateSession(input: { sessionId: string; expectedRevision: number; title: string }): Promise<PortableProjectSession> {
    return this.#copySession('duplicate', input);
  }

  forkSession(input: import('@cortx-ai/client').SessionCopyCommand): Promise<PortableProjectSession> {
    return this.#copySession('fork', input);
  }

  archiveSession(input: { sessionId: string; expectedRevision: number }): Promise<PortableProjectSession> {
    return this.#run(async () => {
      const session = await this.productController.archiveSession(input);
      await this.#reconcileInactiveSession(session);
      return session;
    });
  }

  restoreSession(input: { sessionId: string; expectedRevision: number }): Promise<PortableProjectSession> {
    return this.#run(() => this.productController.restoreSession(input));
  }

  trashSession(input: {
    sessionId: string;
    expectedRevision: number;
    processPolicy?: 'cancel' | 'detach';
  }): Promise<PortableProjectSession> {
    return this.#run(async () => {
      const session = await this.productController.trashSession(input);
      await this.#reconcileInactiveSession(session);
      return session;
    });
  }

  async selectProject(projectId: string): Promise<void> {
    await this.#run(() => this.#activateProject(projectId, true), true);
  }

  async selectSession(sessionId: string): Promise<void> {
    await this.#run(() => this.#activateSession(sessionId, true), true);
  }

  async deleteSession(sessionId: string): Promise<void> {
    const lifecycle = this.#lifecycleGeneration;
    await this.#run(async () => {
      const productSession = requireSession(this.productController.getSnapshot(), sessionId);
      await this.sessionController.deleteSession(sessionId, { activateFallback: false });
      await this.productController.removeSession({
        sessionId,
        expectedRevision: productSession.revision,
      });
      if (!this.#isCurrent(lifecycle)) return;
      // Runtime/Product removal clears activeSessionId. Use the latest selection
      // intent (including in-flight activation), then the URL left by that intent.
      const selected = this.#sessionActivation?.sessionId
        ?? this.productController.getSnapshot().activeSessionId
        ?? this.#location.read().sessionId;
      if (selected !== sessionId) return;
      const fallback = (this.productController.getSnapshot().sessionsByProject[productSession.projectId] ?? [])
        .find((candidate) => candidate.state === 'active');
      if (fallback) await this.#activateSession(fallback.sessionId, true);
      else await this.#activateProject(productSession.projectId, true);
    });
  }

  setDraft(draft: string, sessionId = this.#snapshot.activeSessionId): void {
    this.#assertOpen();
    if (!sessionId) return;
    this.#drafts.write(sessionId, draft);
    if (sessionId === this.#snapshot.activeSessionId) this.#patch({ draft });
  }

  #copySession(
    mode: 'duplicate' | 'fork',
    input: import('@cortx-ai/client').SessionCopyCommand,
  ): Promise<PortableProjectSession> {
    return this.#run(async () => {
      const session = await this.productController[mode === 'fork' ? 'forkSession' : 'duplicateSession'](input);
      await this.#activateSession(session.sessionId, true);
      return session;
    });
  }

  /** Release live streams while keeping the controller restartable for React StrictMode. */
  stop(): void {
    if (this.#closed) return;
    this.#lifecycleGeneration += 1;
    this.#selectionGeneration++;
    this.#sessionActivation = undefined;
    this.productController.stop();
    this.sessionController.close();
    this.#patch({ phase: 'idle' });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#lifecycleGeneration += 1;
    this.#selectionGeneration++;
    this.#sessionActivation = undefined;
    this.#unsubscribeProduct();
    this.#unsubscribeSession();
    this.productController.close();
    this.sessionController.close();
    this.#patch({ phase: 'closed' });
    this.#listeners.clear();
  }

  async #activateProject(projectId: string, writeSelection: boolean): Promise<void> {
    const product = this.productController.getSnapshot();
    requireProject(product, projectId);
    this.productController.selectProject(projectId);
    const current = this.#snapshot.activeSessionId
      ? product.sessionsByProject[projectId]?.find(
          (session) => session.sessionId === this.#snapshot.activeSessionId && session.state === 'active',
        )
      : undefined;
    const session = current ?? product.sessionsByProject[projectId]?.find((candidate) => candidate.state === 'active');
    if (session) {
      await this.#activateSession(session.sessionId, writeSelection);
      return;
    }
    this.productController.selectSession(null);
    this.#selectionGeneration++;
    this.#sessionActivation = undefined;
    this.sessionController.deactivate();
    this.#writeSelection({ projectId });
    this.#patch({ activeProjectId: projectId, activeSessionId: null, draft: '' });
  }

  async #activateSession(sessionId: string, writeSelection: boolean): Promise<void> {
    const pending = this.#sessionActivation;
    if (pending?.sessionId === sessionId) return pending.promise;
    const product = this.productController.getSnapshot();
    const runtime = this.sessionController.getSnapshot();
    if (!pending && runtime.activeSessionId === sessionId && runtime.session?.id === sessionId) {
      const session = requireSession(product, sessionId);
      // Agent launch may activate Runtime before it is registered in Product.
      // Selecting it must not reset its in-flight stream a second time.
      if (product.activeSessionId !== sessionId || product.activeProjectId !== session.projectId) {
        this.productController.selectSession(sessionId);
      }
      this.#location.write({ projectId: session.projectId, sessionId });
      return;
    }
    const generation = ++this.#selectionGeneration;
    const promise = this.#activateSessionOnce(sessionId, writeSelection, generation).finally(() => {
      if (this.#sessionActivation?.generation === generation) this.#sessionActivation = undefined;
    });
    this.#sessionActivation = { sessionId, generation, promise };
    return promise;
  }

  async #activateSessionOnce(sessionId: string, writeSelection: boolean, generation: number): Promise<void> {
    const productSession = requireSession(this.productController.getSnapshot(), sessionId);
    this.productController.selectSession(sessionId);
    await this.sessionController.activate(sessionId);
    if (this.#closed || generation !== this.#selectionGeneration) return;
    const selection = { projectId: productSession.projectId, sessionId: productSession.sessionId };
    if (writeSelection) this.#writeSelection(selection);
    else this.#location.write(selection);
    this.#patch({
      activeProjectId: productSession.projectId,
      activeSessionId: productSession.sessionId,
      draft: this.#drafts.read(productSession.sessionId),
    });
  }

  async #reconcileInactiveSession(session: PortableProjectSession): Promise<void> {
    if (session.state === 'active' || this.#snapshot.activeSessionId !== session.sessionId) return;
    const fallback = (this.productController.getSnapshot().sessionsByProject[session.projectId] ?? [])
      .find((candidate) => candidate.state === 'active');
    if (fallback) await this.#activateSession(fallback.sessionId, true);
    else await this.#activateProject(session.projectId, true);
  }

  async #run<T>(operation: () => Promise<T>, selectionBound = false): Promise<T> {
    this.#assertOpen();
    const lifecycle = this.#lifecycleGeneration;
    let selection = this.#selectionGeneration;
    const isCurrent = () => this.#isCurrent(lifecycle)
      && (!selectionBound || selection === this.#selectionGeneration);
    try {
      const pending = operation();
      // Activation advances its generation synchronously before its first await.
      selection = this.#selectionGeneration;
      const result = await pending;
      if (isCurrent()) this.#patch({ error: null });
      return result;
    } catch (error) {
      if (isCurrent()) this.#patch({ error: errorMessage(error) });
      throw error;
    }
  }

  #writeSelection(selection: ProductSelection): void {
    this.#location.write(selection);
  }

  #syncChildren(): void {
    if (this.#closed) return;
    const product = this.productController.getSnapshot();
    const runtime = this.sessionController.getSnapshot();
    const activeSessionId = product.activeSessionId;
    this.#patch({
      projects: product.projects,
      sessionsByProject: product.sessionsByProject,
      activeProjectId: product.activeProjectId,
      activeSessionId: activeSessionId && runtime.activeSessionId === activeSessionId ? activeSessionId : null,
      draft: activeSessionId === this.#snapshot.activeSessionId ? this.#snapshot.draft : this.#drafts.read(activeSessionId ?? ''),
      error: product.error?.message ?? runtime.error,
    });
  }

  #patch(patch: Partial<ProductWorkspaceSnapshot>): void {
    this.#snapshot = workspaceSnapshot({
      ...this.#snapshot,
      ...patch,
      revision: this.#snapshot.revision + 1,
    });
    for (const listener of this.#listeners) listener();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('ProductWorkspaceController is closed');
  }

  #isCurrent(generation: number): boolean {
    return !this.#closed && generation === this.#lifecycleGeneration;
  }
}

export function browserProductSelectionLocation(): ProductSelectionLocation {
  return {
    read() {
      if (typeof window === 'undefined') return {};
      const params = new URLSearchParams(window.location.search);
      return compactSelection({
        projectId: params.get('project') ?? undefined,
        sessionId: params.get('session') ?? undefined,
      });
    },
    write(selection) {
      if (typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      if (selection.projectId) url.searchParams.set('project', selection.projectId);
      else url.searchParams.delete('project');
      if (selection.sessionId) url.searchParams.set('session', selection.sessionId);
      else url.searchParams.delete('session');
      window.history.replaceState(window.history.state, '', url);
    },
  };
}

export function browserSessionDraftStore(): SessionDraftStore {
  const prefix = 'cortx.session-draft.v2:';
  return {
    read(sessionId) {
      if (!sessionId || typeof window === 'undefined') return '';
      try {
        return window.localStorage.getItem(`${prefix}${sessionId}`) ?? '';
      } catch {
        return '';
      }
    },
    write(sessionId, draft) {
      if (!sessionId || typeof window === 'undefined') return;
      try {
        if (draft) window.localStorage.setItem(`${prefix}${sessionId}`, draft);
        else window.localStorage.removeItem(`${prefix}${sessionId}`);
      } catch {
        // Draft persistence is best-effort UI state; Runtime facts remain authoritative.
      }
    },
  };
}

function restoredSelection(snapshot: ProductControllerSnapshot, requested: ProductSelection): ProductSelection {
  const requestedSession = requested.sessionId ? findSession(snapshot, requested.sessionId) : undefined;
  if (requestedSession?.state === 'active') {
    return { projectId: requestedSession.projectId, sessionId: requestedSession.sessionId };
  }
  const requestedProject = requested.projectId
    ? snapshot.projects.find((project) => project.projectId === requested.projectId && project.state === 'active')
    : undefined;
  const project = requestedProject ?? snapshot.projects.find((candidate) => candidate.state === 'active');
  if (!project) return {};
  const session = snapshot.sessionsByProject[project.projectId]?.find((candidate) => candidate.state === 'active');
  return compactSelection({ projectId: project.projectId, sessionId: session?.sessionId });
}

function requireProject(snapshot: ProductControllerSnapshot, projectId: string): PortableProject {
  const project = snapshot.projects.find((candidate) => candidate.projectId === projectId);
  if (!project) throw new Error(`Project is not loaded: ${projectId}`);
  return project;
}

function requireSession(snapshot: ProductControllerSnapshot, sessionId: string): PortableProjectSession {
  const session = findSession(snapshot, sessionId);
  if (!session) throw new Error(`Session is not loaded: ${sessionId}`);
  return session;
}

function findSession(snapshot: ProductControllerSnapshot, sessionId: string): PortableProjectSession | undefined {
  return Object.values(snapshot.sessionsByProject)
    .flatMap((sessions) => sessions)
    .find((session) => session.sessionId === sessionId);
}

function defaultSessionTitle(session: WebRuntimeSessionInfo): string {
  const prompt = session.promptHistory?.find((entry) => entry.trim())?.replace(/\s+/g, ' ').trim();
  return prompt ? prompt.slice(0, 80) : 'New session';
}

function compactSelection(selection: ProductSelection): ProductSelection {
  return Object.fromEntries(Object.entries(selection).filter(([, value]) => Boolean(value))) as ProductSelection;
}

function workspaceSnapshot(value: ProductWorkspaceSnapshot): ProductWorkspaceSnapshot {
  return deepFreeze(structuredClone(value));
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
