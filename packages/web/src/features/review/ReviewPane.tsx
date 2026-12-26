import { useTranslation } from '../../locales/locale';
import { useEffect } from 'react';
import type { ChangesController, ChangesControllerSnapshot } from '@cortx-ai/client';
import { ProposalApproval } from './ProposalApproval';

interface ReviewPaneProps {
  controller: ChangesController;
  snapshot: ChangesControllerSnapshot;
  projectId: string;
  sessionId: string;
  onInspectChanges(): void;
  onContinue(): void;
}

export function ReviewPane(props: ReviewPaneProps) {
  return <ReviewPaneContent key={JSON.stringify([props.projectId, props.sessionId])} {...props} />;
}

function ReviewPaneContent(props: ReviewPaneProps) {
  const t = useTranslation();
  const selected = props.snapshot.scope?.projectId === props.projectId && props.snapshot.scope.sessionId === props.sessionId;
  const candidate = props.snapshot.review;
  const review = candidate?.scope.projectId === props.projectId && candidate.scope.kind !== 'workspace' && candidate.scope.sessionId === props.sessionId ? candidate : null;
  useEffect(() => {
    void props.controller.loadReview({ projectId: props.projectId, sessionId: props.sessionId, scope: 'session' }).catch(() => undefined);
  }, [props.controller, props.projectId, props.sessionId]);

  function refresh() {
    return props.controller.loadReview({ projectId: props.projectId, sessionId: props.sessionId, scope: 'session' });
  }

  function exportReview() {
    if (!review || typeof document === 'undefined') return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(review, null, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `review-${props.sessionId}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section aria-label={t('workspace.review.label')} className="flex h-full min-h-0 flex-col bg-[var(--cortx-surface-main)]">
      <header className="border-b border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-3 pr-12">
        <h2 className="font-semibold text-[var(--cortx-text-primary)]">{t('workspace.review')}</h2>
        <p className="text-xs text-[var(--cortx-text-tertiary)]">{t('workspace.files.verification.warnings.approvals.artifacts.and.completion.evidence')}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => void refresh().catch(() => undefined)} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs font-medium">{t('workspace.retry.refresh')}</button>
          <button type="button" onClick={props.onInspectChanges} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs font-medium">{t('workspace.inspect.changes')}</button>
          <button type="button" onClick={props.onContinue} className="min-h-9 rounded-lg cortx-action-primary px-3 text-xs font-medium">{t('workspace.continue')}</button>
          <button type="button" onClick={exportReview} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs font-medium">{t('workspace.export')}</button>
        </div>
      </header>
      {selected && props.snapshot.errorSource === 'review' && props.snapshot.error && <div role="alert" className="border-b border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] p-3 text-sm text-[var(--cortx-status-danger)]">{props.snapshot.error.message}</div>}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {!review && <p className="text-sm text-[var(--cortx-text-tertiary)]">{t('workspace.building.review.summary')}</p>}
        {review && (
          <>
            <ReviewCard title={t('workspace.completion')}><p className="text-sm text-[var(--cortx-text-secondary)]"><strong>{review.completion.state}</strong> · {review.completion.summary}</p></ReviewCard>
            <ReviewCard title={t('workspace.changed.files.count', { count: review.stats.files })}>
              <button type="button" onClick={props.onInspectChanges} className="text-sm text-[var(--cortx-text-secondary)] hover:underline">{t('workspace.additions.deletions.inspect.file.hunks.and.producing.turns', { additions: review.stats.additions, deletions: review.stats.deletions })}</button>
            </ReviewCard>
            <ReviewCard title={t('workspace.tests.count', { count: review.tests.length })}>
              {review.tests.length ? review.tests.map((test) => <p key={test.id} className="text-sm text-[var(--cortx-text-secondary)]">{test.state === 'passed' ? '✓' : test.state === 'failed' ? '✕' : '•'} {test.name}</p>) : <Empty>{t('workspace.no.test.evidence.recorded')}</Empty>}
            </ReviewCard>
            <ReviewCard title={t('workspace.warnings.count', { count: review.warnings.length })}>
              {review.warnings.length ? review.warnings.map((warning) => <p key={warning.id} className="text-sm text-[var(--cortx-status-attention)]">{warning.message}</p>) : <Empty>{t('workspace.no.warnings')}</Empty>}
            </ReviewCard>
            <ReviewCard title={t('workspace.approvals.count', { count: review.approvals.length })}>
              {review.approvals.length ? review.approvals.map((approval) => (
                <ProposalApproval key={JSON.stringify(approval)} proposal={approval}
                  onApprove={() => props.controller.approveProposal({ projectId: props.projectId, sessionId: props.sessionId, proposalId: approval.proposalId, expectedActionHash: approval.actionHash })}
                  onApproved={() => { void refresh().catch(() => undefined); }} />
              )) : <Empty>{t('workspace.no.unresolved.action.proposals')}</Empty>}
            </ReviewCard>
            <ReviewCard title={t('workspace.artifacts.count', { count: review.artifacts.length })}>
              {review.artifacts.length ? review.artifacts.map((artifact) => <p key={artifact.id} className="font-mono text-xs text-[var(--cortx-text-secondary)]">{artifact.id}</p>) : <Empty>{t('workspace.no.artifacts')}</Empty>}
            </ReviewCard>
          </>
        )}
      </div>
    </section>
  );
}

function ReviewCard({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-3"><h3 className="mb-2 text-sm font-semibold text-[var(--cortx-text-primary)]">{title}</h3>{children}</section>;
}
function Empty({ children }: { children: React.ReactNode }) { return <p className="text-sm text-[var(--cortx-text-tertiary)]">{children}</p>; }
