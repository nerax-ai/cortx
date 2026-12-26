import { useTranslation } from '../../locales/locale';
import { resolveResponsiveLayout } from '../../design-system/responsive';
import { RefreshIcon } from '../../components/Icons';
import { useEffect, useState } from 'react';
import type { AgentChanges, ChangesController } from '@cortx-ai/client';

function Patch({ lines }: { lines: readonly string[] }) {
  return (
    <pre className="history-patch" tabIndex={0}>
      {lines.map((line, index) => (
        <span key={index} data-change={line[0]}>{line}{'\n'}</span>
      ))}
    </pre>
  );
}

export function AgentHistory({ controller, sessionId, onBack, onContinue }: {
  controller: ChangesController;
  sessionId: string;
  onBack(): void;
  onContinue?(): void;
}) {
  const t = useTranslation();
  const [run, setRun] = useState<number>();
  const [revision, setRevision] = useState(0);
  const [review, setReview] = useState<AgentChanges>();
  const [error, setError] = useState<string | { key: string }>('');
  useEffect(() => {
    let active = true;
    setError('');
    setReview(undefined);
    controller.readAgentChanges!(sessionId, run).then(
      data => { if (active) setReview(data); },
      failure => { if (active) setError(failure instanceof Error ? failure.message : { key: 'workspace.history.unavailable' }); },
    );
    return () => { active = false; };
  }, [controller, sessionId, run, revision]);
  return <section aria-label={t('workspace.agent.changes')} className="agent-history flex h-full min-h-0 flex-col text-sm text-[var(--cortx-text-primary)]">
    <header className="space-y-3 border-b border-[var(--cortx-border)] p-4">
      <div className="flex items-center gap-2 pr-9">
        <h2 className="flex-1 font-semibold">{t('workspace.agent.history')}</h2>
        <button type="button" aria-label={t('workspace.refresh')} title={t('workspace.refresh')} className="grid h-7 w-7 place-items-center rounded-lg hover:bg-[var(--cortx-surface-hover)]" onClick={() => setRevision(value => value + 1)}>
          <RefreshIcon className="h-4 w-4" />
        </button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <button type="button" className="text-[var(--cortx-accent)] hover:underline" onClick={onBack}>{t('workspace.workspace.git')}</button>
        <select aria-label={t('workspace.agent.history.scope')} value={run ?? ''} onChange={e => setRun(Number(e.target.value) || undefined)}
          className="rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-2">
          <option value="">{t('workspace.entire.session')}</option>
          {review?.runs.map(id => <option key={id} value={id}>{t('workspace.run.id', { id })}</option>)}
        </select>

      </div>
      {review && <p className="text-xs leading-5 text-[var(--cortx-text-tertiary)]">
        {t(review.files.length === 1 ? 'workspace.count.file.read.only.tool.history' : 'workspace.count.files.read.only.tool.history', { count: review.files.length })}
        {review.files.some(file => file.status === 'partial') && <span className="block">{t('workspace.partial.the.full.before.after.state.is.unverified')}</span>}
      </p>}
      {review?.truncated && <p role="alert">{t('workspace.limited.history.earlier.edits.may.be.missing')}</p>}
      {!!review?.untrackedCommands && <p>{t('workspace.count.shell.calls.without.attributable.file.changes', { count: review.untrackedCommands })}</p>}
    </header>
    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
      {error && <p role="alert">{typeof error === 'string' ? error : t(error.key)}</p>}
      {!review ? !error && <p>{t('workspace.loading.history')}</p> : !review.files.length && <p>{t('workspace.no.file.evidence.recorded.here')}</p>}
      {review?.files.map(file => <details key={file.path} className="history-file">
        <summary className="cursor-pointer break-all font-mono text-xs">{file.path} · <span className="history-status">{file.status}</span>
          {file.additions !== undefined && <span> +{file.additions} −{file.deletions}</span>}</summary>
        {file.diff?.length ? <Patch lines={file.diff} /> : null}
        {file.calls.map(call => <details key={call.sequence} className="history-call">
          <summary className="cursor-pointer break-all text-xs">{t('workspace.run.id', { id: call.runId })} · {call.tool} · #{call.sequence} · {call.failed ? t('workspace.failed') : t('workspace.result')}</summary>
          <code className="my-1 block break-all text-[11px] text-[var(--cortx-text-faint)]">{call.id}</code>
          {call.lines.length > 0 && <Patch lines={call.lines} />}
          {call.clipped && <p>{t('workspace.preview.clipped.or.binary')}</p>}
          {!call.lines.length && <p className="text-xs">{t('workspace.no.recorded.patch')}</p>}
          <button type="button" className="mt-2 text-xs font-medium text-[var(--cortx-accent)] hover:underline" onClick={() => {
            const item = document.getElementById('tool-' + call.id);
            if (item) {
              if (item.getAttribute('aria-expanded') === 'false') item.click();
              setError('');
              if (!resolveResponsiveLayout(window.innerWidth, true).sidePaneDocked) onContinue?.();
              requestAnimationFrame(() => {
                if (!item.isConnected) return;
                item.focus({ preventScroll: true });
                item.scrollIntoView({ block: 'center' });
              });
            } else setError({ key: 'workspace.call.not.in.the.loaded.chat.window.load.earlier.messages.to.jump.to.it' });
          }}>{t('workspace.locate.tool.call')}</button>
        </details>)}
      </details>)}
    </div>
  </section>;
}
