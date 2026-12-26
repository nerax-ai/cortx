import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  WORKBENCH_SCHEMA_VERSION,
  type PortableActorEnvelope,
  type PortableArtifact,
  type PortableCommandEnvelope,
  type PortableJsonValue,
  type PortableProject,
  type PortableProjectKnowledge,
  type PortableQueryEnvelope,
  type PortableResourceReference,
  type PortableSearchPage,
  type PortableSearchResult,
  type PortableSourceReference,
  type PortableProjectSession,
  type PortableWorkspaceEntry,
  type PortableWorkspaceMutationResult,
  type PortableWorkspacePage,
  type PortableWorkspacePreview,
  type RuntimeAgentEventEnvelope,
  type WorkspaceRequestContext,
} from '@cortx-ai/sdk';
import { ACTION_CAPABILITIES, actorHasCapabilities } from '../actors/index.js';
import { ActionAdmissionBoundary, type ActionAdmissionDecision } from '../policy/index.js';
import type { ProductDomainService } from '../product-sessions/service.js';
import { stableJson } from '../serialization/stable-json.js';
import type { WorkspaceCapabilityRuntime } from '../workspaces/runtime.js';
import { ArtifactService } from '../artifacts/service.js';
import type { ArtifactRepository } from '../artifacts/repository.js';
import { ProjectKnowledgeService } from '../knowledge/service.js';
import { WORKBENCH_COMMAND_DESCRIPTORS, type WorkbenchCommandUseCaseId } from './actions.js';
import { WorkbenchDomainError } from './errors.js';
import { mediaTypeForPath, rendererForMediaType, sanitizeActiveArtifact } from './renderers.js';

const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_WORKSPACE_TRANSFER_BYTES = 16 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_SNIPPET = 240;
const MAX_COMMAND_RECEIPTS = 2_048;

export type WorkbenchAdapterSource = 'web' | 'http' | 'agent-tool' | 'automation';

export interface ResolveWorkbenchWorkspaceInput {
  project: PortableProject;
  session?: PortableProjectSession;
  actor: PortableActorEnvelope;
  commandId: string;
  source: WorkbenchAdapterSource;
}

export interface ResolvedWorkbenchWorkspace {
  capabilities: WorkspaceCapabilityRuntime;
  context: WorkspaceRequestContext;
}

export interface WorkbenchDomainServiceOptions {
  products: ProductDomainService;
  artifacts: ArtifactRepository;
  resolveWorkspace(input: ResolveWorkbenchWorkspaceInput): Promise<ResolvedWorkbenchWorkspace>;
  readSessionEvents?(session: PortableProjectSession): Promise<RuntimeAgentEventEnvelope[]>;
  profileId?: string;
  now?: () => number;
  createId?: () => string;
  admission?: ActionAdmissionBoundary;
}

interface CommandReceipt {
  useCaseId: string;
  payloadHash: string;
  result: unknown;
}

export class WorkbenchDomainService {
  readonly #products: ProductDomainService;
  readonly #artifacts: ArtifactService;
  readonly #knowledge: ProjectKnowledgeService;
  readonly #resolveWorkspace: WorkbenchDomainServiceOptions['resolveWorkspace'];
  readonly #readSessionEvents: NonNullable<WorkbenchDomainServiceOptions['readSessionEvents']>;
  readonly #profileId?: string;
  readonly #now: () => number;
  readonly #createId: () => string;
  readonly #admission: ActionAdmissionBoundary;
  readonly #commands = new Map<string, CommandReceipt>();

  constructor(options: WorkbenchDomainServiceOptions) {
    this.#products = options.products;
    this.#artifacts = new ArtifactService(options.artifacts);
    this.#knowledge = new ProjectKnowledgeService(options.now);
    this.#resolveWorkspace = options.resolveWorkspace;
    this.#readSessionEvents = options.readSessionEvents ?? (async () => []);
    this.#profileId = options.profileId;
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? (() => `artifact_${crypto.randomUUID()}`);
    this.#admission = options.admission ?? new ActionAdmissionBoundary();
  }

  async executeQuery<T = any>(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    source: WorkbenchAdapterSource = 'http',
  ): Promise<T> {
    assertActor(envelope.actor.principalId, actor);
    assertWorkbenchCapability(actor, ACTION_CAPABILITIES.workspaceRead, 'Workbench queries require workspace.read capability');
    const input = recordInput(envelope.input, envelope.useCaseId);
    switch (envelope.useCaseId) {
      case 'uc.workspace.list': return this.#listWorkspace(envelope, actor, input, source) as T;
      case 'uc.workspace.preview': return this.#previewWorkspace(envelope, actor, input, source) as T;
      case 'uc.workspace.download': return this.#downloadWorkspace(envelope, actor, input, source) as T;
      case 'uc.artifact.list': return this.#listArtifacts(envelope, actor) as T;
      case 'uc.artifact.preview': return this.#previewArtifact(envelope, actor) as T;
      case 'uc.artifact.download': return this.#downloadArtifact(envelope, actor) as T;
      case 'uc.knowledge.read': return this.#readKnowledge(envelope, actor, source) as T;
      case 'uc.search.scoped': return this.#search(actor, input, source) as T;
      default: throw invalid(`Unsupported Workbench query: ${envelope.useCaseId}`);
    }
  }

