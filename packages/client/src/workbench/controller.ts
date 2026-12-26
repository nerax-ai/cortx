import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorReference,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableJsonValue,
  type PortableQueryEnvelope,
  type PortableResourceReference,
} from '@cortx-ai/sdk/envelopes';
import type {
  PortableArtifact,
  PortableArtifactPreview,
  PortableProjectKnowledge,
  PortableSearchPage,
  PortableSourceReference,
  PortableWorkspaceMutationResult,
  PortableWorkspacePage,
  PortableWorkspacePreview,
} from '@cortx-ai/sdk';
import type { PortableTransport } from '../transport/index.js';
import { immutable } from '../shared/immutable.js';

export type WorkbenchControllerPhase = 'idle' | 'loading' | 'ready' | 'failed' | 'closed';

export interface WorkbenchControllerSnapshot {
  revision: number;
  phase: WorkbenchControllerPhase;
  error: PortableErrorEnvelope | null;
  files: PortableWorkspacePage | null;
  preview: PortableWorkspacePreview | null;
  download: WorkbenchDownload | null;
  artifacts: readonly PortableArtifact[];
  artifactPreview: PortableArtifactPreview | null;
  knowledge: PortableProjectKnowledge | null;
  search: PortableSearchPage | null;
}

export interface WorkbenchDownload {
  path?: string;
  artifact?: PortableArtifact;
  mediaType?: string;
  size?: number;
  revision?: string;
  contentBase64: string;
  trust?: 'untrusted';
}

export interface WorkbenchControllerOptions {
  transport: PortableTransport;
  actor: PortableActorReference;
  runtimeIncarnation: string;
  createCommandId?: () => string;
  createQueryId?: () => string;
}

interface ProjectSessionScope { projectId: string; sessionId: string }
interface FilePathInput extends ProjectSessionScope { path: string }
interface RevisionedFileInput extends FilePathInput { expectedRevision?: string }

export class WorkbenchControllerError extends Error {
  readonly error: PortableErrorEnvelope;
  readonly code: string;
  readonly retryable: boolean;

