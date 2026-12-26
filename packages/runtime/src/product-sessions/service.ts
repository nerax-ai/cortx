import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  PRODUCT_DOMAIN_SCHEMA_VERSION,
  type PortableActorEnvelope,
  type PortableProductState,
  type PortableProject,
  type PortableProjectSession,
} from '@cortx-ai/sdk';
import { resolveWorkspace } from '../workspace.js';
import { SessionCommandQueue } from '../runs/session-command-queue.js';
import { AggregateCommitLog, type AggregateCommitInput } from '../commit-log/index.js';
import type { ProductDomainRepository, ProductDomainSnapshot } from '../projects/types.js';
import { stableJson } from '../serialization/stable-json.js';
import { ProductDomainError } from './errors.js';
import { parseAgentPresetSelection } from './preset.js';
import type {
  AppendChildSessionMessageInput,
  CopySessionInput,
  CreateProjectInput,
  ProductCommandInput,
  ProjectMutationInput,
  RegisterSessionInput,
  RenameProjectInput,
  RenameSessionInput,
  SessionMutationInput,
  SetProjectPinnedInput,
  SetSessionPinnedInput,
  UpdateChildSessionWorkInput,
} from './types.js';

export interface ProductDomainServiceOptions {
  allowedWorkspaceRoots?: string[];
  now?: () => number;
  createId?: (kind: 'project') => string;
  commitLog?: AggregateCommitLog;
}

export interface ProductDomainProjectionSnapshot {
  cursor: string;
  projects: PortableProject[];
  sessions: PortableProjectSession[];
}

export interface SessionDomainProjectionSnapshot<T> {
  cursor: string;
  session: PortableProjectSession;
  related: T;
}

export class ProductDomainService {
  readonly #repository: ProductDomainRepository;
  readonly #allowedWorkspaceRoots: string[];
  readonly #now: () => number;
  readonly #createId: (kind: 'project') => string;
  readonly commitLog: AggregateCommitLog;
  readonly #commands = new SessionCommandQueue();

  constructor(repository: ProductDomainRepository, options: ProductDomainServiceOptions = {}) {
    this.#repository = repository;
    this.#allowedWorkspaceRoots = [...(options.allowedWorkspaceRoots ?? [process.cwd()])];
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? (() => `project_${crypto.randomUUID()}`);
    this.commitLog = options.commitLog ?? new AggregateCommitLog();
  }