  async executeCommand<T = any>(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: WorkbenchAdapterSource = 'http',
  ): Promise<T> {
    assertActor(envelope.actor.principalId, actor);
    const descriptor = workbenchCommandDescriptor(envelope.useCaseId);
    assertWorkbenchAdmission(this.#admission.admit({ actor, descriptor, command: envelope }));
    const payloadHash = createHash('sha256').update(stableJson({ useCaseId: envelope.useCaseId, scopes: envelope.scopes, input: envelope.input })).digest('hex');
    const replay = this.#commands.get(envelope.commandId);
    if (replay) {
      if (replay.useCaseId !== envelope.useCaseId || replay.payloadHash !== payloadHash) {
        throw new WorkbenchDomainError('command_conflict', 'commandId was already used with a different Workbench action');
      }
      return structuredClone(replay.result) as T;
    }
    const input = recordInput(envelope.input, envelope.useCaseId);
    let result: unknown;
    switch (envelope.useCaseId) {
      case 'uc.workspace.create': result = await this.#createWorkspace(envelope, actor, input, source); break;
      case 'uc.workspace.rename': result = await this.#renameWorkspace(envelope, actor, input, source); break;
      case 'uc.workspace.move': result = await this.#moveWorkspace(envelope, actor, input, source); break;
      case 'uc.workspace.trash': result = await this.#trashWorkspace(envelope, actor, input, source); break;
      case 'uc.workspace.upload': result = await this.#uploadWorkspace(envelope, actor, input, source); break;
      case 'uc.workspace.save': result = await this.#saveWorkspace(envelope, actor, input, source); break;
      case 'uc.artifact.create': result = await this.#createArtifact(envelope, actor, input); break;
      default: throw invalid(`Unsupported Workbench command: ${envelope.useCaseId}`);
    }
    this.#commands.set(envelope.commandId, { useCaseId: envelope.useCaseId, payloadHash, result: structuredClone(result) });
    while (this.#commands.size > MAX_COMMAND_RECEIPTS) this.#commands.delete(this.#commands.keys().next().value!);
    return structuredClone(result) as T;
  }

  async captureLargeOutput(input: {
    actor: PortableActorEnvelope;
    commandId: string;
    projectId: string;
    sessionId: string;
    name: string;
    content: string;
    source: PortableSourceReference;
  }): Promise<{ inline?: string; artifactRef?: PortableResourceReference; truncated: boolean }> {
    const inline = this.#artifacts.inlineOrReference(input.content);
    if (!inline.needsArtifact) return { inline: inline.inline, truncated: false };
    const session = await this.#products.getSession(input.sessionId, input.actor);
    const project = await this.#products.getProject(input.projectId, input.actor);
    assertSessionProject(session, project);
    const artifact = await this.#artifacts.create({
      actor: input.actor,
      artifactId: this.#createId(),
      projectId: project.projectId,
      sessionId: session.sessionId,
      profileId: session.profileId,
      name: input.name,
      mediaType: 'text/plain',
      contentBase64: Buffer.from(input.content).toString('base64'),
      source: input.source,
      now: this.#now(),
    });
    return { artifactRef: artifactReference(artifact), truncated: false };
  }

  close(): Promise<void> {
    this.#commands.clear();
    return Promise.resolve();
  }

