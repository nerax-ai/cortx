import { useTranslation } from '../locales/locale';
import { useState } from 'react';
import type { CommandRecoveryChoice, SessionCommandRecovery } from '@cortx-ai/client';

export function CommandRecoveryNotice({ pending, onChoose }: {
  pending: SessionCommandRecovery;
  onChoose(pending: SessionCommandRecovery, choice: CommandRecoveryChoice): Promise<void>;
}) {
  const t = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const choose = async (choice: CommandRecoveryChoice) => {
    if (busy) return;
    setBusy(true);
    try { await onChoose(pending, choice); } finally { setBusy(false); }
  };
  return <section role="alert" aria-label={t('recovery.label')} className="border-b border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] p-3 text-xs text-[var(--cortx-text-primary)]">
    <p>{t('recovery.warning', { action: pending.command.action, session: pending.sessionId })}</p>
    {'message' in pending.command && <p className="mt-1 truncate" title={pending.command.message}>{pending.command.message}</p>}
    <div className="mt-2 flex flex-wrap gap-3">
      {!confirming ? <>
        <button type="button" disabled={busy} onClick={() => void choose('retry').catch(() => undefined)}>{t('recovery.check')}</button>
        <button type="button" disabled={busy} onClick={() => setConfirming(true)}>{t('recovery.again')}</button>
      </> : <>
        <span>{t('recovery.duplicate')}</span>
        <button type="button" disabled={busy} onClick={() => void choose('new-confirmed').catch(() => undefined)}>{t('recovery.confirm')}</button>
      </>}
      <button type="button" disabled={busy} onClick={() => void choose('cancel').catch(() => undefined)}>{t('recovery.dismiss')}</button>
    </div>
  </section>;
}
