import type { PortableOperationEnvelope } from './envelopes/operation.js';
import type { PortableEffectKind } from './envelopes/effect.js';
import type { PortableResourceReference } from './envelopes/common.js';
import type { WorkspaceContentProvenance, WorkspaceIsolationKind } from './workspace-provider.js';

export const PROCESS_OPERATION_SCHEMA_VERSION = 1 as const;

export type PortableProcessMode = 'foreground' | 'background';
export type PortableSessionProcessPolicy = 'cancel' | 'detach';
export type PortableProcessOutputStream = 'stdout' | 'stderr' | 'system';

export interface PortableProcessOutputChunk {
  sequence: number;
  stream: PortableProcessOutputStream;
  text: string;
  timestamp: number;
}

export interface PortableProcessOutputGap {
  after: number;
  earliestAvailable: number;
  recovery: 'page' | 'artifact' | 'unavailable';
}

export interface PortableProcessOperation {
  schemaVersion: typeof PROCESS_OPERATION_SCHEMA_VERSION;
  operation: PortableOperationEnvelope;
  projectId: string;
  sessionId: string;
  command: { text: string; trust: 'untrusted' };
  mode: PortableProcessMode;
  attempt: number;
  target: { kind: 'terminal'; label: string };
  workspace: {
    effectiveWorkspace: string;
    deniedPaths: string[];
    permissionBoundary: 'workspace-only';
    isolation: WorkspaceIsolationKind | string;
  };
  output: {
    generation: number;
    earliestSequence: number;
    /** Producer tail, not a consumer acknowledgement or the end of a limited page. */
    nextSequence: number;
    /** A cursor read returns a page; list/commands retain a bounded observed snapshot. */
    chunks: PortableProcessOutputChunk[];
    gap?: PortableProcessOutputGap;
    archivePage?: {
      chunks: PortableProcessOutputChunk[];
      nextAfter?: number;
      complete: boolean;
    };
    overflowArtifact?: PortableResourceReference;
    trust: 'untrusted';
  };
  audit: {
    commandId: string;
    actorId: string;
    principalId: string;
    source: 'web' | 'http' | 'agent-tool' | 'automation';
    effects: PortableEffectKind[];
    startedAt: number;
  };
  controls: { input: boolean; background: boolean; cancel: boolean; retry: boolean };
  notifications: Array<{
    kind: 'completed' | 'failed' | 'attention-required' | 'recovered';
    at: number;
    message: string;
  }>;
  providerProcessId?: string;
  lifecycle?: {
    sessionTrashPolicy: PortableSessionProcessPolicy;
    detachedAt?: number;
  };
  completedAt?: number;
  exitCode?: number;
  failureRecovery?: { action: 'retry' | 'inspect-diagnostics' | 'restore-provider'; message: string };
  provenance?: WorkspaceContentProvenance;
}

export interface PortableProcessListPage {
  operations: PortableProcessOperation[];
  nextCursor?: string;
  generation: number;
}