  async #workspace(
    envelope: PortableQueryEnvelope | PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: WorkbenchAdapterSource,
  ) {
    const session = await this.#products.getSession(scopeId(envelope.scopes, 'session'), actor);
    const project = await this.#products.getProject(scopeId(envelope.scopes, 'project'), actor);
    assertSessionProject(session, project);
    this.#assertProfile(project.profileId);
    const commandId = envelope.kind === 'command' ? envelope.commandId : envelope.queryId;
    const workspace = await this.#resolveWorkspace({ project, session, actor, commandId, source });
    return { project, session, workspace };
  }

  async #listWorkspace(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ): Promise<PortableWorkspacePage> {
    const { project, session, workspace } = await this.#workspace(envelope, actor, source);
    const path = optionalString(input.path) ?? '';
    const page = await workspace.capabilities.listDirectory({
      path,
      cursor: optionalString(input.cursor),
      limit: boundedLimit(input.limit, 100, 500),
    }, workspace.context);
    const entries = page.entries.map((entry) => portableEntry(entry, project.projectId, session.sessionId));
    const selectedPath = optionalString(input.selectedPath);
    let selection: PortableWorkspacePage['selection'];
    if (selectedPath) {
      const selected = entries.find((entry) => entry.path === selectedPath);
      if (selected) selection = { path: selected.path, revision: selected.revision, state: 'preserved' };
      else {
        try {
          const metadata = await workspace.capabilities.inspectPath({ path: selectedPath }, workspace.context);
          selection = { path: selectedPath, revision: metadata.revision, state: 'changed' };
        } catch {
          selection = { path: selectedPath, state: 'missing' };
        }
      }
    }
    return {
      schemaVersion: WORKBENCH_SCHEMA_VERSION,
      path,
      entries,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ...(selection ? { selection } : {}),
    };
  }

  async #previewWorkspace(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ): Promise<PortableWorkspacePreview> {
    const { project, session, workspace } = await this.#workspace(envelope, actor, source);
    const path = requiredString(input.path, 'path');
    let metadata: { size?: number; revision?: string; mediaType?: string } = {};
    try { metadata = await workspace.capabilities.inspectPath({ path }, workspace.context); } catch { /* v1 provider */ }
    const mediaType = metadata.mediaType ?? mediaTypeForPath(path);
    const renderer = rendererForMediaType(mediaType);
    const base = {
      schemaVersion: WORKBENCH_SCHEMA_VERSION,
      path,
      mediaType,
      size: metadata.size ?? 0,
      revision: metadata.revision,
      renderer,
      truncated: false,
      source: { projectId: project.projectId, sessionId: session.sessionId },
    } as const;
    if (renderer.kind === 'binary') return base;
    if (renderer.kind === 'image' || renderer.kind === 'media') {
      const artifact = await workspace.capabilities.readArtifact({ path, maxBytes: MAX_PREVIEW_BYTES }, workspace.context);
      const contentBase64 = artifact.encoding === 'base64' ? artifact.content : Buffer.from(artifact.content).toString('base64');
      const returnedBytes = artifact.encoding === 'base64'
        ? strictBase64ByteLength(contentBase64, 'Workspace preview', MAX_PREVIEW_BYTES)
        : Buffer.byteLength(artifact.content);
      const size = artifact.size ?? returnedBytes;
      const truncated = artifact.truncated === true || size > returnedBytes;
      return {
        ...base,
        size,
        revision: artifact.revision ?? base.revision,
        truncated,
        ...(truncated ? {} : { contentBase64 }),
      };
    }
    const read = await workspace.capabilities.readText({ path, maxBytes: MAX_PREVIEW_BYTES }, workspace.context);
    const bounded = truncateUtf8(read.content, MAX_PREVIEW_BYTES);
    const raw = bounded.content;
    const returnedBytes = Buffer.byteLength(raw);
    const size = read.size ?? metadata.size ?? returnedBytes;
    const truncated = read.truncated === true || bounded.truncated || size > returnedBytes;
    const resolvedMediaType = read.mediaType ?? mediaType;
    const resolvedRenderer = rendererForMediaType(resolvedMediaType);
    if (resolvedRenderer.kind === 'structured') {
      let content: PortableJsonValue = raw;
      try { content = JSON.parse(raw) as PortableJsonValue; } catch { /* preserve safe raw text */ }
      return { ...base, size, mediaType: resolvedMediaType, renderer: resolvedRenderer, revision: read.revision ?? base.revision, content, truncated };
    }
    const content = resolvedRenderer.kind === 'active' ? sanitizeActiveArtifact(raw, resolvedMediaType) : raw;
    return {
      ...base,
      size,
      mediaType: resolvedMediaType,
      renderer: resolvedRenderer,
      revision: read.revision ?? base.revision,
      content,
      lineCount: raw.split('\n').length,
      truncated,
    };
  }

  async #downloadWorkspace(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ) {
    const { workspace } = await this.#workspace(envelope, actor, source);
    const path = requiredString(input.path, 'path');
    try {
      const metadata = await workspace.capabilities.inspectPath({ path }, workspace.context);
      if (metadata.size !== undefined && metadata.size > MAX_WORKSPACE_TRANSFER_BYTES) {
        throw invalid(`Workspace download exceeds the ${MAX_WORKSPACE_TRANSFER_BYTES} byte limit`);
      }
    } catch (error) {
      if (error instanceof WorkbenchDomainError) throw error;
      // Mixed-version providers may not expose metadata; the bounded read remains authoritative.
    }
    const artifact = await workspace.capabilities.readArtifact({ path, maxBytes: MAX_WORKSPACE_TRANSFER_BYTES }, workspace.context)
      .catch(cause => { throw new WorkbenchDomainError('workspace_provider_error', 'Workspace file could not be read.', { cause }); });
    if (artifact.truncated === true || (artifact.size !== undefined && artifact.size > MAX_WORKSPACE_TRANSFER_BYTES)) {
      throw invalid(`Workspace download exceeds the ${MAX_WORKSPACE_TRANSFER_BYTES} byte limit`);
    }
    const contentBase64 = artifact.encoding === 'base64'
      ? artifact.content
      : Buffer.from(artifact.content).toString('base64');
    const size = artifact.encoding === 'base64'
      ? strictBase64ByteLength(contentBase64, 'Workspace download', MAX_WORKSPACE_TRANSFER_BYTES)
      : Buffer.byteLength(artifact.content);
    if (artifact.size !== undefined && artifact.size !== size) throw invalid('Workspace download is incomplete');
    return {
      path,
      mediaType: artifact.mediaType,
      size: artifact.size ?? size,
      revision: artifact.revision,
      contentBase64,
      trust: 'untrusted' as const,
    };
  }

  async #createWorkspace(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ): Promise<PortableWorkspaceMutationResult> {
    const { project, session, workspace } = await this.#workspace(envelope, actor, source);
    const path = requiredString(input.path, 'path');
    const kind = input.kind === 'directory' ? 'directory' : input.kind === 'file' ? 'file' : undefined;
    if (!kind) throw invalid('kind must be file or directory');
    let revision: string | undefined;
    let size: number | undefined;
    if (kind === 'directory') {
      revision = (await workspace.capabilities.createDirectory({ path }, workspace.context)).revision;
    } else {
      const content = typeof input.content === 'string' ? input.content : '';
      const result = await workspace.capabilities.writeText({ path, content }, workspace.context);
      revision = result.revision;
      size = result.bytesWritten;
    }
    const entry = portableEntry({ name: posix.basename(path), path, kind, revision, size, mediaType: kind === 'file' ? mediaTypeForPath(path) : undefined }, project.projectId, session.sessionId);
    return mutation('created', entry);
  }

  async #renameWorkspace(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ): Promise<PortableWorkspaceMutationResult> {
    const path = requiredString(input.path, 'path');
    const name = requiredString(input.name, 'name');
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw invalid('name must be one path segment');
    return this.#moveWorkspace(envelope, actor, { ...input, path, destination: posix.join(posix.dirname(path), name) }, source, 'renamed');
  }

  async #moveWorkspace(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
    action: 'renamed' | 'moved' = 'moved',
  ): Promise<PortableWorkspaceMutationResult> {
    const { project, session, workspace } = await this.#workspace(envelope, actor, source);
    const path = requiredString(input.path, 'path');
    const destination = requiredString(input.destination, 'destination');
    const expectedRevision = optionalString(input.expectedRevision);
    const current = await this.#requireRevision(workspace, path, expectedRevision);
    const moved = await workspace.capabilities.movePath({ path, destination, expectedRevision }, workspace.context);
    const entry = portableEntry({
      name: posix.basename(destination),
      path: moved.path,
      kind: current.kind,
      size: current.size,
      mediaType: current.mediaType,
      modifiedAt: current.modifiedAt,
      revision: moved.revision,
    }, project.projectId, session.sessionId);
    return mutation(action, entry);
  }

  async #trashWorkspace(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ): Promise<PortableWorkspaceMutationResult> {
    const { project, session, workspace } = await this.#workspace(envelope, actor, source);
    const path = requiredString(input.path, 'path');
    const expectedRevision = optionalString(input.expectedRevision);
    const current = await this.#requireRevision(workspace, path, expectedRevision);
    const trashed = await workspace.capabilities.trashPath({ path, expectedRevision }, workspace.context);
    return {
      schemaVersion: WORKBENCH_SCHEMA_VERSION,
      action: 'trashed',
      entry: portableEntry({ ...current, name: posix.basename(path), path }, project.projectId, session.sessionId),
      resource: { type: 'workspace-trash', id: trashed.trashId, attributes: { path } },
      recovery: { action: 'restore-from-trash', message: 'Restore the item from recoverable workspace trash.' },
    };
  }

  async #uploadWorkspace(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ): Promise<PortableWorkspaceMutationResult> {
    const path = requiredString(input.path, 'path');
    const mediaType = requiredString(input.mediaType, 'mediaType');
    const contentBase64 = requiredBase64(input.contentBase64, 'Workspace upload');
    const content = decodeBase64(contentBase64, 'Workspace upload', MAX_WORKSPACE_TRANSFER_BYTES);
    const { project, session, workspace } = await this.#workspace(envelope, actor, source);
    let result: { bytesWritten: number; revision?: string };
    if (isTextMedia(mediaType)) {
      result = await workspace.capabilities.writeText({ path, content: content.toString('utf8') }, workspace.context);
    } else {
      result = await workspace.capabilities.writeArtifact({ path, mediaType, contentBase64 }, workspace.context);
    }
    const entry = portableEntry({ name: posix.basename(path), path, kind: 'file', size: result.bytesWritten, revision: result.revision, mediaType }, project.projectId, session.sessionId);
    return mutation('uploaded', entry);
  }

  async #saveWorkspace(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ): Promise<PortableWorkspaceMutationResult> {
    const path = requiredString(input.path, 'path');
    const expectedRevision = requiredString(input.expectedRevision, 'expectedRevision');
    if (typeof input.content !== 'string') throw invalid('Text content is required');
    const bytes = Buffer.from(input.content, 'utf8');
    if (bytes.byteLength > MAX_WORKSPACE_TRANSFER_BYTES || bytes.toString('utf8') !== input.content
      || /[\u0000-\u0008\u000b\u000e-\u001f]/.test(input.content)) throw invalid('Only complete UTF-8 text within the transfer limit can be saved');
    const { project, session, workspace } = await this.#workspace(envelope, actor, source);
    const mediaType = mediaTypeForPath(path);
    const current = await workspace.capabilities.readArtifact({ path, maxBytes: MAX_WORKSPACE_TRANSFER_BYTES }, workspace.context)
      .catch(cause => { throw new WorkbenchDomainError('workspace_provider_error', 'Workspace text could not be read for editing.', { cause }); });
    const original = current.encoding === 'base64' ? decodeBase64(current.content, 'Workspace edit', MAX_WORKSPACE_TRANSFER_BYTES) : Buffer.from(current.content);
    if (!current.revision || current.truncated || original.byteLength > MAX_WORKSPACE_TRANSFER_BYTES || (current.size !== undefined && current.size !== original.byteLength)
      || !Buffer.from(original.toString('utf8')).equals(original)
      || /[\u0000-\u0008\u000b\u000e-\u001f]/.test(original.toString('utf8'))) throw invalid('Binary or incomplete files cannot be edited as text');
    let result: { bytesWritten: number; revision?: string };
    try {
      result = await workspace.capabilities.writeArtifact({ path, expectedRevision, mediaType, contentBase64: bytes.toString('base64') }, workspace.context);
    } catch (error) {
      // This is a finite adapter for the official Provider's save contract.
      // Never forward arbitrary Error properties or provider messages to HTTP.
      if (error instanceof Error && 'code' in error && 'details' in error && error.details && typeof error.details === 'object') {
        const details = error.details as Record<string, unknown>;
        if (error.code === 'revision_conflict' && details.path === path && details.expectedRevision === expectedRevision && typeof details.currentRevision === 'string') {
          throw new WorkbenchDomainError('revision_conflict', 'The file changed. Read the current version before saving again.', {
            details: { path, expectedRevision, currentRevision: details.currentRevision },
          });
        }
        if (error.code === 'workspace_save_committed_unconfirmed' && details.committed === true) {
          throw new WorkbenchDomainError('workspace_save_committed_unconfirmed', 'The file was saved but confirmation failed. Read it back before deciding what to do next.', {
            retryable: false, details: { committed: true },
          });
        }
      }
      throw new WorkbenchDomainError('workspace_provider_error', 'Save outcome could not be confirmed. Read the file before deciding what to do next.', { cause: error });
    }
    if (!result.revision || result.bytesWritten !== bytes.byteLength) {
      throw new WorkbenchDomainError('workspace_save_committed_unconfirmed', 'Save confirmation is incomplete. Read the file before retrying.', { retryable: false, details: { committed: true } });
    }
    return mutation('saved', portableEntry({ name: posix.basename(path), path, kind: 'file', size: result.bytesWritten, revision: result.revision, mediaType }, project.projectId, session.sessionId));
  }

  async #createArtifact(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
  ) {
    const session = await this.#products.getSession(scopeId(envelope.scopes, 'session'), actor);
    const project = await this.#products.getProject(scopeId(envelope.scopes, 'project'), actor);
    assertSessionProject(session, project);
    this.#assertProfile(session.profileId);
    const source = recordSource(input.source, project.projectId, session.sessionId);
    const artifact = await this.#artifacts.create({
      actor,
      artifactId: this.#createId(),
      projectId: project.projectId,
      sessionId: session.sessionId,
      profileId: session.profileId,
      name: requiredString(input.name, 'name'),
      mediaType: requiredString(input.mediaType, 'mediaType'),
      contentBase64: requiredString(input.contentBase64, 'contentBase64'),
      source,
      now: this.#now(),
    });
    return { artifact, resource: artifactReference(artifact) };
  }

  async #listArtifacts(envelope: PortableQueryEnvelope, actor: PortableActorEnvelope) {
    const session = await this.#products.getSession(scopeId(envelope.scopes, 'session'), actor);
    this.#assertProfile(session.profileId);
    return { artifacts: await this.#artifacts.list(session.sessionId, actor, session.profileId) };
  }

  async #previewArtifact(envelope: PortableQueryEnvelope, actor: PortableActorEnvelope) {
    return this.#artifacts.preview(scopeId(envelope.scopes, 'artifact'), actor, this.#profileId);
  }

  async #downloadArtifact(envelope: PortableQueryEnvelope, actor: PortableActorEnvelope) {
    const record = await this.#artifacts.get(scopeId(envelope.scopes, 'artifact'), actor, this.#profileId);
    return { artifact: record.artifact, contentBase64: record.contentBase64 };
  }

  async #readKnowledge(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    source: WorkbenchAdapterSource,
  ): Promise<PortableProjectKnowledge> {
    const { project, workspace } = await this.#workspace(envelope, actor, source);
    return this.#knowledge.read(project.projectId, workspace);
  }

  async #search(
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: WorkbenchAdapterSource,
  ): Promise<PortableSearchPage> {
    const query = requiredString(input.query, 'query');
    const needle = query.toLowerCase();
    const requested = Array.isArray(input.scopes) ? new Set(input.scopes.filter((value): value is string => typeof value === 'string')) : undefined;
    const allows = (scope: string) => !requested || requested.size === 0 || requested.has(scope);
    const projectFilter = optionalString(input.projectId);
    const sessionFilter = optionalString(input.sessionId);
    const limit = boundedLimit(input.limit, 50, MAX_SEARCH_RESULTS);
    const offset = cursorOffset(optionalString(input.cursor));
    const results: PortableSearchResult[] = [];
    const projects = (await this.#products.listProjects(actor, this.#profileId)).filter((project) => !projectFilter || project.projectId === projectFilter);
    for (const project of projects) {
      if (allows('projects') && project.title.toLowerCase().includes(needle)) {
        results.push(searchResult('project', `project:${project.projectId}`, project.title, project.title, { kind: 'project', projectId: project.projectId }));
      }
      const sessions = (await this.#products.listSessions(project.projectId, actor)).filter((session) => !sessionFilter || session.sessionId === sessionFilter);
      for (const session of sessions) {
        const archived = session.state === 'archived';
        if (allows('sessions') && session.title.toLowerCase().includes(needle)) {
          results.push(searchResult('session', `session:${session.sessionId}`, session.title, session.title, { kind: 'session', projectId: project.projectId, sessionId: session.sessionId, archived }));
        }
        if (allows('messages') || allows('tool-results')) {
          for (const envelope of await this.#readSessionEvents(session)) {
            const event = envelope.event;
            const message = event.type === 'user_message' || event.type === 'text' ? (event.type === 'user_message' ? event.message : event.content) : undefined;
            if (message && allows('messages') && message.toLowerCase().includes(needle)) {
              results.push(searchResult('message', `message:${session.sessionId}:${envelope.sequence}`, session.title, snippet(message, query), {
                kind: 'session-activity', projectId: project.projectId, sessionId: session.sessionId, sequence: envelope.sequence, archived,
              }, { projectId: project.projectId, sessionId: envelope.sessionId, turnId: String(envelope.runId) }));
            }
            if (event.type === 'tool_result' && allows('tool-results')) {
              const text = safeEventText(event.result);
              if (text.toLowerCase().includes(needle)) {
                results.push(searchResult('tool-result', `tool:${session.sessionId}:${envelope.sequence}`, `Tool result in ${session.title}`, snippet(text, query), {
                  kind: 'session-activity', projectId: project.projectId, sessionId: session.sessionId, sequence: envelope.sequence, archived,
                }, { projectId: project.projectId, sessionId: envelope.sessionId, turnId: String(envelope.runId), producingActionId: event.toolCallId }));
              }
            }
          }
        }
      }
      const workspaceSession = sessions[0];
      if (workspaceSession && (allows('files') || allows('knowledge'))) {
        try {
          const workspace = await this.#resolveWorkspace({ project, session: workspaceSession, actor, commandId: `search:${crypto.randomUUID()}`, source });
          if (allows('files')) {
            const search = await workspace.capabilities.search({ pattern: query, limit: MAX_SEARCH_RESULTS }, workspace.context);
            for (const match of search.matches) {
              results.push(searchResult('file', `file:${project.projectId}:${match.path}:${match.line ?? 0}`, match.path, snippet(match.text ?? match.path, query), {
                kind: 'file', projectId: project.projectId, sessionId: workspaceSession.sessionId, path: match.path, line: match.line,
              }, { projectId: project.projectId, sessionId: workspaceSession.sessionId }));
            }
          }
          if (allows('knowledge')) {
            const knowledge = await this.#knowledge.read(project.projectId, workspace);
            for (const section of knowledge.sections) {
              if (!section.content.toLowerCase().includes(needle) && !section.title.toLowerCase().includes(needle)) continue;
              results.push(searchResult('knowledge', `knowledge:${project.projectId}:${section.id}`, section.title, snippet(section.content, query), {
                kind: 'knowledge', projectId: project.projectId, sectionId: section.id,
              }, { projectId: project.projectId }));
            }
          }
        } catch {
          // One unavailable Project workspace does not discard other authorized search results.
        }
      }
    }
    if (allows('artifacts')) {
      for (const record of await this.#artifacts.search(actor, this.#profileId ?? projects[0]?.profileId ?? '', query)) {
        if (projectFilter && record.artifact.projectId !== projectFilter) continue;
        if (sessionFilter && record.artifact.sessionId !== sessionFilter) continue;
        const text = record.artifact.name.toLowerCase().includes(needle)
          ? record.artifact.name
          : Buffer.from(record.contentBase64, 'base64').toString('utf8');
        results.push(searchResult('artifact', `artifact:${record.artifact.artifactId}`, record.artifact.name, snippet(text, query), {
          kind: 'artifact', projectId: record.artifact.projectId, sessionId: record.artifact.sessionId, artifactId: record.artifact.artifactId,
        }, record.artifact.source));
      }
    }
    const deduped = [...new Map(results.map((result) => [result.id, result])).values()]
      .sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
    const page = deduped.slice(offset, offset + limit);
    return {
      schemaVersion: WORKBENCH_SCHEMA_VERSION,
      query,
      results: page,
      ...(offset + limit < deduped.length ? { nextCursor: String(offset + limit) } : {}),
    };
  }

  async #requireRevision(workspace: ResolvedWorkbenchWorkspace, path: string, expected?: string) {
    const current = await workspace.capabilities.inspectPath({ path }, workspace.context);
    if (expected !== undefined && current.revision !== expected) {
      throw new WorkbenchDomainError('revision_conflict', 'Workspace entry changed; refresh and retry', {
        details: { path, expectedRevision: expected, currentRevision: current.revision },
      });
    }
    return current;
  }

  #assertProfile(profileId: string): void {
    if (this.#profileId && profileId !== this.#profileId) {
      throw new WorkbenchDomainError('permission_denied', 'Resource is outside the current Server profile');
    }
  }
}

