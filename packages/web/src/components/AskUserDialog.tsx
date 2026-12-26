import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui-components/react/dialog';
import type { ClientCommandIntent, CommandRecoveryChoice, PendingQuestion, SessionCommandRecovery } from '@cortx-ai/client';
import { surface } from '../design';
import { ControlButton } from './ControlButton';
import { CommandRecoveryNotice } from './CommandRecoveryNotice';
import { useTranslation } from '../locales/locale';

interface AskUserDialogProps {
  pendingQuestion: PendingQuestion;
  onSubmit: (toolCallId: string, response: string, intent?: ClientCommandIntent) => void | Promise<void>;
  onAbort?: () => void | Promise<void>;
  commandRecovery?: SessionCommandRecovery;
  onRecoverCommand?: (pending: SessionCommandRecovery, choice: CommandRecoveryChoice) => Promise<void>;
}

interface AskUserDialogContentProps extends AskUserDialogProps {
  response: string;
  onResponseChange: (response: string) => void;
  onClear: () => void;
  busy?: boolean;
  blocked?: boolean;
  error?: string;
  recovery?: React.ReactNode;
}

function approvalDetailsMissing(question: PendingQuestion): boolean {
  return question.kind === 'tool_approval' && ['toolName', 'sideEffects', 'inputPreview'].some(key => {
    const value = question.context?.[key];
    return typeof value !== 'string' || !value.trim();
  });
}

export function ApprovalDialogBody({
  pendingQuestion,
  response,
  onResponseChange,
  onClear,
  onSubmit,
  onAbort,
  busy = false,
  blocked = false,
  error,
  recovery,
}: AskUserDialogContentProps) {
  const t = useTranslation();
  const controlsDisabled = busy || blocked;
  function handleSubmit() {
    if (controlsDisabled || !response.trim()) return;
    onSubmit(pendingQuestion.toolCallId, response);
  }
  const isApproval = pendingQuestion.kind === 'tool_approval';
  const incompleteApproval = approvalDetailsMissing(pendingQuestion);
  const choices = isApproval ? ['yes', 'no'] : pendingQuestion.allowedResponses ?? [];
  const isChoiceRequest = choices.length > 0;

  function choiceLabel(choice: string): string {
    if (isApproval && choice === 'yes') return t('approval.allow');
    if (isApproval && choice === 'no') return t('approval.deny');
    return choice;
  }

  return (
    <>
      <div className="mt-4 break-words rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] p-3 text-sm leading-6 text-[var(--cortx-text-secondary)] whitespace-pre-wrap">
        {pendingQuestion.question}
      </div>

      {isApproval && <section aria-label={t('approval.details')} className="mt-3 space-y-2 text-xs">
        <p className="inline-block rounded-md bg-[var(--cortx-accent-soft)] px-2 py-1 font-mono font-medium text-[var(--cortx-accent)]">{String(pendingQuestion.context?.toolName ?? t('approval.unknownTool'))}</p>
        <p>{t('approval.effects', { effects: String(pendingQuestion.context?.sideEffects ?? t('approval.unspecified')) })}</p>
        <pre aria-label={t('approval.input')} className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--cortx-surface-soft)] p-3">{String(pendingQuestion.context?.inputPreview ?? t('approval.noPreview'))}</pre>
        {incompleteApproval && <p role="alert">{t('approval.incomplete')}</p>}
      </section>}

      {pendingQuestion.context?.workingDirectory && (
        <div className="mt-3 truncate rounded-md bg-[var(--cortx-surface-panel)] px-2 py-1 font-mono text-[11px] text-[var(--cortx-text-tertiary)]">
          {String(pendingQuestion.context.workingDirectory)}
        </div>
      )}

      {!isChoiceRequest && (
        <>
          <label className="mt-4 block text-xs font-medium uppercase tracking-[0.18em] text-[var(--cortx-text-tertiary)]">
            {t('approval.response')}
          </label>
          <textarea
            aria-label={t('approval.response')}
            disabled={controlsDisabled || Boolean(recovery)}
            value={response}
            onChange={(e) => onResponseChange(e.target.value)}
            placeholder={t('approval.placeholder')}
            rows={4}
            className={`mt-2 w-full resize-none rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 py-2 text-sm leading-6 text-[var(--cortx-text-primary)] outline-none placeholder:text-[var(--cortx-text-faint)] ${surface.focus}`}
            autoFocus
          />
        </>
      )}

      {error && <p role="alert" className="mt-3 text-xs text-[var(--cortx-status-danger)]">{error}</p>}
      {busy && <p role="status" className="mt-3 text-xs">{t('approval.submitting')}</p>}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        {onAbort ? <ControlButton disabled={controlsDisabled} tone="danger" onClick={onAbort}>{t('approval.stop')}</ControlButton> : <span />}
        <div className="flex flex-wrap justify-end gap-2">
          {recovery || (isChoiceRequest ? (
            choices.map((choice) => (
              <ControlButton
                key={choice}
                disabled={controlsDisabled || (incompleteApproval && choice !== 'no')}
                tone={isApproval ? choice === 'no' ? 'danger' : 'primary' : 'neutral'}
                onClick={() => onSubmit(pendingQuestion.toolCallId, choice)}
              >
                {choiceLabel(choice)}
              </ControlButton>
            ))
          ) : (
            <>
              <ControlButton onClick={onClear} disabled={controlsDisabled || !response}>
                {t('approval.clear')}
              </ControlButton>
              <ControlButton tone="primary" onClick={handleSubmit} disabled={controlsDisabled || !response.trim()}>
                {t('approval.submit')}
              </ControlButton>
            </>
          ))}
        </div>
      </div>
    </>
  );
}

