import type {
  PortableActorEnvelope,
  PortableProject,
  PortableProjectSession,
} from '@cortx-ai/sdk';
import type { ProductDomainService } from '../product-sessions/service.js';
import type { SessionSummaryProjection } from '../sessions/session-registry.js';

export interface ProductProjectionBaseline {
  cursor: string;
  projects: PortableProject[];
  sessions: PortableProjectSession[];
}

export interface SessionProjectionReadModel {
  cursor: string;
  session: PortableProjectSession;
  runtimeSession?: SessionSummaryProjection;
}

export async function loadProductProjectionBaseline(
  service: ProductDomainService,
  actor: PortableActorEnvelope,
  profileId?: string,
): Promise<ProductProjectionBaseline> {
  return service.readProductProjectionSnapshot(actor, profileId);
}

export async function loadSessionProjection(
  service: ProductDomainService,
  actor: PortableActorEnvelope,
  sessionId: string,
  sessionBaseline: () => { cursor: string; sessions: SessionSummaryProjection[] },
): Promise<SessionProjectionReadModel> {
  const projection = await service.readSessionProjectionSnapshot(sessionId, actor, (session) => {
    const sessionProjection = sessionBaseline();
    return {
      cursor: sessionProjection.cursor,
      value: sessionProjection.sessions.find((candidate) => candidate.id === session.sessionId),
    };
  });
  return {
    cursor: projection.cursor,
    session: projection.session,
    runtimeSession: projection.related ? { ...projection.related } : undefined,
  };
}