export class WorkbenchAgentAdapter {
  readonly #service: WorkbenchDomainService;
  readonly #actor: PortableActorEnvelope;

  constructor(service: WorkbenchDomainService, actor: PortableActorEnvelope) {
    this.#service = service;
    this.#actor = structuredClone(actor);
  }

  executeQuery<T = any>(envelope: PortableQueryEnvelope): Promise<T> {
    return this.#service.executeQuery(envelope, this.#actor, 'agent-tool');
  }

  executeCommand<T = any>(envelope: PortableCommandEnvelope): Promise<T> {
    return this.#service.executeCommand(envelope, this.#actor, 'agent-tool');
  }
}

function mutation(action: PortableWorkspaceMutationResult['action'], entry: PortableWorkspaceEntry): PortableWorkspaceMutationResult {
  return {
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    action,
    entry,
    resource: { type: entry.kind === 'directory' ? 'workspace-directory' : 'workspace-file', id: entry.path, revision: entry.revision },
  };
}

function portableEntry(
  entry: { name: string; path: string; kind: PortableWorkspaceEntry['kind']; size?: number; revision?: string; mediaType?: string; modifiedAt?: number },
  projectId: string,
  sessionId?: string,
): PortableWorkspaceEntry {
  return {
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    name: entry.name,
    path: entry.path,
    kind: entry.kind,
    ...(entry.size === undefined ? {} : { size: entry.size }),
    ...(entry.revision === undefined ? {} : { revision: entry.revision }),
    ...(entry.mediaType === undefined ? {} : { mediaType: entry.mediaType }),
    ...(entry.modifiedAt === undefined ? {} : { modifiedAt: entry.modifiedAt }),
    source: { projectId, ...(sessionId ? { sessionId } : {}) },
    trust: 'untrusted',
  };
}