  async createProject(input: CreateProjectInput): Promise<PortableProject> {
    const projectId = this.#createId('project');
    const createdAt = this.#now();
    return this.#execute(input, 'uc.project.create', {
      profileId: input.profileId,
      runtimeDomainId: input.runtimeDomainId,
      workspacePath: resolve(input.workspacePath),
      title: input.title,
      defaults: input.defaults ?? {},
    }, async (snapshot) => {
      const title = requiredText(input.title, 'Project title');
      let workspace: Awaited<ReturnType<typeof resolveWorkspace>>;
      try {
        workspace = await resolveWorkspace({
          requested: input.workspacePath,
          defaultWorkingDirectory: input.workspacePath,
          allowedRoots: this.#allowedWorkspaceRoots,
        });
      } catch (error) {
        throw new ProductDomainError('invalid_workspace', 'Project workspace is outside the allowed roots', {
          cause: error instanceof Error ? error.message : String(error),
        });
      }
      if (snapshot.projects.some((project) =>
        project.profileId === input.profileId && project.workspace.canonicalPath === workspace.realWorkingDirectory)) {
        throw new ProductDomainError('invalid_workspace', 'A Project already owns this workspace in the Server profile');
      }
      const project: PortableProject = {
        schemaVersion: PRODUCT_DOMAIN_SCHEMA_VERSION,
        projectId,
        profileId: requiredText(input.profileId, 'profileId'),
        runtimeDomainId: requiredText(input.runtimeDomainId, 'runtimeDomainId'),
        ownerPrincipalId: input.actor.principalId,
        title,
        workspace: { canonicalPath: workspace.realWorkingDirectory, trusted: true },
        defaults: structuredClone(input.defaults ?? {}),
        pinned: false,
        state: 'active',
        revision: 1,
        createdAt,
        updatedAt: createdAt,
      };
      snapshot.projects.push(project);
      return project;
    });
  }

  renameProject(input: RenameProjectInput): Promise<PortableProject> {
    return this.#mutateProject(input, 'uc.project.rename', { title: input.title }, (project) => ({
      ...project,
      title: requiredText(input.title, 'Project title'),
    }));
  }

  setProjectPinned(input: SetProjectPinnedInput): Promise<PortableProject> {
    return this.#mutateProject(input, 'uc.project.pin', { pinned: input.pinned }, (project) => ({ ...project, pinned: input.pinned }));
  }

  archiveProject(input: ProjectMutationInput): Promise<PortableProject> {
    return this.#transitionProject(input, 'uc.project.archive', 'archived', ['active']);
  }

  restoreProject(input: ProjectMutationInput): Promise<PortableProject> {
    return this.#transitionProject(input, 'uc.project.restore', 'active', ['archived', 'trashed']);
  }

  trashProject(input: ProjectMutationInput): Promise<PortableProject> {
    return this.#transitionProject(input, 'uc.project.trash', 'trashed', ['active', 'archived']);
  }

  async registerSession(input: RegisterSessionInput): Promise<PortableProjectSession> {
    if ('unavailableAgentPreset' in input) throw new ProductDomainError('invalid_request', 'unavailableAgentPreset is read-only');
    const agentPreset = input.agentPreset === undefined ? undefined : parseAgentPresetSelection(input.agentPreset);
    const createdAt = this.#now();
    return this.#execute(input, 'uc.session.register', {
      projectId: input.projectId,
      expectedProjectRevision: input.expectedProjectRevision,
      session: input.session,
      title: input.title,
      agentPreset: input.agentPreset,
      overrides: input.overrides,
      lineage: input.lineage,
      childWork: input.childWork,
    }, async (snapshot) => {
      const project = requireProject(snapshot, input.projectId, input.actor);
      requireRevision(project.revision, input.expectedProjectRevision, 'Project', project.projectId);
      if (project.state === 'trashed') throw invalidState('Project', project.projectId, project.state, 'register Session');
      if (snapshot.sessions.some((session) => session.sessionId === input.session.sessionId)) {
        throw new ProductDomainError('session_already_registered', 'Session already belongs to a Project', {
          sessionId: input.session.sessionId,
        });
      }
      if (input.session.ownerPrincipalId !== project.ownerPrincipalId) {
        throw new ProductDomainError('forbidden', 'Session owner does not match the Project owner');
      }
      if (input.session.profileId !== project.profileId) {
        throw new ProductDomainError('profile_mismatch', 'Session Server profile does not match the Project profile');
      }
      await requirePathInsideWorkspace(input.session.workingDirectory, project.workspace.canonicalPath);
      const session: PortableProjectSession = {
        schemaVersion: PRODUCT_DOMAIN_SCHEMA_VERSION,
        sessionId: requiredText(input.session.sessionId, 'sessionId'),
        projectId: project.projectId,
        profileId: project.profileId,
        ownerPrincipalId: project.ownerPrincipalId,
        title: requiredText(input.title, 'Session title'),
        state: 'active',
        pinned: false,
        revision: 1,
        createdAt,
        updatedAt: createdAt,
        lineage: structuredClone(input.lineage ?? {}),
        effectiveConfiguration: {
          ...(Object.keys(project.defaults).length ? { projectDefaults: structuredClone(project.defaults) } : {}),
          ...(input.overrides ? { sessionOverrides: structuredClone(input.overrides) } : {}),
          ...(agentPreset ? { agentPreset } : {}),
        },
        ...(input.childWork ? { childWork: structuredClone(input.childWork) } : {}),
      };
      snapshot.sessions.push(session);
      return session;
    });
  }

  duplicateSession(input: CopySessionInput): Promise<PortableProjectSession> {
    return this.#copySession(input, 'duplicate');
  }

  forkSession(input: CopySessionInput): Promise<PortableProjectSession> {
    return this.#copySession(input, 'fork');
  }

  renameSession(input: RenameSessionInput): Promise<PortableProjectSession> {
    return this.#mutateSession(input, 'uc.session.rename', { title: input.title }, (session) => ({
      ...session,
      title: requiredText(input.title, 'Session title'),
    }));
  }

  setSessionPinned(input: SetSessionPinnedInput): Promise<PortableProjectSession> {
    return this.#mutateSession(input, 'uc.session.pin', { pinned: input.pinned }, (session) => ({ ...session, pinned: input.pinned }));
  }

  archiveSession(input: SessionMutationInput): Promise<PortableProjectSession> {
    return this.#transitionSession(input, 'uc.session.archive', 'archived', ['active']);
  }

  restoreSession(input: SessionMutationInput): Promise<PortableProjectSession> {
    return this.#transitionSession(input, 'uc.session.restore', 'active', ['archived', 'trashed']);
  }

  trashSession(input: SessionMutationInput): Promise<PortableProjectSession> {
    return this.#transitionSession(input, 'uc.session.trash', 'trashed', ['active', 'archived']);
  }

  removeSession(input: SessionMutationInput): Promise<PortableProjectSession> {
    return this.#execute(input, 'uc.session.remove', {
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
    }, (snapshot) => {
      const session = requireSession(snapshot, input.sessionId, input.actor);
      requireRevision(session.revision, input.expectedRevision, 'Session', session.sessionId);
      snapshot.sessions.splice(snapshot.sessions.indexOf(session), 1);
      return { ...session, revision: session.revision + 1, updatedAt: this.#now() };
    });
  }

  appendChildSessionMessage(input: AppendChildSessionMessageInput): Promise<PortableProjectSession> {
    return this.#mutateSession(input, 'uc.child-session.message', {
      parentSessionId: input.parentSessionId,
      message: input.message,
    }, (session) => {
      const childWork = requireChildWork(session, input.parentSessionId);
      return { ...session, childWork: { ...childWork, messages: [...childWork.messages, structuredClone(input.message)] } };
    });
  }

  updateChildSessionWork(input: UpdateChildSessionWorkInput): Promise<PortableProjectSession> {
    return this.#mutateSession(input, 'uc.child-session.update', input, (session) => {
      const childWork = requireChildWork(session, input.parentSessionId);
      return {
        ...session,
        childWork: {
          ...childWork,
          ...(input.status ? { status: input.status } : {}),
          ...(input.attention !== undefined ? { attention: input.attention } : {}),
          ...(input.progress ? { progress: structuredClone(input.progress) } : {}),
          ...(input.budget ? { budget: structuredClone(input.budget) } : {}),
          ...(input.stopReason === null
            ? { stopReason: undefined }
            : input.stopReason ? { stopReason: structuredClone(input.stopReason) } : {}),
        },
      };
    });
  }

  async getProject(projectId: string, actor: PortableActorEnvelope): Promise<PortableProject> {
    return structuredClone(requireProject(await this.#readCommittedSnapshot(), projectId, actor));
  }

  async listProjects(actor: PortableActorEnvelope, profileId?: string): Promise<PortableProject[]> {
    const snapshot = await this.#readCommittedSnapshot();
    return snapshot.projects
      .filter((project) => project.ownerPrincipalId === actor.principalId && (!profileId || project.profileId === profileId))
      .map((project) => structuredClone(project));
  }

  async getSession(sessionId: string, actor: PortableActorEnvelope): Promise<PortableProjectSession> {
    return structuredClone(requireSession(await this.#readCommittedSnapshot(), sessionId, actor));
  }

  async listSessions(projectId: string, actor: PortableActorEnvelope): Promise<PortableProjectSession[]> {
    const snapshot = await this.#readCommittedSnapshot();
    requireProject(snapshot, projectId, actor);
    return snapshot.sessions.filter((session) => session.projectId === projectId).map((session) => structuredClone(session));
  }

  readProductProjectionSnapshot(actor: PortableActorEnvelope, profileId?: string): Promise<ProductDomainProjectionSnapshot> {
    return this.#commands.runInternal('product-domain', async () => {
      const snapshot = await this.#drainPendingCommitsInternal();
      const projects = snapshot.projects.filter((project) =>
        project.ownerPrincipalId === actor.principalId && (!profileId || project.profileId === profileId));
      const projectIds = new Set(projects.map((project) => project.projectId));
      return {
        cursor: this.commitLog.currentCursor(),
        projects: projects.map((project) => structuredClone(project)),
        sessions: snapshot.sessions.filter((session) => projectIds.has(session.projectId)).map((session) => structuredClone(session)),
      };
    });
  }

  readSessionProjectionSnapshot<T>(
    sessionId: string,
    actor: PortableActorEnvelope,
    captureRelated: (session: PortableProjectSession) => { cursor: string; value: T },
  ): Promise<SessionDomainProjectionSnapshot<T>> {
    return this.#commands.runInternal('product-domain', async () => {
      const snapshot = await this.#drainPendingCommitsInternal();
      const session = structuredClone(requireSession(snapshot, sessionId, actor));
      const related = captureRelated(session);
      const cursor = this.commitLog.currentCursor();
      if (related.cursor !== cursor) throw new Error('Session projection sources do not share one aggregate commit log');
      return { cursor, session, related: related.value };
    });
  }

  drainPendingCommits(): Promise<void> {
    return this.#commands.runInternal('product-domain', async () => { await this.#drainPendingCommitsInternal(); });
  }

  #copySession(input: CopySessionInput, mode: 'duplicate' | 'fork'): Promise<PortableProjectSession> {
    const createdAt = this.#now();
    const useCaseId = `uc.session.${mode}`;
    return this.#execute(input, useCaseId, {
      sourceSessionId: input.sourceSessionId,
      expectedSourceRevision: input.expectedSourceRevision,
      session: input.session,
      title: input.title,
    }, async (snapshot) => {
      const source = requireSession(snapshot, input.sourceSessionId, input.actor);
      requireRevision(source.revision, input.expectedSourceRevision, 'Session', source.sessionId);
      const project = requireProject(snapshot, source.projectId, input.actor);
      if (project.state === 'trashed') {
        throw invalidState('Project', project.projectId, project.state, `${mode} Session`);
      }
      if (source.state === 'trashed') {
        throw invalidState('Session', source.sessionId, source.state, mode);
      }
      if (snapshot.sessions.some((session) => session.sessionId === input.session.sessionId)) {
        throw new ProductDomainError('session_already_registered', 'Session already belongs to a Project', {
          sessionId: input.session.sessionId,
        });
      }
      if (input.session.ownerPrincipalId !== source.ownerPrincipalId) {
        throw new ProductDomainError('forbidden', 'Copied Session owner does not match the source Session owner');
      }
      if (input.session.profileId !== source.profileId) {
        throw new ProductDomainError('profile_mismatch', 'Copied Session Server profile does not match the source Session');
      }
      await requirePathInsideWorkspace(input.session.workingDirectory, project.workspace.canonicalPath);
      const copied: PortableProjectSession = {
        schemaVersion: PRODUCT_DOMAIN_SCHEMA_VERSION,
        sessionId: requiredText(input.session.sessionId, 'sessionId'),
        projectId: source.projectId,
        profileId: source.profileId,
        ownerPrincipalId: source.ownerPrincipalId,
        title: requiredText(input.title, 'Session title'),
        state: 'active',
        pinned: false,
        revision: 1,
        createdAt,
        updatedAt: createdAt,
        lineage: mode === 'fork'
          ? { forkedFromSessionId: source.sessionId }
          : { duplicatedFromSessionId: source.sessionId },
        effectiveConfiguration: structuredClone(source.effectiveConfiguration),
      };
      snapshot.sessions.push(copied);
      return copied;
    });
  }

  #transitionProject(input: ProjectMutationInput, useCaseId: string, state: PortableProductState, allowed: PortableProductState[]) {
    return this.#mutateProject(input, useCaseId, { state }, (project) => {
      if (!allowed.includes(project.state)) throw invalidState('Project', project.projectId, project.state, useCaseId);
      return { ...project, state };
    });
  }

  #transitionSession(input: SessionMutationInput, useCaseId: string, state: PortableProductState, allowed: PortableProductState[]) {
    return this.#mutateSession(input, useCaseId, { state }, (session) => {
      if (!allowed.includes(session.state)) throw invalidState('Session', session.sessionId, session.state, useCaseId);
      return { ...session, state };
    });
  }

  #mutateProject<TInput extends ProjectMutationInput>(
    input: TInput,
    useCaseId: string,
    payload: unknown,
    mutate: (project: PortableProject) => PortableProject,
  ): Promise<PortableProject> {
    return this.#execute(input, useCaseId, { projectId: input.projectId, expectedRevision: input.expectedRevision, payload }, (snapshot) => {
      const project = requireProject(snapshot, input.projectId, input.actor);
      requireRevision(project.revision, input.expectedRevision, 'Project', project.projectId);
      return replaceProject(snapshot, project, mutate(structuredClone(project)), this.#now());
    });
  }

  #mutateSession<TInput extends SessionMutationInput>(
    input: TInput,
    useCaseId: string,
    payload: unknown,
    mutate: (session: PortableProjectSession) => PortableProjectSession,
  ): Promise<PortableProjectSession> {
    return this.#execute(input, useCaseId, { sessionId: input.sessionId, expectedRevision: input.expectedRevision, payload }, (snapshot) => {
      const session = requireSession(snapshot, input.sessionId, input.actor);
      requireRevision(session.revision, input.expectedRevision, 'Session', session.sessionId);
      return replaceSession(snapshot, session, mutate(structuredClone(session)), this.#now());
    });
  }

  #execute<T extends PortableProject | PortableProjectSession>(
    input: ProductCommandInput,
    useCaseId: string,
    payload: unknown,
    mutate: (snapshot: ProductDomainSnapshot) => T | Promise<T>,
  ): Promise<T> {
    const commandId = requiredText(input.commandId, 'commandId');
    const payloadHash = hashPayload({ useCaseId, principalId: input.actor.principalId, payload });
    return this.#commands.runInternal('product-domain', async () => {
      await this.#drainPendingCommitsInternal();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const snapshot = await this.#repository.load();
        const receipt = snapshot.commands.find((candidate) => candidate.commandId === commandId);
        if (receipt) {
          if (receipt.useCaseId !== useCaseId || receipt.payloadHash !== payloadHash) {
            throw new ProductDomainError('command_conflict', 'commandId was already used for a different product mutation');
          }
          return structuredClone(receipt.result) as T;
        }
        const result = await mutate(snapshot);
        const next: ProductDomainSnapshot = {
          ...snapshot,
          generation: snapshot.generation + 1,
          commands: [...snapshot.commands, { commandId, useCaseId, payloadHash, result: structuredClone(result) }],
          pendingCommits: [...snapshot.pendingCommits, this.#committedMutationInput(commandId, useCaseId, input.actor.principalId, result)],
        };
        if (await this.#repository.compareAndSwap(snapshot.generation, next)) {
          await this.#drainPendingCommitsInternal();
          return structuredClone(result);
        }
      }
      throw new ProductDomainError('revision_conflict', 'Product domain changed concurrently; retry the command');
    });
  }

  #committedMutationInput(
    commandId: string,
    useCaseId: string,
    principalId: string,
    result: PortableProject | PortableProjectSession,
  ): AggregateCommitInput {
    const project = 'projectId' in result && !('sessionId' in result) ? result : undefined;
    const session = 'sessionId' in result ? result : undefined;
    return {
      commitId: `product:${commandId}`,
      aggregateType: project ? 'project' : 'project-session',
      aggregateId: project?.projectId ?? session!.sessionId,
      aggregateRevision: result.revision,
      factType: useCaseId,
      principalId,
      committedAt: result.updatedAt,
      payload: result,
    };
  }

  #readCommittedSnapshot(): Promise<ProductDomainSnapshot> {
    return this.#commands.runInternal('product-domain', () => this.#drainPendingCommitsInternal());
  }

  async #drainPendingCommitsInternal(): Promise<ProductDomainSnapshot> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = await this.#repository.load();
      if (snapshot.pendingCommits.length === 0) return snapshot;
      for (const pending of snapshot.pendingCommits) this.commitLog.commit(pending);
      const next = { ...snapshot, generation: snapshot.generation + 1, pendingCommits: [] };
      if (await this.#repository.compareAndSwap(snapshot.generation, next)) return next;
    }
    throw new ProductDomainError('revision_conflict', 'Product outbox changed concurrently; retry recovery');
  }
}

