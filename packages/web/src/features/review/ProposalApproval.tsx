import { formatDate, useLocale, useTranslation } from '../../locales/locale';
import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui-components/react/dialog';
import type { PortableReviewApproval } from '@cortx-ai/sdk';

interface ProposalApprovalProps {
  proposal: PortableReviewApproval;
  onApprove(): Promise<unknown>;
  onApproved(): void;
}

/** Shows the exact persisted binding; only the original Proposal endpoint authorizes it. */
export function ProposalApproval({ proposal, onApprove, onApproved }: ProposalApprovalProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [expired, setExpired] = useState(() => Date.now() >= proposal.expiresAt);
  const pending = useRef(false);
  const mounted = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    mounted.current = true;
    const timer = setTimeout(() => setExpired(true), Math.max(0, proposal.expiresAt - Date.now()));
    return () => { mounted.current = false; clearTimeout(timer); };
  }, [proposal.expiresAt]);

  const complete = proposal.parameters !== undefined && Array.isArray(proposal.effects)
    && Array.isArray(proposal.revisions) && Array.isArray(proposal.destinations)
    && proposal.egress && proposal.proposedBy && Number.isFinite(proposal.expiresAt) && Boolean(proposal.actionHash);
  // An already attempted Proposal may have a committed receipt even after its
  // approval window closes. The server still refuses any new expired execution.
  const actionable = proposal.state === 'proposed' || proposal.state === 'approved';
  const disabled = busy || (expired && !error) || !complete || !actionable;

  async function approve() {
    if (pending.current || disabled || (!error && Date.now() >= proposal.expiresAt)) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onApprove();
      if (mounted.current) { setOpen(false); onApproved(); }
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <div role="group" aria-label={t('workspace.action.proposal.id', { id: proposal.proposalId })} className="flex flex-wrap items-center justify-between gap-2 text-sm">
    <span className="min-w-0">{proposal.useCaseId} · {expired ? t('workspace.expired') : proposal.state}<span className="block truncate font-mono text-[10px] text-[var(--cortx-text-tertiary)]">{proposal.proposalId}</span></span>
    <Dialog.Root open={open} onOpenChange={value => { if (!pending.current) setOpen(value); }}>
      <Dialog.Trigger className="min-h-9 rounded border border-[var(--cortx-border)] px-2 text-xs">{t('workspace.review.action')}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-[var(--cortx-overlay-dialog)]" />
        <Dialog.Popup initialFocus={title} className="fixed left-1/2 top-1/2 z-50 max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-5 text-[var(--cortx-text-primary)] shadow-2xl">
          <Dialog.Title ref={title} tabIndex={-1} className="text-lg font-semibold">{t('workspace.authorize.action.proposal')}</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-[var(--cortx-text-secondary)]">{t('workspace.review.the.exact.action.below.approval.uses.your.authenticated.identity.and.allows.on')}</Dialog.Description>
          <dl className="mt-4 space-y-2 text-xs">
            <dt>{t('workspace.action')}</dt><dd className="font-mono break-all">{proposal.useCaseId}</dd>
            <dt>{t('workspace.proposed.by')}</dt><dd>{proposal.proposedBy?.actorId} · {proposal.proposedBy?.kind} · {t('workspace.principal.id', { id: proposal.proposedBy?.principalId ?? '' })}</dd>
            <dt>{t('workspace.expires')}</dt><dd>{Number.isFinite(proposal.expiresAt) ? <time dateTime={new Date(proposal.expiresAt).toISOString()} title={new Date(proposal.expiresAt).toISOString()}>{locale === 'en' ? new Date(proposal.expiresAt).toISOString() : formatDate(locale, proposal.expiresAt, { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC' }) + ' UTC'}</time> : t('workspace.unknown')} · {expired ? t('workspace.expired') : proposal.state}</dd>
            <dt>{t('workspace.proposal.binding')}</dt><dd className="font-mono break-all">{proposal.proposalId}<br />{proposal.actionHash}</dd>
          </dl>
          <BindingDetail name={t('workspace.parameters')} value={proposal.parameters} />
          <BindingDetail name={t('workspace.effects')} value={proposal.effects} />
          <BindingDetail name={t('workspace.resource.revisions')} value={proposal.revisions} />
          <BindingDetail name={t('workspace.destinations')} value={proposal.destinations} />
          <BindingDetail name={t('workspace.egress.policy')} value={proposal.egress} />
          {!complete && <p role="alert" className="mt-3 text-sm">{t('workspace.approval.details.are.incomplete.refresh.review.before.authorizing')}</p>}
          {expired && <p role="alert" className="mt-3 text-sm">{t('workspace.this.proposal.has.expired.and.cannot.authorize.new.execution.an.earlier.attempt.may.s')}</p>}
          {proposal.failure && <p role="alert" className="mt-3 text-sm">{proposal.failure.message}</p>}
          {error && <div role="alert" className="mt-3 text-sm text-[var(--cortx-status-danger)]"><p>{error}</p><p>{t('workspace.a.missing.response.does.not.prove.that.execution.failed.retrying.uses.this.same.propo')}</p></div>}
          {busy && <p role="status" className="mt-3 text-sm">{t('workspace.waiting.for.the.execution.receipt')}</p>}
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Dialog.Close disabled={busy} className="min-h-10 rounded-lg border border-[var(--cortx-border)] px-3">{t('workspace.cancel')}</Dialog.Close>
            <button type="button" disabled={disabled} onClick={() => void approve()} className="min-h-10 rounded-lg cortx-action-primary px-3 disabled:opacity-50">{error ? t('workspace.retry.this.same.proposal') : proposal.state === 'approved' ? t('workspace.resume.approved.action') : t('workspace.approve.once')}</button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  </div>;
}

function BindingDetail({ name, value }: { name: string; value: unknown }) {
  const t = useTranslation();
  return <section className="mt-3"><h4 className="text-xs font-semibold">{name}</h4><pre aria-label={name} className="mt-1 max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--cortx-surface-soft)] p-3 text-xs">{value === undefined ? t('workspace.unavailable') : JSON.stringify(value, null, 2)}</pre></section>;
}
