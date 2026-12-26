import { formatNumber, useLocale, useTranslation } from '../../locales/locale';
import type { WorkbenchController, WorkbenchControllerSnapshot } from '@cortx-ai/client';
import type { PortableWorkspaceEntry, PortableWorkspacePreview } from '@cortx-ai/sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MarkdownContent } from '../../components/MarkdownContent';
import { SurfaceState } from '../../design-system/SurfaceState';
import { sandboxedActiveDocument } from '../conversation/sanitize';

interface FilesPaneProps {
  onEditFile?: (target: { projectId: string; sessionId: string; path: string }) => void;
  controller: WorkbenchController;
  snapshot: WorkbenchControllerSnapshot;
  projectId: string;
  sessionId: string;
}

export function FilesPane({ controller, snapshot, projectId, sessionId, onEditFile }: FilesPaneProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [path, setPath] = useState('');
  const [selected, setSelected] = useState<PortableWorkspaceEntry | null>(null);
  const [draftPath, setDraftPath] = useState('');
  const [destination, setDestination] = useState('');
  const [localError, setLocalError] = useState<string>();
  const lifetime = useRef(0);
  const files = snapshot.files;

  useEffect(() => {
    lifetime.current++;
    controller.selectWorkspace({ projectId, sessionId });
    const initial = controller.getSnapshot();
    const current = initial.files;
    setPath(current?.path ?? '');
    setSelected(current?.entries.find(entry => entry.path === current.selection?.path) ?? null);
    setDraftPath('');
    setDestination('');
    setLocalError(undefined);
    // Explicit navigation already loaded this directory (or its typed error).
    // Do not erase either by starting another request on mount.
    if (!current && !initial.error) void controller.listFiles({ projectId, sessionId, path: '' }).catch(() => undefined);
    return () => { lifetime.current++; };
  }, [controller, projectId, sessionId]);

  useEffect(() => {
    setSelected(previous => previous && files?.path === parentPath(previous.path)
      ? files.entries.find(entry => entry.path === previous.path) ?? null : previous);
  }, [files]);

  useEffect(() => {
    // Consume a changed navigation target, not every cloned snapshot. A later
    // preview response must not overwrite a newer tree click with an old target.
    if (files?.selection) {
      setPath(files.path);
      setSelected(files.selection.state === 'missing' ? null : files.entries.find(entry => entry.path === files.selection!.path) ?? null);
    }
  }, [files?.path, files?.selection?.path, files?.selection?.state]);

  function run(operation: () => Promise<unknown>) {
    const owner = lifetime.current;
    setLocalError(undefined);
    void operation().catch(error => { if (owner === lifetime.current) setLocalError(String(error.message ?? error)); });
  }

  async function load(nextPath: string, selectedPath?: string) {
    setPath(nextPath);
    await controller.listFiles({ projectId, sessionId, path: nextPath, selectedPath });
  }

  async function open(entry: PortableWorkspaceEntry) {
    setSelected(entry);
    if (entry.kind === 'directory') await load(entry.path);
    else await controller.previewFile({ projectId, sessionId, path: entry.path });
  }

  async function create(kind: 'file' | 'directory') {
    if (!draftPath.trim()) return;
    const owner = lifetime.current;
    await controller.createFile({ projectId, sessionId, path: joinPath(path, draftPath.trim()), kind, content: kind === 'file' ? '' : undefined });
    if (owner !== lifetime.current) return;
    setDraftPath('');
    await load(path);
  }

  async function rename() {
    if (!selected || !draftPath.trim()) return;
    const owner = lifetime.current;
    const result = await controller.renameFile({
      projectId, sessionId, path: selected.path, name: draftPath.trim(), expectedRevision: selected.revision,
    });
    if (owner !== lifetime.current) return;
    setDraftPath('');
    setSelected(result.entry ?? null);
    await load(path, result.entry?.path);
  }

  async function move() {
    if (!selected || !destination.trim()) return;
    const owner = lifetime.current;
    const result = await controller.moveFile({
      projectId, sessionId, path: selected.path, destination: destination.trim(), expectedRevision: selected.revision,
    });
    if (owner !== lifetime.current) return;
    setDestination('');
    setSelected(result.entry ?? null);
    await load(path, result.entry?.path);
  }

  async function trash() {
    if (!selected) return;
    const owner = lifetime.current;
    await controller.trashFile({ projectId, sessionId, path: selected.path, expectedRevision: selected.revision });
    if (owner !== lifetime.current) return;
    setSelected(null);
    await load(path);
  }

  async function upload(file: File) {
    const owner = lifetime.current;
    const contentBase64 = await fileBase64(file);
    if (owner !== lifetime.current) return;
    await controller.uploadFile({
      projectId,
      sessionId,
      path: joinPath(path, file.name),
      mediaType: file.type || 'application/octet-stream',
      contentBase64,
    });
    if (owner === lifetime.current) await load(path);
  }

  async function download() {
    if (!selected || selected.kind !== 'file') return;
    const owner = lifetime.current;
    const value = await controller.downloadFile({ projectId, sessionId, path: selected.path });
    if (owner !== lifetime.current) return;
    saveBase64(value.contentBase64, value.mediaType ?? 'application/octet-stream', selected.name);
  }

  const selectionStatus = selected && files?.selection?.path === selected.path ? files.selection.state : undefined;
  return (
    <section aria-label={t('workspace.workspace.files')} className="flex h-full min-h-0 flex-col bg-[var(--cortx-surface-panel)]">
      <PaneHeader title={t('workspace.files')} detail={path || '/'} onRefresh={() => run(() => load(path, selected?.path))} />
      <div className="flex flex-wrap gap-1.5 border-b border-[var(--cortx-border)] p-2">
        <button type="button" disabled={!path} onClick={() => run(() => load(parentPath(path)))} className={buttonClass}>{t('workspace.up')}</button>
        <input aria-label={t('workspace.new.file.or.folder.name')} value={draftPath} onChange={(event) => setDraftPath(event.target.value)} placeholder={t('workspace.name')} className={inputClass} />
        <button type="button" onClick={() => run(() => create('file'))} className={buttonClass}>{t('workspace.new.file')}</button>
        <button type="button" onClick={() => run(() => create('directory'))} className={buttonClass}>{t('workspace.new.folder')}</button>
        <label className={`${buttonClass} cursor-pointer`}>
          {t('workspace.upload')}
          <input type="file" className="sr-only" onChange={(event) => { const file = event.target.files?.[0]; if (file) run(() => upload(file)); }} />
        </label>
      </div>
      <div className={`grid min-h-0 flex-1 ${selected ? 'grid-rows-[minmax(100px,38%)_minmax(0,1fr)]' : 'grid-rows-[minmax(0,1fr)_auto]'}`}>
        <div className="min-h-0 overflow-y-auto border-b border-[var(--cortx-border)] p-2" role="tree" aria-label={t('workspace.file.tree')}>
          {files?.entries.map((entry) => (
            <button
              type="button"
              role="treeitem"
              aria-selected={selected?.path === entry.path}
              key={entry.path}
              onClick={() => run(() => open(entry))}
              className={`flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-xs ${selected?.path === entry.path ? 'bg-[var(--cortx-surface-active)] text-[var(--cortx-text-primary)]' : 'hover:bg-[var(--cortx-surface-hover)]'}`}
            >
              <span aria-hidden="true">{entry.kind === 'directory' ? '▸' : '·'}</span>
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              {entry.size !== undefined && <span className="text-[10px] text-[var(--cortx-text-muted)]">{formatBytes(locale, entry.size)}</span>}
            </button>
          ))}
          {files?.nextCursor && (
            <button type="button" className={`${buttonClass} mt-2 w-full`} onClick={() => run(() => controller.listFiles({ projectId, sessionId, path, cursor: files.nextCursor, append: true }))}>
              {t('workspace.load.more')}
            </button>
          )}
          {files && files.entries.length === 0 && <Empty label={t('workspace.this.directory.is.empty')} />}
        </div>
        <div className="min-h-0 overflow-y-auto p-3">
          {selectionStatus === 'changed' && <div role="status" className="mb-2 text-xs text-[var(--cortx-status-attention)]">{t('workspace.selection.changed.on.refresh.preview.the.current.revision.before.mutating')}</div>}
          {selected && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              <code className="min-w-0 flex-1 truncate text-[11px]">{selected.path}</code>
              <input aria-label={t('workspace.move.destination')} value={destination} onChange={(event) => setDestination(event.target.value)} placeholder={t('workspace.destination')} className={inputClass} />
              <button type="button" onClick={() => run(rename)} className={buttonClass}>{t('workspace.rename')}</button>
              <button type="button" onClick={() => run(move)} className={buttonClass}>{t('workspace.move')}</button>
              <button type="button" onClick={() => run(download)} disabled={selected.kind !== 'file'} className={buttonClass}>{t('workspace.download')}</button>
              {onEditFile && <button type="button" disabled={selected.kind !== 'file'} onClick={() => onEditFile({ projectId, sessionId, path: selected.path })} className={buttonClass}>{t('workspace.edit.text')}</button>}
              <button type="button" onClick={() => run(trash)} className={`${buttonClass} text-[var(--cortx-status-danger)]`}>{t('workspace.trash')}</button>
            </div>
          )}
          <FilePreview preview={selected?.path === snapshot.preview?.path ? snapshot.preview : null} />
        </div>
      </div>
      {(localError || snapshot.error) && <RecoveryError error={localError ?? snapshot.error!.message} retry={() => run(() => load(path, selected?.path))} />}
    </section>
  );
}

