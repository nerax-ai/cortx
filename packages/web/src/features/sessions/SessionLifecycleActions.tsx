import { formatNumber, useLocale, useTranslation } from '../../locales/locale';
import type { PortableProjectSession } from '@cortx-ai/sdk';
import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui-components/react/dialog';
import { Menu } from '@base-ui-components/react/menu';

export interface SessionArtifactImpact {
  artifactId: string;
  name: string;
}

export interface SessionLifecycleActionsProps {
  session: PortableProjectSession;
  onRename(session: PortableProjectSession, title: string): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onSetPinned(session: PortableProjectSession, pinned: boolean): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onDuplicate(session: PortableProjectSession, title: string): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  loadForks?(sessionId: string): Promise<import('@cortx-ai/client').ForkPreview[]>;
  onFork(session: PortableProjectSession, title: string, point?: import('@cortx-ai/client').ForkPoint): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onArchive(session: PortableProjectSession): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onRestore(session: PortableProjectSession): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onTrash(session: PortableProjectSession, processPolicy: 'cancel' | 'detach'): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onDelete(session: PortableProjectSession): void | Promise<void>;
  onExport(session: PortableProjectSession): void | Promise<void>;
  loadArtifacts(sessionId: string): Promise<readonly SessionArtifactImpact[]>;
}