function artifactReference(artifact: PortableArtifact): PortableResourceReference {
  return { type: 'artifact', id: artifact.artifactId, revision: String(artifact.revision), attributes: { projectId: artifact.projectId, sessionId: artifact.sessionId } };
}

function searchResult(
  kind: PortableSearchResult['kind'],
  id: string,
  title: string,
  value: string,
  anchor: PortableSearchResult['anchor'],
  source?: PortableSourceReference,
): PortableSearchResult {
  return {
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    id,
    kind,
    title,
    snippet: value.slice(0, MAX_SEARCH_SNIPPET),
    anchor,
    ...(source ? { source } : {}),
    trust: 'untrusted',
  };
}

function snippet(value: string, query: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  const index = normalized.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return normalized.slice(0, MAX_SEARCH_SNIPPET);
  return normalized.slice(Math.max(0, index - 80), index + query.length + 120).slice(0, MAX_SEARCH_SNIPPET);
}

function safeEventText(value: unknown): string {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function scopeId(scopes: PortableResourceReference[], type: string): string {
  const scope = scopes.find((candidate) => candidate.type === type);
  if (!scope?.id) throw invalid(`${type} scope is required`);
  return scope.id;
}

function assertActor(principalId: string, actor: PortableActorEnvelope): void {
  if (!actor.authenticated || actor.principalId !== principalId) {
    throw new WorkbenchDomainError('permission_denied', 'Authenticated actor does not match the command principal');
  }
}

function assertWorkbenchCapability(actor: PortableActorEnvelope, capability: string, message: string): void {
  if (!actorHasCapabilities(actor, [capability])) {
    throw new WorkbenchDomainError('permission_denied', message, { details: { capability } });
  }
}

function workbenchCommandDescriptor(useCaseId: string) {
  const descriptor = WORKBENCH_COMMAND_DESCRIPTORS[useCaseId as WorkbenchCommandUseCaseId];
  if (!descriptor) throw invalid(`Unsupported Workbench command: ${useCaseId}`);
  return descriptor;
}

function assertWorkbenchAdmission(decision: ActionAdmissionDecision): void {
  if (decision.kind === 'direct') return;
  if (decision.kind === 'proposal-required') {
    throw new WorkbenchDomainError('action_proposal_required', decision.reason, {
      details: { decision: decision.kind },
    });
  }
  throw new WorkbenchDomainError('action_admission_denied', decision.reason, {
    details: {
      decision: decision.kind,
      ...(decision.kind === 'denied' ? { admissionCode: decision.code } : {}),
    },
  });
}

function assertSessionProject(session: PortableProjectSession, project: PortableProject): void {
  if (session.projectId !== project.projectId || session.profileId !== project.profileId) {
    throw new WorkbenchDomainError('permission_denied', 'Session and Project scopes do not match');
  }
}

function recordInput(input: PortableJsonValue, useCaseId: string): Record<string, PortableJsonValue> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid(`${useCaseId} requires an object input`);
  return input as Record<string, PortableJsonValue>;
}