export function FilePreview({ preview }: { preview: PortableWorkspacePreview | null }) {
  const t = useTranslation();
  const { locale } = useLocale();
  const imageUrl = useMemo(() => preview?.contentBase64 ? `data:${preview.mediaType};base64,${preview.contentBase64}` : undefined, [preview]);
  if (!preview) return <Empty label={t('workspace.select.a.file.to.preview.it.safely')} />;
  if (preview.renderer.kind === 'markdown' && typeof preview.content === 'string') return <MarkdownContent text={preview.content} />;
  if (preview.renderer.kind === 'structured') return <pre className="overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(preview.content, null, 2)}</pre>;
  if (preview.renderer.kind === 'image' && imageUrl) return <img src={imageUrl} alt={preview.path} className="max-h-full max-w-full object-contain" />;
  if (preview.renderer.kind === 'media' && imageUrl) return <video controls src={imageUrl} className="max-w-full" />;
  if (preview.renderer.kind === 'active' && typeof preview.content === 'string') {
    const srcDoc = sandboxedActiveDocument(preview.content, "img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'");
    return <iframe title={preview.path} sandbox="" {...({ credentialless: '' } as object)} srcDoc={srcDoc} className="h-full min-h-48 w-full border-0" />;
  }
  if (preview.renderer.kind === 'binary') {
    return <div className="rounded-lg bg-[var(--cortx-surface-soft)] p-3 text-xs">{t('workspace.binary.file.details', { size: formatBytes(locale, preview.size), mediaType: preview.mediaType })}</div>;
  }
  return <pre className="overflow-auto whitespace-pre-wrap text-xs leading-5">{String(preview.content ?? '')}</pre>;
}