export function downloadSessionManifest(session: PortableProjectSession, artifacts: readonly SessionArtifactImpact[]): void {
  if (typeof document === 'undefined') return;
  const payload = {
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    session,
    artifacts: artifacts.map((artifact) => ({ ...artifact })),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `cortx-session-${session.sessionId}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function SessionLifecycleActions(props: SessionLifecycleActionsProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [dialog, setDialog] = useState<'rename' | 'fork' | 'trash' | 'delete' | null>(null);
  const [points, setPoints] = useState<import('@cortx-ai/client').ForkPreview[]>([]);
  const [index, setIndex] = useState(0);
  const selected = points[index];
  const source = useRef(props.session);
  const [renameTitle, setRenameTitle] = useState(props.session.title);
  const [processPolicy, setProcessPolicy] = useState<'cancel' | 'detach'>('cancel');
  const [artifacts, setArtifacts] = useState<readonly SessionArtifactImpact[]>([]);
  const [prepared, setPrepared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const generation = useRef(0);
  const opener = useRef<HTMLButtonElement>(null);
  const focusList = useRef<HTMLElement | null>(null);
  useEffect(() => () => { generation.current++; }, []);

  function returnFocus() {
    if (opener.current?.isConnected && opener.current.getClientRects().length) return opener.current;
    const list = focusList.current;
    if (!list?.isConnected || !list.getClientRects().length) return false;
    return list.querySelector<HTMLElement>('[aria-current="page"]') ?? list;
  }

  async function run(action: () => void | PortableProjectSession | Promise<void | PortableProjectSession>) {
    if (pending.current) return;
    pending.current = true;
    const owner = generation.current;
    setBusy(true);
    setError(null);
    try {
      await action();
      if (owner === generation.current) setDialog(null);
    } catch (reason) {
      if (owner === generation.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      pending.current = false;
      if (owner === generation.current) setBusy(false);
    }
  }

  async function prepare(kind: 'trash' | 'delete' | 'fork') {
    if (pending.current) return;
    pending.current = true;
    const owner = ++generation.current;
    setDialog(kind);
    setError(null);
    setArtifacts([]);
    setPrepared(false);
    setBusy(true);
    try {
      if (kind === 'fork') {
        source.current = props.session;
        setPoints([]); setIndex(0);
        const found = await props.loadForks!(props.session.sessionId);
        if (!found.length) throw new Error(t('dialogs.sessions.SessionLifecycleActions.no.complete.recorded.run.older.histories.may.not.have.verifiable.boundaries'));
        if (owner === generation.current) { setPoints(found); setPrepared(true); }
        return;
      }
      const found = await props.loadArtifacts(props.session.sessionId);
      if (owner === generation.current) { setArtifacts(found); setPrepared(true); }
    } catch (reason) {
      if (owner === generation.current) setError(t('dialogs.session.unchanged', { error: reason instanceof Error ? reason.message : String(reason) }));
    } finally {
      pending.current = false;
      if (owner === generation.current) setBusy(false);
    }
  }
  function close() {
    if (pending.current) return;
    generation.current++;
    setDialog(null);
    setError(null);
  }

  const confirmLabel = dialog === 'fork' ? t('dialogs.sessions.SessionLifecycleActions.create.fork') : dialog === 'rename' ? t('dialogs.sessions.SessionLifecycleActions.rename') : dialog === 'trash' ? t('dialogs.sessions.SessionLifecycleActions.move.to.trash') : t('dialogs.sessions.SessionLifecycleActions.delete.permanently');
  const valid = dialog === 'rename' ? Boolean(renameTitle.trim()) : prepared;
  const modalLabel = t(dialog === 'fork' ? 'dialogs.session.forkTitle' : dialog === 'rename' ? 'dialogs.session.renameTitle' : dialog === 'trash' ? 'dialogs.session.trashTitle' : 'dialogs.session.deleteTitle', { title: props.session.title });
  const errorNotice = error && <p role="alert" className="mt-2 text-xs text-[var(--cortx-status-danger)]">{error}</p>;
  return (
    <div className="shrink-0 text-left">
      <Menu.Root onOpenChange={(open, event) => {
        if (!open) return;
        if (pending.current) { event.cancel(); return; }
        focusList.current = opener.current?.closest<HTMLElement>('[data-session-list]') ?? null;
      }}>
        <Menu.Trigger ref={opener} aria-disabled={busy || undefined} aria-label={t('dialogs.session.actions', { title: props.session.title })} className="cortx-compact-target grid h-8 w-8 place-items-center rounded-lg text-[var(--cortx-text-muted)] hover:bg-[var(--cortx-surface-hover)]">•••</Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-40">
            <Menu.Popup finalFocus={returnFocus} className="grid min-w-44 gap-1 rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-1.5 shadow-lg">
              <ActionButton disabled={busy} onClick={() => { setError(null); setRenameTitle(props.session.title); setDialog('rename'); }}>{t('dialogs.sessions.SessionLifecycleActions.rename')}</ActionButton>
              <ActionButton disabled={busy} onClick={() => void run(() => props.onSetPinned(props.session, !props.session.pinned))}>{props.session.pinned ? t('dialogs.sessions.SessionLifecycleActions.unpin') : t('dialogs.sessions.SessionLifecycleActions.pin')}</ActionButton>
              <ActionButton disabled={busy || props.session.state === 'trashed'} onClick={() => void run(() => props.onDuplicate(props.session, `${props.session.title} copy`))}>{t('dialogs.sessions.SessionLifecycleActions.duplicate')}</ActionButton>
              <ActionButton disabled={busy || props.session.state === 'trashed'} onClick={() => void run(() => props.onFork(props.session, `${props.session.title} fork`))}>{t('dialogs.sessions.SessionLifecycleActions.fork.with.history')}</ActionButton>
              {props.loadForks && <ActionButton disabled={busy || props.session.state === 'trashed'} onClick={() => void prepare('fork')}>{t('dialogs.sessions.SessionLifecycleActions.fork.from.run')}</ActionButton>}
              <ActionButton disabled={busy} onClick={() => void run(() => props.onExport(props.session))}>{t('dialogs.sessions.SessionLifecycleActions.export')}</ActionButton>
              {props.session.state === 'active' && <ActionButton disabled={busy} onClick={() => void run(() => props.onArchive(props.session))}>{t('dialogs.sessions.SessionLifecycleActions.archive')}</ActionButton>}
              {props.session.state !== 'active' && <ActionButton disabled={busy} onClick={() => void run(() => props.onRestore(props.session))}>{t('dialogs.sessions.SessionLifecycleActions.restore')}</ActionButton>}
              {props.session.state !== 'trashed' && <ActionButton danger disabled={busy} onClick={() => void prepare('trash')}>{t('dialogs.sessions.SessionLifecycleActions.move.to.trash')}</ActionButton>}
              <ActionButton danger disabled={busy} onClick={() => void prepare('delete')}>{t('dialogs.sessions.SessionLifecycleActions.delete.permanently')}</ActionButton>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {dialog && <Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-50 bg-[var(--cortx-overlay-dialog)]" />
          <Dialog.Popup aria-label={modalLabel} finalFocus={returnFocus} className="fixed left-1/2 top-1/2 z-50 max-h-[90dvh] w-[min(94vw,32rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-5 text-[var(--cortx-text-primary)] shadow-xl">
            <form onSubmit={event => {
              event.preventDefault();
              if (!valid) return;
              if (dialog === 'fork') {
                if (source.current.sessionId !== props.session.sessionId || source.current.revision !== props.session.revision) {
                  setPrepared(false); setError(t('dialogs.sessions.SessionLifecycleActions.source.changed.reopen.the.preview'));
                } else if (selected) void run(() => props.onFork(props.session, props.session.title + ' · run ' + selected.runId, selected.point));
                return;
              }
              void run(() => dialog === 'rename' ? props.onRename(props.session, renameTitle.trim())
                : dialog === 'trash' ? props.onTrash(props.session, processPolicy) : props.onDelete(props.session));
            }}>
              <Dialog.Title className="text-base font-semibold">{modalLabel}</Dialog.Title>
              <Dialog.Description className="mt-2 text-xs leading-5 text-[var(--cortx-text-muted)]">
                {dialog === 'fork' ? t('dialogs.sessions.SessionLifecycleActions.copy.history.through.the.selected.run.both.sessions.use.the.same.workspace.files.are.not.r')
                  : dialog === 'rename' ? t('dialogs.sessions.SessionLifecycleActions.change.the.title.not.the.conversation.or.workspace')
                  : dialog === 'trash' ? t('dialogs.session.trashDescription', { count: formatNumber(locale, artifacts.length) })
                  : t('dialogs.sessions.SessionLifecycleActions.this.stops.the.session.and.permanently.deletes.its.runtime.conversation.product.metadata.a')}
              </Dialog.Description>
              {dialog === 'fork' && selected && (
                <div className="my-3 space-y-2 break-words text-sm">
                  <select aria-label={t('dialogs.sessions.SessionLifecycleActions.completed.run')} className="w-full rounded border bg-inherit p-2" disabled={busy}
                    value={index} onChange={event => setIndex(Number(event.target.value))}>
                    {points.map((item, idx) => <option key={item.point.throughSequence} value={idx}>{t('dialogs.session.run', { id: item.runId, sequence: item.point.throughSequence })}</option>)}
                  </select>
                  <p>{selected.prompt}</p>
                  <p className="text-[var(--cortx-text-muted)]">{selected.answer}</p>
                </div>
              )}
              {dialog === 'rename' && <input autoFocus aria-label={t('dialogs.sessions.SessionLifecycleActions.session.title')} required disabled={busy} value={renameTitle} onChange={event => setRenameTitle(event.target.value)} className="mt-3 min-h-10 w-full rounded-lg border border-[var(--cortx-border)] bg-transparent px-3 text-sm" />}
              {dialog === 'trash' && <label className="mt-3 block text-xs font-medium">{t('dialogs.sessions.SessionLifecycleActions.running.process.policy')}
                <select disabled={busy} value={processPolicy} onChange={event => setProcessPolicy(event.target.value as 'cancel' | 'detach')} className="mt-1 min-h-10 w-full rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 text-sm">
                  <option value="cancel">{t('dialogs.sessions.SessionLifecycleActions.cancel.session.processes')}</option>
                  <option value="detach">{t('dialogs.sessions.SessionLifecycleActions.detach.processes.from.the.session')}</option>
                </select>
              </label>}
              {errorNotice}
              {busy && <p role="status" className="mt-2 text-xs">{t('dialogs.sessions.SessionLifecycleActions.working')}</p>}
              <div className="mt-4 flex justify-end gap-2">
                <button type="button" disabled={busy} onClick={close} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs">{t('dialogs.sessions.SessionLifecycleActions.cancel')}</button>
                <button disabled={busy || !valid} className={`min-h-9 rounded-lg px-3 text-xs font-medium disabled:opacity-40 ${dialog === 'rename' || dialog === 'fork' ? 'cortx-action-primary' : 'cortx-action-danger'}`}>{confirmLabel}</button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>}
      {!dialog && errorNotice}
    </div>
  );
}

function ActionButton({ children, danger = false, disabled, onClick }: { children: React.ReactNode; danger?: boolean; disabled?: boolean; onClick(): void }) {
  return <Menu.Item disabled={disabled} onClick={onClick} className={`flex min-h-8 cursor-default items-center rounded-lg px-2.5 text-left text-xs outline-none data-[disabled]:opacity-40 data-[highlighted]:bg-[var(--cortx-surface-hover)] ${danger ? 'text-[var(--cortx-status-danger)]' : 'text-[var(--cortx-text)]'}`}>{children}</Menu.Item>;
}