function recordSource(value: PortableJsonValue | undefined, projectId: string, sessionId: string): PortableSourceReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('source must be an object');
  const source = value as Record<string, PortableJsonValue>;
  if (source.projectId !== projectId || source.sessionId !== sessionId) throw invalid('source Project and Session must match the command scopes');
  return {
    projectId,
    sessionId,
    ...(typeof source.turnId === 'string' ? { turnId: source.turnId } : {}),
    ...(typeof source.producingActionId === 'string' ? { producingActionId: source.producingActionId } : {}),
  };
}

function requiredString(value: PortableJsonValue | undefined, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${field} must be non-empty`);
  return value.trim();
}

function optionalString(value: PortableJsonValue | undefined): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function requiredBase64(value: PortableJsonValue | undefined, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw invalid(`${label} contentBase64 is required`);
  return value;
}

function strictBase64ByteLength(value: string, label: string, maximumBytes: number): number {
  const maximumEncodedLength = Math.ceil(maximumBytes / 3) * 4;
  if (value.length > maximumEncodedLength) throw invalid(`${label} exceeds the ${maximumBytes} byte limit`);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw invalid(`${label} contentBase64 is invalid`);
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const bytes = (value.length / 4) * 3 - padding;
  if (bytes > maximumBytes) throw invalid(`${label} exceeds the ${maximumBytes} byte limit`);
  return bytes;
}

function decodeBase64(value: string, label: string, maximumBytes: number): Buffer {
  strictBase64ByteLength(value, label, maximumBytes);
  return Buffer.from(value, 'base64');
}

function truncateUtf8(value: string, maximumBytes: number): { content: string; truncated: boolean } {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= maximumBytes) return { content: value, truncated: false };
  return { content: bytes.subarray(0, maximumBytes).toString('utf8'), truncated: true };
}

function boundedLimit(value: PortableJsonValue | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw invalid('limit must be positive');
  return Math.min(maximum, Math.floor(value));
}

function cursorOffset(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw invalid('cursor is invalid');
  return parsed;
}

function isTextMedia(mediaType: string): boolean {
  const value = mediaType.toLowerCase().split(';', 1)[0]!.trim();
  return value.startsWith('text/') || value === 'application/json' || value.endsWith('+json') || value === 'application/xml';
}

function invalid(message: string): WorkbenchDomainError {
  return new WorkbenchDomainError('invalid_request', message);
}
