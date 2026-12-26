import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui-components/react/dialog';
import type { InteractionAnswer, InteractionRequest } from '@cortx-ai/sdk';
import type { ClientCommandIntent } from '@cortx-ai/client';
import { ControlButton } from './ControlButton';
import { useTranslation } from '../locales/locale';

/** Typed interactions never pass through the legacy string approval gate. */
export function InteractionDialog({ request, onAnswer }: {
  request: InteractionRequest;
  onAnswer(requestId: string, answer: InteractionAnswer, intent?: ClientCommandIntent): Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [failedAnswer, setFailedAnswer] = useState<InteractionAnswer>();
  const [confirmNew, setConfirmNew] = useState(false);
  const pending = useRef(false);
  const failed = useRef<InteractionAnswer | undefined>(undefined);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const input = request.interaction;
  const translate = useTranslation();
  const t = (key: string, values?: Record<string, string>) => translate('interaction.' + key, values);
  const answer = async (result: InteractionAnswer, intent?: ClientCommandIntent) => {
    if (pending.current || (failed.current && result !== failed.current)) return;
    pending.current = true;
    setSending(true); setError(undefined);
    try { await onAnswer(request.requestId, result, intent); }
    catch (reason) {
      if (mounted.current) {
        failed.current = result;
        setFailedAnswer(result);
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally { pending.current = false; if (mounted.current) setSending(false); }
  };
  const disabled = sending || Boolean(failedAnswer);
  return <Dialog.Root open modal disablePointerDismissal onOpenChange={() => undefined}>
    <Dialog.Portal><Dialog.Backdrop className="fixed inset-0 z-50 bg-[var(--cortx-overlay-dialog)]" />
      <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 max-h-[90dvh] w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-5 text-[var(--cortx-text-primary)]">
        <Dialog.Title className="text-base font-medium">{input.kind === 'notify' ? t('notice') : t('inputRequested')}</Dialog.Title>
        <Dialog.Description className="my-4 whitespace-pre-wrap">{input.prompt}</Dialog.Description>
        <p className="mb-3 text-xs text-[var(--cortx-text-secondary)]">{t('extensionBoundary')}</p>
        {input.kind === 'input' && <textarea autoFocus aria-label={t('answer')} disabled={disabled} value={value} maxLength={input.maxLength ?? 8192} onChange={event => setValue(event.target.value)} className="mb-4 w-full rounded border border-[var(--cortx-border)] bg-transparent p-2" />}
        {error && <p role="alert">{error}</p>}
        {sending && <p role="status">{t('sending')}</p>}
        {failedAnswer ? <div className="space-y-2 text-sm">
          <p>{t('unconfirmed')}</p>
          <p className="whitespace-pre-wrap break-words">{t('originalAnswer', { answer: failedAnswer.status === 'cancelled' ? t('cancel') : JSON.stringify(failedAnswer.value) })}</p>
          <ControlButton disabled={sending} onClick={() => void answer(failedAnswer)}>{t('checkAnswer')}</ControlButton>
          {!confirmNew ? <ControlButton disabled={sending} onClick={() => setConfirmNew(true)}>{t('resubmit')}</ControlButton>
            : <><p>{t('resubmitExplanation')}</p>
              <ControlButton disabled={sending} onClick={() => void answer(failedAnswer, { newIntent: true })}>{t('confirmResubmit')}</ControlButton></>}
        </div> : <div className="flex flex-wrap gap-2">
          <ControlButton disabled={disabled} onClick={() => { void answer({ status: 'cancelled' }); }}>{t('cancel')}</ControlButton>
          {input.kind === 'confirm' && <><ControlButton disabled={disabled} onClick={() => { void answer({ status: 'answered', value: false }); }}>{t('no')}</ControlButton><ControlButton disabled={disabled} onClick={() => { void answer({ status: 'answered', value: true }); }}>{t('yes')}</ControlButton></>}
          {input.kind === 'select' && input.options.map(option => <ControlButton key={option.id} disabled={disabled} onClick={() => { void answer({ status: 'answered', value: option.id }); }}>{option.label}</ControlButton>)}
          {input.kind === 'input' && <ControlButton disabled={disabled} onClick={() => { void answer({ status: 'answered', value }); }}>{t('submit')}</ControlButton>}
          {input.kind === 'notify' && <ControlButton disabled={disabled} onClick={() => { void answer({ status: 'answered', value: null }); }}>{t('acknowledge')}</ControlButton>}
        </div>}
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
