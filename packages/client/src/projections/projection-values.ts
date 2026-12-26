import type { PortableProjectSession } from '@cortx-ai/sdk/envelopes';

export interface ProjectionCommitFrame {
  cursor: string;
  commit: {
    aggregateType: string;
    aggregateId: string;
    aggregateRevision?: number;
    sessionSequence?: number;
    factType?: string;
    payload: unknown;
  };
}

export function parseProjectionCommit(value: unknown): ProjectionCommitFrame | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const frame = value as { type?: unknown; cursor?: unknown; commit?: unknown };
  if (frame.type !== 'projection-commit' || typeof frame.cursor !== 'string') return undefined;
  if (!frame.commit || typeof frame.commit !== 'object' || Array.isArray(frame.commit)) return undefined;
  const commit = frame.commit as ProjectionCommitFrame['commit'];
  if (typeof commit.aggregateType !== 'string' || typeof commit.aggregateId !== 'string') return undefined;
  return { cursor: frame.cursor, commit };
}

export function portableProjectSession(value: unknown): PortableProjectSession | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const session = value as Partial<PortableProjectSession>;
  return typeof session.sessionId === 'string' && typeof session.projectId === 'string' && Number.isSafeInteger(session.revision)
    ? structuredClone(session as PortableProjectSession)
    : undefined;
}
