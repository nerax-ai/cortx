import { useTranslation } from '../../locales/locale';
import type { OperationsController, OperationsControllerSnapshot } from '@cortx-ai/client';
import { useEffect, useRef, useState } from 'react';
import { OperationCard } from '../jobs/OperationCard';
import { useProcessPolling } from '../jobs/JobsPane';

interface TerminalPaneProps {
  controller: OperationsController;
  snapshot: OperationsControllerSnapshot;
  projectId: string;
  sessionId: string;
  onOpenBrowser(): void;
  onContinue?: () => void;
}

export function TerminalPane({ controller, snapshot, projectId, sessionId, onOpenBrowser, onContinue }: TerminalPaneProps) {
  const t = useTranslation();
  const [command, setCommand] = useState('');
  const [input, setInput] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const lifetime = useRef(0);
  useEffect(() => {
    lifetime.current++;
    pending.current = false;
    setBusy(false); setError(undefined); setCommand(''); setInput(''); setUrl('');
    return () => { lifetime.current++; };
  }, [controller, projectId, sessionId]);
  async function perform(action: () => Promise<unknown>, succeeded: () => void) {
    if (pending.current) return;
    const owner = lifetime.current;
    pending.current = true; setBusy(true); setError(undefined);
    try {
      await action();
      if (owner === lifetime.current) succeeded();
    } catch (reason) {
      if (owner === lifetime.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (owner === lifetime.current) { pending.current = false; setBusy(false); }
    }
  }
  useProcessPolling(controller, snapshot, projectId, sessionId);
  const selected = snapshot.operations.find((operation) => operation.operation.operationId === snapshot.activeOperationId)
    ?? snapshot.operations.find((operation) => operation.mode === 'foreground')
    ?? snapshot.operations[0];

  async function start(event: React.FormEvent) {
    event.preventDefault();
    const value = command.trim();
    if (!value) return;
    await perform(() => controller.startProcess({ projectId, sessionId, command: value, mode: 'foreground' }), () => setCommand(current => current.trim() === value ? '' : current));
  }
  async function sendInput(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || !input) return;
    const value = input;
    await perform(() => controller.sendInput({
      projectId,
      sessionId,
      operationId: selected.operation.operationId,
      expectedRevision: selected.operation.revision,
      input: value,
    }), () => setInput(current => current === value ? '' : current));
  }
  async function openPreview(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || !url.trim()) return;
    await perform(() => controller.createBrowserPreview({ projectId, sessionId, operationId: selected.operation.operationId, url: url.trim() }), onOpenBrowser);
  }

  return (
    <section aria-label={t('workspace.session.terminal')} className="flex h-full min-h-0 flex-col">
      <header className="border-b border-[var(--cortx-border)] px-4 py-3">
        <h2 className="text-[13px] font-semibold text-[var(--cortx-text-primary)]">{t('workspace.terminal')}</h2>
        <p className="mt-1 break-all text-[10px] text-[var(--cortx-text-tertiary)]">{t('workspace.effective.workspace.path', { path: selected?.workspace.effectiveWorkspace ?? t('workspace.session.workspace') })}</p>
      </header>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {(error || snapshot.error) && <p role="alert" className="rounded-lg border border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] p-2 text-xs text-[var(--cortx-status-danger)]">{error ?? snapshot.error?.message}</p>}
        <form onSubmit={start} className="flex flex-col gap-2 sm:flex-row">
          <label className="sr-only" htmlFor="terminal-command">{t('workspace.command')}</label>
          <input id="terminal-command" value={command} onChange={(event) => setCommand(event.target.value)} placeholder={t('workspace.command.in.restricted.worker')} className="min-h-10 min-w-0 flex-1 rounded-lg border border-[var(--cortx-border)] px-3 font-mono text-[12px]" />
          <button type="submit" disabled={busy} className="min-h-10 rounded-lg cortx-action-primary px-3 text-[11px] font-medium disabled:opacity-40">{t('workspace.start.foreground.command')}</button>
        </form>
        {selected ? <OperationCard operation={selected} controller={controller} projectId={projectId} sessionId={sessionId} onContinue={onContinue} /> : <p className="rounded-xl border border-dashed border-[var(--cortx-border)] p-8 text-center text-[12px] text-[var(--cortx-text-tertiary)]">{t('workspace.start.a.command.closing.this.pane.will.not.stop.its.operation')}</p>}
        {selected?.controls.input && (
          <form onSubmit={sendInput} className="flex gap-2">
            <label className="sr-only" htmlFor="terminal-input">{t('workspace.process.input')}</label>
            <input id="terminal-input" value={input} onChange={(event) => setInput(event.target.value)} placeholder={t('workspace.send.stdin')} className="min-h-9 min-w-0 flex-1 rounded-lg border border-[var(--cortx-border)] px-3 font-mono text-[11px]" />
            <button type="submit" disabled={busy} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-[11px] disabled:opacity-40">{t('workspace.send.input')}</button>
          </form>
        )}
        <form onSubmit={openPreview} className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] p-3">
          <label htmlFor="preview-url" className="text-[11px] font-medium text-[var(--cortx-text-secondary)]">{t('workspace.open.local.url.safely')}</label>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <input id="preview-url" type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="http://localhost:4173" className="min-h-9 min-w-0 flex-1 rounded-lg border border-[var(--cortx-border)] px-3 text-[11px]" />
            <button type="submit" disabled={!selected || busy} className="min-h-9 rounded-lg border border-[var(--cortx-border-strong)] bg-[var(--cortx-surface-panel)] px-3 text-[11px] disabled:opacity-40">{t('workspace.open.preview')}</button>
          </div>
        </form>
      </div>
    </section>
  );
}