  constructor(error: PortableErrorEnvelope) {
    super(error.message);
    this.name = 'WorkbenchControllerError';
    this.error = immutable(error);
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export class WorkbenchController {
  readonly #transport: PortableTransport;
  readonly #actor: PortableActorReference;
  readonly #runtimeIncarnation: string;
  readonly #createCommandId: () => string;
  readonly #createQueryId: () => string;
  readonly #listeners = new Set<() => void>();
  #snapshot: WorkbenchControllerSnapshot;
  #closed = false;
  #workspace?: string;
  #workspaceGeneration = 0;
  #listGeneration = 0;
  #previewGeneration = 0;

  constructor(options: WorkbenchControllerOptions) {
    this.#transport = options.transport;
    this.#actor = immutable(options.actor);
    this.#runtimeIncarnation = required(options.runtimeIncarnation, 'runtimeIncarnation');
    this.#createCommandId = options.createCommandId ?? (() => crypto.randomUUID());
    this.#createQueryId = options.createQueryId ?? (() => crypto.randomUUID());
    this.#snapshot = snapshot({
      revision: 0,
      phase: 'idle',
      error: null,
      files: null,
      preview: null,
      download: null,
      artifacts: [],
      artifactPreview: null,
      knowledge: null,
      search: null,
    });
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = () => this.#snapshot;

  /** Selection owns publication only; it never cancels a server-side mutation. */
  selectWorkspace(scope: ProjectSessionScope | null): void {
    const key = scope ? JSON.stringify([scope.projectId, scope.sessionId]) : undefined;
    if (this.#closed || this.#workspace === key) return;
    this.#workspace = key;
    this.#workspaceGeneration++;
    this.#patch({ files: null, preview: null, download: null, error: null, phase: 'idle' });
  }

  #filePublication(scope: ProjectSessionScope, publish = true, select = false): () => boolean {
    if (publish && select) this.selectWorkspace(scope);
    const generation = this.#workspaceGeneration;
    const key = JSON.stringify([scope.projectId, scope.sessionId]);
    return () => publish && !this.#closed && generation === this.#workspaceGeneration
      && (this.#workspace === undefined || this.#workspace === key);
  }

  async listFiles(input: ProjectSessionScope & { path?: string; cursor?: string; limit?: number; selectedPath?: string; append?: boolean }, options: { publish?: boolean } = {}) {
    const owns = this.#filePublication(input, options.publish !== false, true);
    const generation = options.publish === false ? this.#listGeneration : ++this.#listGeneration;
    const publish = () => owns() && generation === this.#listGeneration;
    return this.#run(async () => {
      const page = await this.#query<PortableWorkspacePage>('uc.workspace.list', projectSessionScopes(input), compact({
        path: input.path ?? '', cursor: input.cursor, limit: input.limit, selectedPath: input.selectedPath,
      }));
      const files = input.append && this.#snapshot.files?.path === page.path
        ? { ...page, entries: [...this.#snapshot.files.entries, ...page.entries] }
        : page;
      if (publish()) this.#patch({ files });
      return immutable(page);
    }, publish);
  }

  async previewFile(input: FilePathInput) {
    const owns = this.#filePublication(input, true, true);
    const generation = ++this.#previewGeneration;
    const publish = () => owns() && generation === this.#previewGeneration;
    return this.#run(async () => {
      const preview = await this.#query<PortableWorkspacePreview>('uc.workspace.preview', projectSessionScopes(input), { path: input.path });
      if (publish()) this.#patch({ preview });
      return immutable(preview);
    }, publish);
  }

  createFile(input: ProjectSessionScope & { path: string; kind: 'file' | 'directory'; content?: string }, options: { publish?: boolean } = {}) {
    return this.#workspaceCommand('uc.workspace.create', input, compact({ path: input.path, kind: input.kind, content: input.content }), options.publish);
  }

  renameFile(input: RevisionedFileInput & { name: string }) {
    return this.#workspaceCommand('uc.workspace.rename', input, compact({ path: input.path, name: input.name, expectedRevision: input.expectedRevision }));
  }

  moveFile(input: RevisionedFileInput & { destination: string }) {
    return this.#workspaceCommand('uc.workspace.move', input, compact({ path: input.path, destination: input.destination, expectedRevision: input.expectedRevision }));
  }

  uploadFile(input: ProjectSessionScope & { path: string; mediaType: string; contentBase64: string }, options: { publish?: boolean } = {}) {
    return this.#workspaceCommand('uc.workspace.upload', input, { path: input.path, mediaType: input.mediaType, contentBase64: input.contentBase64 }, options.publish);
  }

  trashFile(input: RevisionedFileInput) {
    return this.#workspaceCommand('uc.workspace.trash', input, compact({ path: input.path, expectedRevision: input.expectedRevision }));
  }

  saveFile(input: FilePathInput & { expectedRevision: string; content: string }, options: { publish?: boolean } = {}) {
    return this.#workspaceCommand('uc.workspace.save', input, { path: input.path, expectedRevision: input.expectedRevision, content: input.content }, options.publish);
  }

  async downloadFile(input: FilePathInput, options: { publish?: boolean } = {}) {
    const publish = this.#filePublication(input, options.publish !== false);
    return this.#run(async () => {
      const download = await this.#query<WorkbenchDownload>('uc.workspace.download', projectSessionScopes(input), { path: input.path });
      if (publish()) this.#patch({ download });
      return immutable(download);
    }, publish);
  }

  async listArtifacts(input: { sessionId: string }) {
    return this.#run(async () => {
      const result = await this.#query<{ artifacts: PortableArtifact[] }>('uc.artifact.list', [resource('session', input.sessionId)], {});
      this.#patch({ artifacts: result.artifacts });
      return immutable(result.artifacts);
    });
  }

  async createArtifact(input: ProjectSessionScope & {
    name: string;
    mediaType: string;
    contentBase64: string;
    source: PortableSourceReference;
  }) {
    return this.#run(async () => {
      const result = await this.#command<{ artifact: PortableArtifact; resource: PortableResourceReference }>(
        'uc.artifact.create', projectSessionScopes(input), { name: input.name, mediaType: input.mediaType, contentBase64: input.contentBase64, source: input.source as never },
      );
      this.#patch({ artifacts: upsertArtifact(this.#snapshot.artifacts, result.artifact) });
      return immutable(result);
    });
  }

  async previewArtifact(artifactId: string) {
    return this.#run(async () => {
      const artifactPreview = await this.#query<PortableArtifactPreview>('uc.artifact.preview', [resource('artifact', artifactId)], {});
      this.#patch({ artifactPreview });
      return immutable(artifactPreview);
    });
  }

  async downloadArtifact(artifactId: string) {
    return this.#run(async () => {
      const download = await this.#query<WorkbenchDownload>('uc.artifact.download', [resource('artifact', artifactId)], {});
      this.#patch({ download });
      return immutable(download);
    });
  }

  async readKnowledge(input: ProjectSessionScope) {
    return this.#run(async () => {
      const knowledge = await this.#query<PortableProjectKnowledge>('uc.knowledge.read', projectSessionScopes(input), {});
      this.#patch({ knowledge });
      return immutable(knowledge);
    });
  }

  async search(input: { query: string; projectId?: string; sessionId?: string; scopes?: string[]; cursor?: string; limit?: number }) {
    return this.#run(async () => {
      const search = await this.#query<PortableSearchPage>('uc.search.scoped', [], compact(input));
      const projected = input.cursor && this.#snapshot.search?.query === search.query
        ? { ...search, results: [...this.#snapshot.search.results, ...search.results] }
        : search;
      this.#patch({ search: projected });
      return immutable(search);
    });
  }

  clearError(): void { this.#patch({ phase: 'ready', error: null }); }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#patch({ phase: 'closed' });
    this.#listeners.clear();
  }

  async #workspaceCommand(
    useCaseId: string,
    scope: ProjectSessionScope,
    input: Record<string, PortableJsonValue>,
    publish = true,
  ): Promise<PortableWorkspaceMutationResult> {
    const current = this.#filePublication(scope, publish);
    return this.#run(async () => {
      const result = await this.#command<PortableWorkspaceMutationResult>(useCaseId, projectSessionScopes(scope), input);
      const files = result.entry && this.#snapshot.files
        && result.entry.path.split('/').slice(0, -1).join('/') === this.#snapshot.files.path
        ? { ...this.#snapshot.files, entries: upsertFile(this.#snapshot.files.entries, result.entry, result.action === 'trashed') }
        : this.#snapshot.files;
      if (current()) this.#patch({ files });
      return immutable(result);
    }, current);
  }

  async #run<T>(operation: () => Promise<T>, publish: boolean | (() => boolean) = true): Promise<T> {
    this.#assertOpen();
    const current = () => !this.#closed && (typeof publish === 'function' ? publish() : publish);
    if (current()) this.#patch({ phase: 'loading', error: null });
    try {
      const value = await operation();
      if (current()) this.#patch({ phase: 'ready', error: null });
      return value;
    } catch (error) {
      const normalized = controllerError(error);
      if (current()) this.#patch({ phase: 'failed', error: normalized.error });
      throw normalized;
    }
  }

  async #query<T>(useCaseId: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> {
    const envelope: PortableQueryEnvelope = {
      kind: 'query', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, queryId: this.#createQueryId(),
      useCaseId, actor: this.#actor, scopes, input,
    };
    const result = await this.#transport.query<T>(envelope);
    if (!result.ok) throw new WorkbenchControllerError(result.error);
    return immutable(result.value);
  }

  async #command<T>(useCaseId: string, scopes: PortableResourceReference[], input: Record<string, PortableJsonValue>): Promise<T> {
    const envelope: PortableCommandEnvelope = {
      kind: 'command', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, commandId: this.#createCommandId(),
      useCaseId, actor: this.#actor, scopes,
      expected: { kind: 'runtime-incarnation', value: this.#runtimeIncarnation },
      input,
    };
    const result = await this.#transport.command<T>(envelope);
    if (!result.ok) throw new WorkbenchControllerError(result.error);
    return immutable(result.value);
  }

  #patch(patch: Partial<WorkbenchControllerSnapshot>): void {
    this.#snapshot = snapshot({ ...this.#snapshot, ...patch, revision: this.#snapshot.revision + 1 });
    for (const listener of [...this.#listeners]) listener();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('WorkbenchController is closed');
  }
}

