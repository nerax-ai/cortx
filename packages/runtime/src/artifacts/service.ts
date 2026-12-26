import {
  WORKBENCH_SCHEMA_VERSION,
  type PortableActorEnvelope,
  type PortableArtifact,
  type PortableArtifactPreview,
  type PortableSourceReference,
} from '@cortx-ai/sdk';
import { SessionCommandQueue } from '../runs/session-command-queue.js';
import { WorkbenchDomainError } from '../workbench/errors.js';
import { ACTIVE_ARTIFACT_CSP, rendererForMediaType, sanitizeActiveArtifact } from '../workbench/renderers.js';
import type { ArtifactRecord, ArtifactRepository, ArtifactStoreSnapshot } from './repository.js';

const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
const LARGE_OUTPUT_INLINE_LIMIT = 32 * 1024;

export interface CreateArtifactInput {
  actor: PortableActorEnvelope;
  artifactId: string;
  projectId: string;
  sessionId: string;
  profileId: string;
  name: string;
  mediaType: string;
  contentBase64: string;
  source: PortableSourceReference;
  now: number;
}

export class ArtifactService {
  readonly #repository: ArtifactRepository;
  readonly #queue = new SessionCommandQueue();

  constructor(repository: ArtifactRepository) {
    this.#repository = repository;
  }

  create(input: CreateArtifactInput): Promise<PortableArtifact> {
    return this.#queue.runInternal('artifacts', async () => {
      const content = decodeBase64(input.contentBase64);
      if (content.byteLength > MAX_ARTIFACT_BYTES) {
        throw new WorkbenchDomainError('invalid_request', `Artifact exceeds the ${MAX_ARTIFACT_BYTES} byte limit`);
      }
      const snapshot = await this.#repository.load();
      const artifact: PortableArtifact = {
        schemaVersion: WORKBENCH_SCHEMA_VERSION,
        artifactId: input.artifactId,
        projectId: input.projectId,
        sessionId: input.sessionId,
        name: requiredText(input.name, 'Artifact name'),
        mediaType: requiredText(input.mediaType, 'Artifact mediaType'),
        size: content.byteLength,
        revision: 1,
        state: 'available',
        createdAt: input.now,
        updatedAt: input.now,
        source: normalizeSource(input.source, input.projectId, input.sessionId),
        renderer: rendererForMediaType(input.mediaType),
        trust: 'untrusted',
      };
      const next = withArtifact(snapshot, {
        artifact,
        ownerPrincipalId: input.actor.principalId,
        profileId: input.profileId,
        contentBase64: input.contentBase64,
      });
      if (!(await this.#repository.compareAndSwap(snapshot.generation, next))) {
        throw new WorkbenchDomainError('revision_conflict', 'Artifact catalog changed; refresh and retry');
      }
      return structuredClone(artifact);
    });
  }

  async list(sessionId: string, actor: PortableActorEnvelope, profileId: string): Promise<PortableArtifact[]> {
    return (await this.#repository.load()).artifacts
      .filter((record) => record.artifact.sessionId === sessionId && visible(record, actor, profileId) && record.artifact.state === 'available')
      .map((record) => structuredClone(record.artifact));
  }

  async get(artifactId: string, actor: PortableActorEnvelope, profileId?: string): Promise<ArtifactRecord> {
    const record = (await this.#repository.load()).artifacts.find((candidate) => candidate.artifact.artifactId === artifactId);
    if (!record) throw new WorkbenchDomainError('artifact_not_found', 'Artifact not found');
    if (record.ownerPrincipalId !== actor.principalId || (profileId && record.profileId !== profileId)) {
      throw new WorkbenchDomainError('permission_denied', 'Artifact is outside the current principal or Server profile');
    }
    return structuredClone(record);
  }

  async preview(artifactId: string, actor: PortableActorEnvelope, profileId?: string): Promise<PortableArtifactPreview> {
    const record = await this.get(artifactId, actor, profileId);
    const bytes = decodeBase64(record.contentBase64);
    const renderer = record.artifact.renderer;
    const text = renderer.kind === 'text' || renderer.kind === 'markdown' || renderer.kind === 'structured' || renderer.kind === 'active'
      ? bytes.toString('utf8')
      : undefined;
    const content = renderer.kind === 'active' && text !== undefined
      ? sanitizeActiveArtifact(text, record.artifact.mediaType)
      : text;
    return {
      schemaVersion: WORKBENCH_SCHEMA_VERSION,
      artifact: record.artifact,
      ...(content === undefined ? { contentBase64: record.contentBase64 } : { content }),
      csp: ACTIVE_ARTIFACT_CSP,
      sandbox: { credentialless: true, allowScripts: false, allowSameOrigin: false },
    };
  }

  async search(actor: PortableActorEnvelope, profileId: string, query: string): Promise<ArtifactRecord[]> {
    const needle = query.toLowerCase();
    return (await this.#repository.load()).artifacts.filter((record) => {
      if (!visible(record, actor, profileId) || record.artifact.state !== 'available') return false;
      if (record.artifact.name.toLowerCase().includes(needle)) return true;
      if (record.artifact.renderer.kind === 'binary' || record.artifact.renderer.kind === 'image' || record.artifact.renderer.kind === 'media') return false;
      return decodeBase64(record.contentBase64).toString('utf8').toLowerCase().includes(needle);
    }).map((record) => structuredClone(record));
  }

  inlineOrReference(content: string): { inline?: string; needsArtifact: boolean } {
    return Buffer.byteLength(content) <= LARGE_OUTPUT_INLINE_LIMIT
      ? { inline: content, needsArtifact: false }
      : { needsArtifact: true };
  }
}

function withArtifact(snapshot: ArtifactStoreSnapshot, record: ArtifactRecord): ArtifactStoreSnapshot {
  return {
    schemaVersion: snapshot.schemaVersion,
    generation: snapshot.generation + 1,
    artifacts: [...snapshot.artifacts, structuredClone(record)],
  };
}

function visible(record: ArtifactRecord, actor: PortableActorEnvelope, profileId: string): boolean {
  return record.ownerPrincipalId === actor.principalId && record.profileId === profileId;
}

function decodeBase64(value: string): Buffer {
  if (!value || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) {
    throw new WorkbenchDomainError('invalid_request', 'Artifact contentBase64 is invalid');
  }
  return Buffer.from(value, 'base64');
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new WorkbenchDomainError('invalid_request', `${label} is required`);
  return normalized;
}

function normalizeSource(source: PortableSourceReference, projectId: string, sessionId: string): PortableSourceReference {
  if (source.projectId !== projectId || source.sessionId !== sessionId) {
    throw new WorkbenchDomainError('invalid_request', 'Artifact source must match its Project and Session');
  }
  return structuredClone(source);
}
