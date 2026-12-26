import type { SessionSummaryProjection } from '@cortx-ai/runtime';

export function publicSessionSummary(
  summary: SessionSummaryProjection,
): Omit<SessionSummaryProjection, 'creatorPrincipalId' | 'workingDirectory'> {
  const { creatorPrincipalId: _creatorPrincipalId, workingDirectory: _workingDirectory, ...visible } = summary;
  return visible;
}
