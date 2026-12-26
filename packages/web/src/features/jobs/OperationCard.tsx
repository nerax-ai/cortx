import { useTranslation } from '../../locales/locale';
import type { OperationsController } from '@cortx-ai/client';
import type { PortableProcessOperation } from '@cortx-ai/sdk/operations';
import { useState } from 'react';

interface OperationCardProps {
  operation: PortableProcessOperation;
  controller: OperationsController;
  projectId: string;
  sessionId: string;
  onContinue?: () => void;
}


export function OperationCard({ operation, controller, projectId, sessionId, onContinue }: OperationCardProps) {
  const t = useTranslation();
  const [copied, setCopied] = useState(false);
  const duration = formatDuration((operation.completedAt ?? Date.now()) - operation.operation.createdAt);
  const outputChunks = [...(operation.output.archivePage?.chunks ?? []), ...operation.output.chunks]
    .filter((chunk, index, values) => values.findIndex((candidate) => candidate.sequence === chunk.sequence) === index)
    .sort((left, right) => left.sequence - right.sequence)
    .slice(-200);
  const output = outputChunks.map((chunk) => chunk.text).join('');
  const scope = { projectId, sessionId, operationId: operation.operation.operationId };

  async function copyOutput() {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    await navigator.clipboard.writeText(output);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  }

  return (
    <article aria-label={t('activity.processOperation', { label: operation.target.label })} className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-3 shadow-[var(--cortx-shadow-sm)]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="rounded-full bg-[var(--cortx-surface-hover)] px-2 py-0.5 font-medium text-[var(--cortx-text-secondary)]">{t(`activity.operationState.${operation.operation.state}`)}</span>
            <span className="text-[var(--cortx-text-faint)]">{duration}</span>
            <span className="text-[var(--cortx-text-faint)]">{t('activity.attemptOnly', { attempt: operation.attempt })}</span>
          </div>
          <h3 className="mt-2 break-all font-mono text-[12px] font-semibold text-[var(--cortx-text-primary)]">{operation.target.label}</h3>
        </div>
        <div className="flex flex-wrap justify-end gap-1.5">
          {operation.controls.background && (
            <button type="button" aria-label={t('activity.move.to.background')} onClick={() => void controller.background({ ...scope, expectedRevision: operation.operation.revision })} className="min-h-8 rounded-lg border border-[var(--cortx-border)] px-2 text-[11px] text-[var(--cortx-text-secondary)] hover:bg-[var(--cortx-surface-soft)]">{t('activity.operationBackground')}</button>
          )}
          {operation.controls.cancel && (
            <button type="button" aria-label={t('activity.cancel.process')} onClick={() => void controller.cancel({ ...scope, expectedRevision: operation.operation.revision })} className="min-h-8 rounded-lg border border-[var(--cortx-status-danger-border)] px-2 text-[11px] text-[var(--cortx-status-danger)] hover:bg-[var(--cortx-status-danger-soft)]">{t('activity.cancel')}</button>
          )}
          {operation.controls.retry && (
            <button type="button" aria-label={t('activity.retry.process')} onClick={() => void controller.retry({ ...scope, expectedRevision: operation.operation.revision })} className="min-h-8 rounded-lg border border-[var(--cortx-border)] px-2 text-[11px] text-[var(--cortx-text-secondary)] hover:bg-[var(--cortx-surface-soft)]">{t('activity.retry')}</button>
          )}
        </div>
      </div>

      <dl className="mt-3 grid gap-1 text-[10px] text-[var(--cortx-text-tertiary)] sm:grid-cols-2">
        <div><dt className="inline font-medium text-[var(--cortx-text-tertiary)]">{t('activity.workspaceLabel')}</dt><dd className="inline break-all">{operation.workspace.effectiveWorkspace}</dd></div>
        <div><dt className="inline font-medium text-[var(--cortx-text-tertiary)]">{t('activity.boundaryLabel')}</dt><dd className="inline">{operation.workspace.permissionBoundary} · {operation.workspace.isolation}</dd></div>
      </dl>

      {operation.failureRecovery && (
        <div role="status" className="mt-3 rounded-lg border border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] p-2 text-[11px] text-[var(--cortx-status-attention)]">
          {operation.failureRecovery.message}
        </div>
      )}
      {operation.output.gap && (
        <div role="status" className="mt-3 rounded-lg border border-[var(--cortx-status-info-border)] bg-[var(--cortx-status-info-soft)] p-2 text-[11px] text-[var(--cortx-status-info)]">
          {t('activity.outputGap', { sequence: operation.output.gap.earliestAvailable, recovery: operation.output.gap.recovery })}
        </div>
      )}
      {operation.output.archivePage?.nextAfter && (
        <button
          type="button"
          onClick={() => void controller.readOperation({ projectId, sessionId, operationId: operation.operation.operationId, after: operation.output.archivePage!.nextAfter, generation: operation.output.generation, limit: 200 })}
          className="mt-2 min-h-8 rounded-lg border border-[var(--cortx-status-info-border)] px-2 text-[11px] text-[var(--cortx-status-info)]"
        >
          {t('activity.load.next.archived.output.page')}
        </button>
      )}

      <details className="mt-3" open={operation.operation.state === 'running'}>
        <summary className="cursor-pointer text-[11px] font-medium text-[var(--cortx-text-secondary)]">{t('activity.untrusted.terminal.output')}</summary>
        <div className="mt-2 overflow-hidden rounded-lg cortx-terminal-surface">
          <div className="flex items-center justify-between border-b border-[var(--cortx-terminal-border)] px-2 py-1 text-[10px] text-[var(--cortx-text-faint)]">
            <span>{t('activity.outputCursor', { generation: operation.output.generation, cursor: operation.output.nextSequence })}</span>
            <button type="button" onClick={() => void copyOutput()} className="min-h-7 rounded px-2 hover:bg-[var(--cortx-terminal-hover)]">{copied ? t('activity.copied') : t('activity.copy')}</button>
          </div>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words p-3 text-[11px] leading-5 text-[var(--cortx-terminal-text)]">{output || t('activity.no.output.yet')}</pre>
        </div>
      </details>
      {onContinue && <button type="button" onClick={onContinue} className="mt-3 min-h-8 text-[11px] font-medium text-[var(--cortx-text-tertiary)] underline decoration-[var(--cortx-border-strong)] underline-offset-4">{t('activity.continue.in.chat')}</button>}
    </article>
  );
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}