function snapshot(value: WorkbenchControllerSnapshot): WorkbenchControllerSnapshot { return immutable(value); }
function resource(type: string, id: string): PortableResourceReference { return { type, id }; }
function projectSessionScopes(input: ProjectSessionScope) { return [resource('project', input.projectId), resource('session', input.sessionId)]; }

function upsertFile(entries: readonly any[], entry: any, remove: boolean) {
  if (remove) return entries.filter((candidate) => candidate.path !== entry.path);
  return [...entries.filter((candidate) => candidate.path !== entry.path), entry].sort((a, b) => a.path.localeCompare(b.path));
}

function upsertArtifact(artifacts: readonly PortableArtifact[], artifact: PortableArtifact) {
  return [...artifacts.filter((candidate) => candidate.artifactId !== artifact.artifactId), artifact];
}

function compact(value: Record<string, unknown>): Record<string, PortableJsonValue> {
  return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined)) as Record<string, PortableJsonValue>;
}

function controllerError(error: unknown): WorkbenchControllerError {
  if (error instanceof WorkbenchControllerError) return error;
  return new WorkbenchControllerError({
    kind: 'error', protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION, code: 'client_error',
    message: error instanceof Error ? error.message : String(error), retryable: false,
  });
}

function required(value: string, field: string): string {
  if (!value.trim()) throw new Error(`${field} is required`);
  return value.trim();
}