export function AskUserDialogContent(props: AskUserDialogContentProps) {
  const t = useTranslation();
  const isApproval = props.pendingQuestion.kind === 'tool_approval';
  return (
    <>
      <Dialog.Title className="flex items-center gap-2 text-lg font-semibold text-[var(--cortx-text-primary)]">
        {isApproval && (
          <svg aria-hidden="true" className="h-5 w-5 text-[var(--cortx-status-attention)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M12 2 3 6v6q1 6 9 10 8-4 9-10V6L12 2ZM12 7v6m0 2v2" />
          </svg>
        )}
        {isApproval ? t('approval.required') : t('approval.inputRequested')}</Dialog.Title>
      <Dialog.Description className="mt-1 text-sm text-[var(--cortx-text-tertiary)]">
        {isApproval ? t('approval.description') : t('approval.questionDescription')}
      </Dialog.Description>
      <ApprovalDialogBody {...props} />
    </>
  );
}

export function AskUserDialog({ pendingQuestion, onSubmit, onAbort, commandRecovery, onRecoverCommand }: AskUserDialogProps) {
  const t = useTranslation();
  const [response, setResponse] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [failedAnswer, setFailedAnswer] = useState<string>();
  const [confirmNew, setConfirmNew] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function perform(action: () => void | Promise<void>, answer?: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try { await action(); }
    catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error ? reason.message : String(reason));
        if (answer !== undefined) setFailedAnswer(answer);
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  function send(answer: string, intent?: ClientCommandIntent) {
    if (approvalDetailsMissing(pendingQuestion) && answer !== 'no') return;
    return perform(() => onSubmit(pendingQuestion.toolCallId, answer, intent), answer);
  }

  return (
    <Dialog.Root open modal disablePointerDismissal onOpenChange={() => undefined}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-[var(--cortx-overlay-medium)] backdrop-blur-sm" />
        <Dialog.Popup
          initialFocus
          className={`fixed left-1/2 top-1/2 z-50 max-h-[90dvh] w-[min(560px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl p-5 shadow-[var(--cortx-shadow-modal)] ${surface.panel}`}
        >
          <AskUserDialogContent
            pendingQuestion={pendingQuestion}
            response={response}
            onResponseChange={setResponse}
            onClear={() => setResponse('')}
            busy={busy}
            blocked={Boolean(commandRecovery)}
            error={error}
            recovery={failedAnswer !== undefined && <div className="max-w-sm space-y-2 text-xs">
              <p>{t('approval.unconfirmed')}</p>
              <p className="whitespace-pre-wrap break-words">{t('approval.original', { answer: failedAnswer })}</p>
              <ControlButton disabled={busy || Boolean(commandRecovery)} onClick={() => void send(failedAnswer)}>{t('approval.check')}</ControlButton>
              {!confirmNew ? <ControlButton disabled={busy || Boolean(commandRecovery)} onClick={() => setConfirmNew(true)}>{t('approval.newAnswer')}</ControlButton>
                : <><p>{t('approval.review')}</p>
                  <ControlButton disabled={busy || Boolean(commandRecovery)} onClick={() => void send(failedAnswer, { newIntent: true })}>{t('approval.sendAgain')}</ControlButton></>}
            </div>}
            onAbort={onAbort ? () => perform(onAbort) : undefined}
            onSubmit={(_toolCallId, answer) => send(answer)}
          />
          {commandRecovery && onRecoverCommand && <CommandRecoveryNotice
            key={`${commandRecovery.sessionId}:${commandRecovery.generation}`}
            pending={commandRecovery}
            onChoose={(pending, choice) => perform(() => onRecoverCommand(pending, choice))}
          />}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
