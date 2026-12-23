import { useTranslation } from '../../locales/locale';
import { useRef, useState } from 'react';
import { Popover } from '@base-ui-components/react/popover';
import { PaperclipIcon } from '../../components/Icons';
import type { ComposerAttachment } from './attachments';

export function AttachmentTray({ busy, error, onUpload, onAdd }: {
  busy: boolean;
  error: string | null;
  onUpload(files: FileList): void;
  onAdd(attachment: ComposerAttachment): void;
}) {
  const t = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [path, setPath] = useState('');
  const [start, setStart] = useState('1');
  const [end, setEnd] = useState('1');
  return <>
    <input ref={inputRef} type="file" multiple className="hidden" onChange={(event) => { if (event.target.files?.length) onUpload(event.target.files); event.target.value = ''; }} />
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger aria-label={t('dialogs.composer.AttachmentTray.open.attachments.and.input.actions')} title={t('dialogs.composer.AttachmentTray.attach.files.url.or.code')} className="attach-trigger grid place-items-center rounded-lg">
        <PaperclipIcon className="h-4 w-4" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={8} collisionPadding={12} className="z-[100]">
          <Popover.Popup aria-label={t('dialogs.composer.AttachmentTray.attach.context')} className="max-h-[min(55dvh,var(--available-height))] overflow-y-auto w-[min(420px,calc(100vw-32px))] rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-3 shadow-xl">
            <div className="flex items-center justify-between"><h3 className="text-xs font-semibold text-[var(--cortx-text-primary)]">{t('dialogs.composer.AttachmentTray.attach.context')}</h3><button type="button" onClick={() => setOpen(false)} className="rounded px-2 py-1 text-xs text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-hover)]">{t('dialogs.composer.AttachmentTray.close')}</button></div>
            <button type="button" disabled={busy} onClick={() => inputRef.current?.click()} className="mt-3 min-h-9 w-full rounded-lg border border-[var(--cortx-border)] px-3 text-left text-xs font-medium text-[var(--cortx-text-secondary)] disabled:opacity-40">{t('dialogs.composer.AttachmentTray.upload.files.images.or.screenshots')}</button>
            <form onSubmit={(event) => { event.preventDefault(); const value = url.trim(); if (!value) return; try { const parsed = new URL(value); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(); onAdd({ id: crypto.randomUUID(), kind: 'url', label: parsed.hostname, reference: parsed.href }); setUrl(''); setOpen(false); } catch { /* Native URL validation retains focus. */ } }} className="mt-3 flex gap-2"><input type="url" required aria-label={t('dialogs.composer.AttachmentTray.attachment.url')} placeholder="https://…" value={url} onChange={(event) => setUrl(event.target.value)} className={inputClass + ' flex-1'} /><button className={buttonClass}>{t('dialogs.composer.AttachmentTray.add.url')}</button></form>
            <form onSubmit={(event) => { event.preventDefault(); if (!path.trim()) return; const first = Math.max(1, Number.parseInt(start, 10) || 1); const last = Math.max(first, Number.parseInt(end, 10) || first); onAdd({ id: crypto.randomUUID(), kind: 'code-range', label: path.trim(), reference: `${path.trim()}:L${first}-L${last}` }); setPath(''); setOpen(false); }} className="mt-3 grid grid-cols-[minmax(0,1fr)_44px_44px_auto] gap-2"><input required aria-label={t('dialogs.composer.AttachmentTray.code.range.path')} placeholder="src/file.ts" value={path} onChange={(event) => setPath(event.target.value)} className={inputClass} /><input aria-label={t('dialogs.composer.AttachmentTray.start.line')} inputMode="numeric" value={start} onChange={(event) => setStart(event.target.value)} className={inputClass} /><input aria-label={t('dialogs.composer.AttachmentTray.end.line')} inputMode="numeric" value={end} onChange={(event) => setEnd(event.target.value)} className={inputClass} /><button className={buttonClass}>{t('dialogs.composer.AttachmentTray.add')}</button></form>
            {error && <p role="alert" className="mt-2 text-xs text-[var(--cortx-status-danger)]">{error}</p>}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  </>;
}

export function AttachmentList({ attachments, onRemove }: {
  attachments: readonly ComposerAttachment[];
  onRemove(id: string): void;
}) {
  const t = useTranslation();
  if (!attachments.length) return null;
  return <div className="mx-3 mt-3 flex flex-wrap gap-1.5">{attachments.map((attachment) => <span key={attachment.id} className="inline-flex max-w-full items-center gap-1 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] px-2 py-1 text-[11px] text-[var(--cortx-text-secondary)]"><span className="truncate">{attachment.kind}: {attachment.label}</span><button type="button" aria-label={t('dialogs.attachment.remove', { label: attachment.label })} onClick={() => onRemove(attachment.id)} className="text-[var(--cortx-text-faint)] hover:text-[var(--cortx-status-danger)]">×</button></span>)}</div>;
}

const inputClass = 'min-h-9 min-w-0 rounded-lg border border-[var(--cortx-border-strong)] px-2 text-xs outline-none focus:border-[var(--cortx-border-strong)]';
const buttonClass = 'min-h-9 whitespace-nowrap rounded-lg cortx-action-primary px-3 text-xs font-medium';
