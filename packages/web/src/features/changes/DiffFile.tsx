import { useTranslation } from '../../locales/locale';
import { useMemo, useState } from 'react';
import type { PortableChangedFile, PortableDiffLine } from '@cortx-ai/sdk';

const INITIAL_DIFF_LINES = 160;

interface DiffFileProps {
  file: PortableChangedFile;
  mode: 'unified' | 'split';
  onOpenFile(path: string, line?: number): void;
  onOpenTurn?(source: PortableChangedFile['sources'][number]): void;
}

export function DiffFile({ file, mode, onOpenFile, onOpenTurn }: DiffFileProps) {
  const t = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => file.hunks.flatMap((hunk) => hunk.lines.map((line) => ({ line, hunk }))), [file.hunks]);
  const visible = expanded ? lines : lines.slice(0, INITIAL_DIFF_LINES);

  return (
    <article className="overflow-hidden rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)]" data-resource-key={file.resource.id}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cortx-border)] px-3 py-2">
        <button type="button" onClick={() => onOpenFile(file.path)} className="min-h-9 text-left font-mono text-xs font-semibold text-[var(--cortx-text-primary)] hover:underline">
          {file.path}
        </button>
        <div className="flex items-center gap-2 text-xs">
          <span className="rounded bg-[var(--cortx-status-success-soft)] px-2 py-1 text-[var(--cortx-status-success)]">+{file.additions}</span>
          <span className="rounded bg-[var(--cortx-status-danger-soft)] px-2 py-1 text-[var(--cortx-status-danger)]">−{file.deletions}</span>
          <span className="rounded bg-[var(--cortx-surface-hover)] px-2 py-1 text-[var(--cortx-text-tertiary)]">{file.status}</span>
        </div>
      </header>
      {file.binary ? (
        <p className="p-3 text-sm text-[var(--cortx-text-tertiary)]">{t('workspace.binary.change.open.the.file.for.a.safe.preview')}</p>
      ) : mode === 'split' ? (
        <div className="grid grid-cols-2 overflow-x-auto font-mono text-xs" aria-label={t('workspace.split.diff.for.path', { path: file.path })}>
          <div className="min-w-0 border-r border-[var(--cortx-border)]">{visible.map(({ line }, index) => <SplitLine key={`old-${index}`} line={line} side="old" />)}</div>
          <div className="min-w-0">{visible.map(({ line }, index) => <SplitLine key={`new-${index}`} line={line} side="new" />)}</div>
        </div>
      ) : (
        <div className="overflow-x-auto font-mono text-xs" aria-label={t('workspace.unified.diff.for.path', { path: file.path })}>
          {visible.map(({ line, hunk }, index) => (
            <button
              type="button"
              key={`${hunk.hunkId}:${index}`}
              onClick={() => onOpenFile(file.path, line.newLine ?? line.oldLine)}
              className={`grid min-h-6 w-full grid-cols-[3rem_3rem_1fr] text-left ${lineClass(line.kind)}`}
            >
              <span className="select-none px-2 text-right text-[var(--cortx-text-faint)]">{line.oldLine ?? ''}</span>
              <span className="select-none px-2 text-right text-[var(--cortx-text-faint)]">{line.newLine ?? ''}</span>
              <span className="whitespace-pre px-2">{prefix(line.kind)}{line.text}</span>
            </button>
          ))}
        </div>
      )}
      {lines.length > INITIAL_DIFF_LINES && (
        <button type="button" onClick={() => setExpanded((value) => !value)} className="m-2 min-h-9 rounded-lg px-3 text-xs font-medium text-[var(--cortx-text-secondary)] hover:bg-[var(--cortx-surface-hover)]">
          {expanded ? t('workspace.show.less') : t('workspace.show.count.more.lines', { count: lines.length - INITIAL_DIFF_LINES })}
        </button>
      )}
      {file.sources.length > 0 && (
        <footer className="flex flex-wrap gap-2 border-t border-[var(--cortx-border)] px-3 py-2 text-xs text-[var(--cortx-text-tertiary)]">
          {file.sources.map((source, index) => (
            <button type="button" key={`${source.sessionId}:${source.turnId}:${source.producingActionId}:${index}`} onClick={() => onOpenTurn?.(source)} className="min-h-8 rounded px-2 hover:bg-[var(--cortx-surface-hover)] hover:text-[var(--cortx-text-primary)]">
              {t('workspace.path.touched.in.turn.id', { id: source.turnId ?? '?' })}{source.producingActionId ? ` · ${source.producingActionId}` : ''}
            </button>
          ))}
        </footer>
      )}
    </article>
  );
}

function SplitLine({ line, side }: { line: PortableDiffLine; side: 'old' | 'new' }) {
  const visible = line.kind === 'context' || (side === 'old' ? line.kind === 'remove' : line.kind === 'add');
  return (
    <div className={`grid min-h-6 grid-cols-[3rem_1fr] ${visible ? lineClass(line.kind) : 'bg-[var(--cortx-surface-soft)]'}`}>
      <span className="select-none px-2 text-right text-[var(--cortx-text-faint)]">{visible ? side === 'old' ? line.oldLine ?? '' : line.newLine ?? '' : ''}</span>
      <span className="whitespace-pre px-2">{visible ? `${prefix(line.kind)}${line.text}` : ''}</span>
    </div>
  );
}

function lineClass(kind: PortableDiffLine['kind']): string {
  return kind === 'add' ? 'bg-[var(--cortx-status-success-soft)] text-[var(--cortx-status-success)]' : kind === 'remove' ? 'bg-[var(--cortx-status-danger-soft)] text-[var(--cortx-status-danger)]' : 'bg-[var(--cortx-surface-panel)] text-[var(--cortx-text-secondary)]';
}

function prefix(kind: PortableDiffLine['kind']): string {
  return kind === 'add' ? '+' : kind === 'remove' ? '-' : ' ';
}
