import type { SessionSummaryProjection } from '@cortx/runtime';

export function publicSessionSummary(
  summary: SessionSummaryProjection,
): Omit<SessionSummaryProjection, 'creatorPrincipalId' | 'workingDirectory'> {
  const { creatorPrincipalId: _creatorPrincipalId, workingDirectory: _workingDirectory, ...visible } = summary;
  return visible;
}
