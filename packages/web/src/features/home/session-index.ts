import type { WebRuntimeSessionInfo } from '@cortx-ai/client';
import type { PortableProject, PortableProjectSession } from '@cortx-ai/sdk';

export type SessionAttention = 'approval' | 'question' | 'durability' | null;

export interface CanonicalSessionRow {
  productSession: PortableProjectSession;
  project: PortableProject;
  runtimeSession: WebRuntimeSessionInfo | null;
  selected: boolean;
  running: boolean;
  resumable: boolean;
  attention: SessionAttention;
  latestActivityAt: number;
}

export interface SessionCollections {
  all: CanonicalSessionRow[];
  attention: CanonicalSessionRow[];
  running: CanonicalSessionRow[];
  pinned: CanonicalSessionRow[];
  recent: CanonicalSessionRow[];
  resumable: CanonicalSessionRow[];
  archived: CanonicalSessionRow[];
}

export function buildCanonicalSessionCollections(input: {
  projects: readonly PortableProject[];
  sessionsByProject: Readonly<Record<string, readonly PortableProjectSession[]>>;
  runtimeSessions: readonly WebRuntimeSessionInfo[];
  activeSessionId?: string | null;
}): SessionCollections {
  const projects = new Map(input.projects.map((project) => [project.projectId, project]));
  const runtimeSessions = new Map(input.runtimeSessions.map((session) => [session.id, session]));
  const seen = new Set<string>();
  const all: CanonicalSessionRow[] = [];

  for (const sessions of Object.values(input.sessionsByProject)) {
    for (const productSession of sessions) {
      if (seen.has(productSession.sessionId)) continue;
      const project = projects.get(productSession.projectId);
      if (!project) continue;
      seen.add(productSession.sessionId);
      const runtimeSession = runtimeSessions.get(productSession.sessionId) ?? null;
      all.push({
        productSession,
        project,
        runtimeSession,
        selected: productSession.sessionId === input.activeSessionId,
        running: Boolean(runtimeSession?.isRunning),
        resumable: Boolean(runtimeSession?.resumable),
        attention: attentionForSession(runtimeSession),
        latestActivityAt: Math.max(productSession.updatedAt, runtimeSession?.lastActivityAt ?? 0),
      });
    }
  }

  const active = all.filter((row) => row.productSession.state === 'active').sort(compareSessionRows);
  const archived = all
    .filter((row) => row.productSession.state === 'archived' || (row.selected && row.productSession.state !== 'active'))
    .sort(compareSessionRows);
  return {
    all: [...active, ...archived],
    attention: active.filter((row) => row.attention !== null),
    running: active.filter((row) => row.running),
    pinned: active.filter((row) => row.productSession.pinned),
    recent: active.slice(0, 20),
    resumable: active.filter((row) => row.resumable),
    archived,
  };
}

export function compareSessionRows(left: CanonicalSessionRow, right: CanonicalSessionRow): number {
  return Number(right.attention !== null) - Number(left.attention !== null)
    || Number(right.running) - Number(left.running)
    || Number(right.productSession.pinned) - Number(left.productSession.pinned)
    || right.latestActivityAt - left.latestActivityAt
    || left.productSession.title.localeCompare(right.productSession.title)
    || left.productSession.sessionId.localeCompare(right.productSession.sessionId);
}

function attentionForSession(session: WebRuntimeSessionInfo | null): SessionAttention {
  if (!session) return null;
  if (session.sessionHealth === 'durability_failed') return 'durability';
  if (session.runPhase === 'waiting_approval' || session.pendingInteraction?.kind === 'approval') return 'approval';
  if (session.runPhase === 'waiting_user' || session.pendingInteraction?.kind === 'question') return 'question';
  return null;
}