export function PaneHeader({ title, detail, onRefresh }: { title: string; detail?: string; onRefresh?: () => void }) {
  const t = useTranslation();
  return (
    <header className="flex min-h-12 items-center gap-2 border-b border-[var(--cortx-border)] pl-3 pr-12">
      <div className="min-w-0 flex-1"><h2 className="text-sm font-semibold">{title}</h2>{detail && <div className="truncate text-[10px] text-[var(--cortx-text-muted)]">{detail}</div>}</div>
      {onRefresh && <button type="button" className={buttonClass} onClick={onRefresh}>{t('workspace.refresh')}</button>}
    </header>
  );
}

export function Empty({ label }: { label: string }) {
  return <p className="p-3 text-center text-xs text-[var(--cortx-text-tertiary)]">{label}</p>;
}
export function RecoveryError({ error, retry }: { error: string; retry: () => void }) {
  const t = useTranslation();
  return <SurfaceState state="failed" title={error} detail={t('workspace.the.latest.operation.failed')} safeContent={t('workspace.visible.content.remains.available.at.its.last.safe.revision')} action={<button type="button" className={buttonClass} onClick={retry}>{t('workspace.retry')}</button>} compact className="m-2" />;
}

export const buttonClass = 'cortx-compact-target min-h-8 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-2 text-[11px] hover:bg-[var(--cortx-surface-hover)] disabled:opacity-40';
export const inputClass = 'min-h-8 min-w-0 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-2 text-[11px] outline-none focus:border-[var(--cortx-border-strong)]';

function joinPath(parent: string, child: string) { return [parent.replace(/\/$/, ''), child.replace(/^\//, '')].filter(Boolean).join('/'); }
function parentPath(path: string) { return path.split('/').slice(0, -1).join('/'); }
function formatBytes(locale: string, value: number) { return value < 1024 ? `${formatNumber(locale, value)} B` : `${formatNumber(locale, value / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`; }

async function fileBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function saveBase64(content: string, mediaType: string, name: string) {
  if (typeof document === 'undefined') return;
  const bytes = Uint8Array.from(atob(content), (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}
