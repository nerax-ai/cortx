import type { PortableActionProposal } from './envelopes/proposal.js';
import type { PortableResourceReference } from './envelopes/common.js';
import type { PortableSourceReference } from './workbench.js';

export const CHANGES_SCHEMA_VERSION = 1 as const;

export type PortableChangeScope =
  | { kind: 'workspace'; projectId: string }
  | { kind: 'session'; projectId: string; sessionId: string }
  | { kind: 'turn'; projectId: string; sessionId: string; turnId: string };

export interface PortableGitBranchState {
  head?: string;
  oid?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  detached: boolean;
}

export interface PortableGitBranch {
  name: string;
  current: boolean;
  upstream?: string;
}

export interface PortableGitCommit {
  oid: string;
  shortOid: string;
  author: string;
  authoredAt: string;
  subject: string;
}

export type PortableChangeFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted';

export interface PortableDiffLine {
  kind: 'context' | 'add' | 'remove';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface PortableDiffHunk {
  hunkId: string;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: PortableDiffLine[];
  source?: PortableSourceReference;
}

export interface PortableChangedFile {
  path: string;
  oldPath?: string;
  status: PortableChangeFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  binary: boolean;
  hunks: PortableDiffHunk[];
  sources: PortableSourceReference[];
  resource: PortableResourceReference;
  trust: 'untrusted';
}

export interface PortableChangeStats {
  files: number;
  additions: number;
  deletions: number;
  staged: number;
  unstaged: number;
}

export interface PortableWorkspaceBoundarySummary {
  effectiveWorkspace: string;
  deniedPaths: string[];
  permissionBoundary: 'workspace-only';
  gitIsolation: 'restricted-worker';
  recovery?: { action: string; message: string };
}

export interface PortableChangesSnapshot {
  schemaVersion: typeof CHANGES_SCHEMA_VERSION;
  scope: PortableChangeScope;
  revision: string;
  generatedAt: number;
  branch: PortableGitBranchState;
  branches: PortableGitBranch[];
  commits: PortableGitCommit[];
  files: PortableChangedFile[];
  stats: PortableChangeStats;
  workspace: PortableWorkspaceBoundarySummary;
  trust: 'untrusted';
}

export interface PortableGitStatusSummary {
  schemaVersion: typeof CHANGES_SCHEMA_VERSION;
  revision: string;
  branch: PortableGitBranchState;
  entries: Array<{
    path: string;
    oldPath?: string;
    status: PortableChangeFileStatus;
    staged: boolean;
    unstaged: boolean;
  }>;
  workspace: PortableWorkspaceBoundarySummary;
  trust: 'untrusted';
}

export interface PortableGitMutationAudit {
  commandId: string;
  actorId: string;
  principalId: string;
  source: 'web' | 'http' | 'agent-tool' | 'automation';
  executedAt: number;
}

export interface PortableGitMutationResult {
  schemaVersion: typeof CHANGES_SCHEMA_VERSION;
  action: 'stage' | 'commit' | 'publish' | 'discard' | 'reset';
  revision: string;
  head?: string;
  resources: PortableResourceReference[];
  audit: PortableGitMutationAudit;
  provenance: PortableSourceReference;
}

export interface PortableReviewTestEvidence {
  id: string;
  name: string;
  state: 'passed' | 'failed' | 'unknown';
  source: PortableSourceReference;
}

export interface PortableReviewWarning {
  id: string;
  message: string;
  source?: PortableSourceReference;
}

/** Read-only view of the existing authorization binding, not another approval protocol. */
export type PortableReviewApproval = Pick<PortableActionProposal,
  'proposalId' | 'useCaseId' | 'state' | 'actionHash' | 'parameters' | 'effects' |
  'revisions' | 'destinations' | 'egress' | 'proposedBy' | 'createdAt' | 'expiresAt' | 'failure'>;

export interface PortableReviewCompletionReport {
  state: 'complete' | 'incomplete' | 'failed';
  summary: string;
  source?: PortableSourceReference;
}

export interface PortableReviewSummary {
  schemaVersion: typeof CHANGES_SCHEMA_VERSION;
  scope: PortableChangeScope;
  revision: string;
  generatedAt: number;
  files: PortableChangedFile[];
  stats: PortableChangeStats;
  tests: PortableReviewTestEvidence[];
  warnings: PortableReviewWarning[];
  approvals: PortableReviewApproval[];
  artifacts: PortableResourceReference[];
  completion: PortableReviewCompletionReport;
  evidence: PortableResourceReference[];
  trust: 'untrusted';
}

export function changeScopeResourceKey(scope: PortableChangeScope): string {
  if (scope.kind === 'workspace') return `changes:workspace:${scope.projectId}`;
  if (scope.kind === 'session') return `changes:session:${scope.projectId}:${scope.sessionId}`;
  return `changes:turn:${scope.projectId}:${scope.sessionId}:${scope.turnId}`;
}

export function diffFileResourceKey(scope: PortableChangeScope, path: string): string {
  return `${changeScopeResourceKey(scope)}:file:${encodeURIComponent(path)}`;
}
