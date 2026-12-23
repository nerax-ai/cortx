import type { PortableJsonValue, PortableResourceReference } from './envelopes/common.js';

export const WORKBENCH_SCHEMA_VERSION = 1 as const;

export interface PortableSourceReference {
  projectId: string;
  sessionId?: string;
  turnId?: string;
  producingActionId?: string;
}

export interface PortableWorkspaceEntry {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  name: string;
  path: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size?: number;
  revision?: string;
  mediaType?: string;
  modifiedAt?: number;
  source: PortableSourceReference;
  trust: 'untrusted';
}

export interface PortableWorkspacePage {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  path: string;
  entries: PortableWorkspaceEntry[];
  nextCursor?: string;
  selection?: { path: string; revision?: string; state: 'preserved' | 'changed' | 'missing' };
}

export type PortableRendererDescriptor =
  | { kind: 'text'; trust: 'untrusted'; lineNavigation: true }
  | { kind: 'markdown'; trust: 'untrusted'; sanitized: true; lineNavigation: true }
  | { kind: 'structured'; trust: 'untrusted'; sanitized: true }
  | { kind: 'image'; trust: 'untrusted'; sandbox: 'credentialless' }
  | { kind: 'media'; trust: 'untrusted'; sandbox: 'credentialless' }
  | { kind: 'binary'; trust: 'untrusted' }
  | { kind: 'active'; trust: 'untrusted'; sandbox: 'credentialless'; sanitized: true };

export interface PortableWorkspacePreview {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  path: string;
  mediaType: string;
  size: number;
  revision?: string;
  renderer: PortableRendererDescriptor;
  content?: PortableJsonValue;
  contentBase64?: string;
  lineCount?: number;
  truncated: boolean;
  source: PortableSourceReference;
}

export interface PortableArtifact {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  artifactId: string;
  projectId: string;
  sessionId: string;
  name: string;
  mediaType: string;
  size: number;
  revision: number;
  state: 'available' | 'trashed';
  createdAt: number;
  updatedAt: number;
  source: PortableSourceReference;
  renderer: PortableRendererDescriptor;
  trust: 'untrusted';
}

export interface PortableArtifactPreview {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  artifact: PortableArtifact;
  content?: string;
  contentBase64?: string;
  csp: string;
  sandbox: { credentialless: true; allowScripts: false; allowSameOrigin: false };
}

export type PortableKnowledgeSectionKind =
  | 'instructions'
  | 'repository-summary'
  | 'environment'
  | 'common-commands'
  | 'wiki';

export interface PortableKnowledgeSection {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  id: string;
  kind: PortableKnowledgeSectionKind;
  title: string;
  content: string;
  sourcePaths: string[];
  trust: 'untrusted';
}

export interface PortableProjectKnowledge {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  projectId: string;
  generatedAt: number;
  sections: PortableKnowledgeSection[];
}

export type PortableSearchResultKind = 'project' | 'session' | 'message' | 'tool-result' | 'file' | 'artifact' | 'knowledge';

export type PortableSearchAnchor =
  | { kind: 'project'; projectId: string }
  | { kind: 'session'; projectId: string; sessionId: string; archived: boolean }
  | { kind: 'session-activity'; projectId: string; sessionId: string; sequence: number; archived: boolean }
  | { kind: 'file'; projectId: string; sessionId?: string; path: string; line?: number }
  | { kind: 'artifact'; projectId: string; sessionId: string; artifactId: string }
  | { kind: 'knowledge'; projectId: string; sectionId: string };

export interface PortableSearchResult {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  id: string;
  kind: PortableSearchResultKind;
  title: string;
  snippet: string;
  anchor: PortableSearchAnchor;
  source?: PortableSourceReference;
  trust: 'untrusted';
}

export interface PortableSearchPage {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  query: string;
  results: PortableSearchResult[];
  nextCursor?: string;
}

export interface PortableWorkspaceMutationResult {
  schemaVersion: typeof WORKBENCH_SCHEMA_VERSION;
  action: 'created' | 'renamed' | 'moved' | 'uploaded' | 'saved' | 'trashed';
  entry?: PortableWorkspaceEntry;
  resource: PortableResourceReference;
  recovery?: { action: string; message: string };
}