function requireProject(snapshot: ProductDomainSnapshot, projectId: string, actor: PortableActorEnvelope): PortableProject {
  const project = snapshot.projects.find((candidate) => candidate.projectId === projectId);
  if (!project) throw new ProductDomainError('project_not_found', 'Project not found', { projectId });
  if (project.ownerPrincipalId !== actor.principalId) throw new ProductDomainError('forbidden', 'Project is not owned by this principal');
  return project;
}

function requireSession(snapshot: ProductDomainSnapshot, sessionId: string, actor: PortableActorEnvelope): PortableProjectSession {
  const session = snapshot.sessions.find((candidate) => candidate.sessionId === sessionId);
  if (!session) throw new ProductDomainError('session_not_found', 'Session not found', { sessionId });
  if (session.ownerPrincipalId !== actor.principalId) throw new ProductDomainError('forbidden', 'Session is not owned by this principal');
  return session;
}

function replaceProject(snapshot: ProductDomainSnapshot, current: PortableProject, next: PortableProject, updatedAt: number) {
  const committed = { ...next, revision: current.revision + 1, updatedAt };
  snapshot.projects[snapshot.projects.indexOf(current)] = committed;
  return committed;
}

function replaceSession(
  snapshot: ProductDomainSnapshot,
  current: PortableProjectSession,
  next: PortableProjectSession,
  updatedAt: number,
) {
  const committed = { ...next, revision: current.revision + 1, updatedAt };
  snapshot.sessions[snapshot.sessions.indexOf(current)] = committed;
  return committed;
}

function requireChildWork(session: PortableProjectSession, parentSessionId: string): NonNullable<PortableProjectSession['childWork']> {
  if (session.lineage.parentSessionId !== parentSessionId) {
    throw new ProductDomainError('forbidden', 'Session is not a Child Session of the requested parent');
  }
  return structuredClone(session.childWork!);
}

function requireRevision(actual: number, expected: number, kind: string, id: string): void {
  if (actual !== expected) throw new ProductDomainError('revision_conflict', `${kind} revision changed`, { id, expected, actual });
}

function invalidState(kind: string, id: string, state: string, action: string): ProductDomainError {
  return new ProductDomainError('invalid_state', `${kind} ${id} cannot ${action} while ${state}`);
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new ProductDomainError('invalid_request', `${label} must be non-empty`);
  return normalized;
}

async function requirePathInsideWorkspace(path: string, workspace: string): Promise<void> {
  let resolved: string;
  try {
    resolved = await realpath(resolve(path));
  } catch (error) {
    throw new ProductDomainError('invalid_workspace', 'Session working directory is outside the Project workspace', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  const rel = relative(workspace, resolved);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new ProductDomainError('invalid_workspace', 'Session working directory is outside the Project workspace');
  }
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}
