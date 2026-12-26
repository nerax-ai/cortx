import { useTranslation } from '../../locales/locale';
import { useEffect, useRef, useState } from 'react';
import type { ChangesController, ChangesControllerSnapshot } from '@cortx-ai/client';
import type { PortableSourceReference } from '@cortx-ai/sdk';
import { AgentHistory } from './AgentHistory';
import { DiffFile } from './DiffFile';

interface ChangesViewProps {
  controller: ChangesController;
  snapshot: ChangesControllerSnapshot;
  projectId: string;
  sessionId: string;
  initialScope?: 'workspace' | 'session' | 'turn';
  turnId?: string;
  onOpenFile(path: string, line?: number): void;
  onContinue?(): void;
  onOpenTurn?(source: PortableSourceReference): void;
}

export function ChangesView(props: ChangesViewProps) {
  const [history, setHistory] = useState(false);
  const key = JSON.stringify([props.projectId, props.sessionId]);
  return history && props.controller.readAgentChanges
    ? <AgentHistory key={key} sessionId={props.sessionId} controller={props.controller} onBack={() => setHistory(false)} onContinue={props.onContinue} />
    : <ChangesViewContent key={key} {...props} showHistory={() => setHistory(true)} />;
}

function ChangesViewContent(props: ChangesViewProps & { showHistory(): void }) {
  const t = useTranslation();
  const [scope, setScope] = useState<'workspace' | 'session' | 'turn'>(() =>
    props.initialScope === 'turn' && !props.turnId ? 'session' : props.initialScope ?? 'workspace');
  const [mode, setMode] = useState<'unified' | 'split'>('unified');
  const [message, setMessage] = useState('');
  const selected = props.snapshot.scope?.projectId === props.projectId && props.snapshot.scope.sessionId === props.sessionId;
  const loadError = selected && props.snapshot.errorSource === 'changes' ? props.snapshot.error : null;
  const changes = selected ? props.snapshot.changes : null;
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    void props.controller.loadChanges(changeRequest(props, scope)).catch(() => undefined);
  }, [props.controller, props.projectId, props.sessionId, props.turnId, scope]);

  async function refresh() {
    await props.controller.loadChanges(changeRequest(props, scope));
  }

  async function mutate(operation: () => Promise<unknown>) {
    await operation();
    if (mounted.current) await refresh();
  }

  return (
    <section aria-label={t('workspace.changes.label')} className="flex h-full min-h-0 flex-col bg-[var(--cortx-surface-main)]">
      <header className="max-h-[55%] shrink-0 overflow-y-auto border-b border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pr-10">
          <div>
            <h2 className="text-sm font-semibold text-[var(--cortx-text-primary)]">{t('workspace.changes')}</h2>
            <p className="text-xs text-[var(--cortx-text-tertiary)]">{changes ? (changes.branch.head ?? t('workspace.detached.or.unborn.branch')) + ' · ' + changes.revision.slice(0, 8) : loadError ? t('workspace.git.unavailable') : t('workspace.loading')}</p>
          </div>
          <button type="button" onClick={() => void refresh().catch(() => undefined)} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs font-medium hover:bg-[var(--cortx-surface-soft)]">{t('workspace.refresh')}</button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {props.controller.readAgentChanges && <button type="button" onClick={props.showHistory}
            className="min-h-9 rounded-lg bg-[var(--cortx-surface-soft)] px-2 text-xs font-medium hover:bg-[var(--cortx-surface-hover)]">{t('workspace.agent.history')}</button>}
          {changes && <label className="text-xs text-[var(--cortx-text-tertiary)]" title={t('workspace.git.paths.not.authorship')}>
            <select aria-label={t('workspace.git.paths.not.authorship')} value={scope} onChange={(event) => setScope(event.target.value as typeof scope)} className="min-h-9 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-2">
              <option value="workspace">{t('workspace.workspace')}</option>
              <option value="session">{t('workspace.session')}</option>
              {props.turnId && <option value="turn">{t('workspace.turn.id', { id: props.turnId })}</option>}
            </select>
          </label>}
          {changes && <div role="group" aria-label={t('workspace.diff.layout')} className="flex rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-1">
            {(['unified', 'split'] as const).map((value) => (
              <button type="button" key={value} aria-pressed={mode === value} onClick={() => setMode(value)} className={`min-h-8 rounded px-2 text-xs ${mode === value ? 'cortx-selected' : 'text-[var(--cortx-text-tertiary)]'}`}>{t(value === 'unified' ? 'workspace.unified' : 'workspace.split')}</button>
            ))}
          </div>}
        </div>
        {changes && (
          <div className="mt-3 rounded-lg bg-[var(--cortx-surface-hover)] px-3 py-2 text-xs text-[var(--cortx-text-secondary)]">
            <p>{t('workspace.files.files.additions.deletions.staged.staged', { files: changes.stats.files, additions: changes.stats.additions, deletions: changes.stats.deletions, staged: changes.stats.staged })}</p>
            <p className="mt-1 truncate" title={changes.workspace.effectiveWorkspace}>{changes.workspace.effectiveWorkspace}</p>
            <p>{changes.workspace.permissionBoundary} · {changes.workspace.gitIsolation}</p>
          </div>
        )}
        {changes && (
          <form className="mt-3 flex gap-2" onSubmit={(event) => {
            event.preventDefault();
            if (!message.trim()) return;
            void mutate(() => props.controller.commit({ projectId: props.projectId, sessionId: props.sessionId, expectedRevision: changes.revision, message })).then(() => setMessage('')).catch(() => undefined);
          }}>
            <input aria-label={t('workspace.commit.message')} value={message} onChange={(event) => setMessage(event.target.value)} placeholder={t('workspace.commit.message')} className="min-h-10 min-w-0 flex-1 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 text-sm" />
            <button type="submit" disabled={!message.trim() || props.snapshot.phase === 'loading'} className="min-h-10 rounded-lg cortx-action-primary px-3 text-sm font-medium disabled:opacity-50">{t('workspace.commit')}</button>
            <button type="button" disabled={props.snapshot.phase === 'loading'} onClick={() => void mutate(() => props.controller.publish({ projectId: props.projectId, sessionId: props.sessionId, expectedRevision: changes.revision })).catch(() => undefined)} className="min-h-10 rounded-lg border border-[var(--cortx-border)] px-3 text-sm font-medium disabled:opacity-50">{t('workspace.publish')}</button>
          </form>
        )}
      </header>
      {loadError && (
        <div role="alert" className="border-b border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] p-3 text-sm text-[var(--cortx-status-danger)]">
          {loadError.message} {loadError.retryable ? t('workspace.refresh.changes.and.retry') : t('workspace.inspect.workspace.permissions.and.git.state')}
        </div>
      )}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {!changes && !loadError && <p className="text-sm text-[var(--cortx-text-tertiary)]">{t('workspace.loading.git.status.and.diff')}</p>}
        {changes?.files.length === 0 && <p className="rounded-xl border border-dashed border-[var(--cortx-border-strong)] bg-[var(--cortx-surface-panel)] p-6 text-center text-sm text-[var(--cortx-text-tertiary)]">{t('workspace.no.changes.in.this.scope')}</p>}
        {changes?.files.map((file) => (
          <div key={file.resource.id}>
            <div className="mb-1 flex justify-end gap-2">
              {!file.staged && <button type="button" onClick={() => void mutate(() => props.controller.stage({ projectId: props.projectId, sessionId: props.sessionId, expectedRevision: changes.revision, paths: [file.path] })).catch(() => undefined)} className="min-h-8 rounded px-2 text-xs hover:bg-[var(--cortx-surface-active)]">{t('workspace.stage')}</button>}
              {file.unstaged && <button type="button" onClick={() => {
                if (typeof window !== 'undefined' && !window.confirm(t('workspace.discard.unstaged.changes.in.path', { path: file.path }))) return;
                void mutate(() => props.controller.discard({ projectId: props.projectId, sessionId: props.sessionId, expectedRevision: changes.revision, paths: [file.path] })).catch(() => undefined);
              }} className="min-h-8 rounded px-2 text-xs text-[var(--cortx-status-danger)] hover:bg-[var(--cortx-status-danger-soft)]">{t('workspace.discard')}</button>}
            </div>
            <DiffFile file={file} mode={mode} onOpenFile={props.onOpenFile} onOpenTurn={props.onOpenTurn} />
          </div>
        ))}
      </div>
    </section>
  );
}

function changeRequest(props: ChangesViewProps, scope: 'workspace' | 'session' | 'turn') {
  return {
    projectId: props.projectId,
    sessionId: props.sessionId,
    scope,
    ...(scope === 'turn' ? { turnId: props.turnId } : {}),
  };
}
