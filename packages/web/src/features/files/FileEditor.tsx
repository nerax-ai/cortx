import { useTranslation } from '../../locales/locale';
import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui-components/react/dialog';
import type { WorkbenchController } from '@cortx-ai/client';
import { buttonClass } from './FilesPane';
import { decodeEditableFile, EditableFileError, preserveLineEndings } from './text-edit';

export interface FileEditTarget {
  projectId: string;
  sessionId: string;
  path: string;
}

/** App-owned dialog: switching routes cannot change the owner of an open edit. */
export function FileEditor({
  controller,
  target,
  onClose,
  onSaved,
}: {
  controller: WorkbenchController;
  target: FileEditTarget;
  onClose(): void;
  onSaved(target: FileEditTarget): void;
}) {
  const t = useTranslation();
  const [base, setBase] = useState<{ content: string; revision: string }>();
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | { key: string }>();
  const [notice, setNotice] = useState<string>();
  const [needsRead, setNeedsRead] = useState(false);
  const [discard, setDiscard] = useState(false);
  const mounted = useRef(false);
  const pending = useRef(false);
  const dirty = base !== undefined && content !== base.content;
  const displayError = (reason: unknown) => reason instanceof EditableFileError ? { key: reason.translationKey } : String((reason as Error)?.message ?? reason);
  const read = async () => decodeEditableFile(await controller.downloadFile(target, { publish: false }));
  useEffect(() => {
    let current = true;
    mounted.current = true;
    void read()
      .then((value) => {
        if (current) {
          setBase(value);
          setContent(value.content);
        }
      })
      .catch((reason) => {
        if (current) setError(displayError(reason));
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!dirty && !busy) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, busy]);
  function close() {
    if (busy) return;
    if (dirty) setDiscard(true);
    else onClose();
  }
  async function verify() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const current = await read();
      if (!mounted.current) return;
      if (current.content === content) {
        setBase(current);
        setNeedsRead(false);
        setError(undefined);
        setNotice('workspace.saved.and.verified');
        onSaved(target);
      } else {
        setError(
          { key: 'workspace.the.current.file.differs.from.your.draft.your.draft.is.retained.reload.explicitly.bef' },
        );
      }
    } catch (reason) {
      if (mounted.current) setError(displayError(reason));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function reload() {
    if (pending.current || (dirty && !window.confirm(t('workspace.discard.this.draft.and.load.the.current.file')))) return;
    pending.current = true;
    setBusy(true);
    try {
      const current = await read();
      if (mounted.current) {
        setBase(current);
        setContent(current.content);
        setError(undefined);
        setNotice(undefined);
        setNeedsRead(false);
      }
    } catch (reason) {
      if (mounted.current) setError(displayError(reason));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function save() {
    if (!base || pending.current || needsRead) return;
    pending.current = true;
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      await controller.saveFile({ ...target, expectedRevision: base.revision, content }, { publish: false });
      const current = await read();
      if (!mounted.current) return;
      if (current.content !== content)
        throw new EditableFileError('The file changed after saving. Read the current file before continuing.', 'workspace.the.file.changed.after.saving.read.the.current.file.before.continuing');
      setBase(current);
      setNotice('workspace.saved.and.verified');
      onSaved(target);
    } catch (reason) {
      if (mounted.current) {
        setNeedsRead(true);
        setError(displayError(reason));
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-[var(--cortx-overlay-dialog)]" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[min(94vw,64rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4 text-[var(--cortx-text-primary)]">
          <Dialog.Title className="text-sm font-semibold">{t('workspace.edit.path', { path: target.path })}</Dialog.Title>
          <Dialog.Description className="text-xs text-[var(--cortx-text-muted)]">
            {t('workspace.utf.8.text.saves.only.the.version.you.opened.state', { state: dirty ? t('workspace.unsaved.changes') : t('workspace.no.unsaved.changes') })}
          </Dialog.Description>
          {base && (
            <textarea
              autoFocus
              aria-label={t('workspace.file.content')}
              value={content}
              disabled={busy}
              onChange={(event) => setContent(preserveLineEndings(event.target.value, base.content))}
              className="min-h-64 flex-1 resize-y rounded border border-[var(--cortx-border)] bg-transparent p-3 font-mono text-xs outline-none focus:border-[var(--cortx-border-strong)]"
            />
          )}
          {busy && <p role="status">{t('workspace.working')}</p>}
          {error && (
            <p role="alert" className="text-xs text-[var(--cortx-status-danger)]">
              {typeof error === 'string' ? error : t(error.key)}
            </p>
          )}
          {notice && (
            <p role="status" className="text-xs">
              {t(notice)}
            </p>
          )}
          {discard ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
              {t('workspace.discard.unsaved.changes')}
              <button className={buttonClass} onClick={() => setDiscard(false)}>
                {t('workspace.keep.editing')}
              </button>
              <button className={buttonClass} onClick={onClose}>
                {t('workspace.discard.and.close')}
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button className={buttonClass} disabled={busy || !dirty || needsRead} onClick={() => void save()}>
                {t('workspace.save.file')}
              </button>
              {needsRead && (
                <button className={buttonClass} disabled={busy} onClick={() => void verify()}>
                  {t('workspace.verify.saved.content')}
                </button>
              )}
              <button className={buttonClass} disabled={busy} onClick={() => void reload()}>
                {t('workspace.reload.file')}
              </button>
              <button className={buttonClass} disabled={busy} onClick={close}>
                {t('workspace.close.editor')}
              </button>
            </div>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
