import { useTranslation } from '../locales/locale';
import { useMemo, type ReactNode } from 'react';

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;
type HeadingTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';

type MarkdownBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; level: HeadingLevel; text: string }
  | { type: 'code'; language: string; code: string }
  | { type: 'list'; ordered: boolean; items: Array<{ text: string; checked?: boolean }> }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'quote'; text: string }
  | { type: 'math'; source: string }
  | { type: 'image'; alt: string; source: string }
  | { type: 'hr' };

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 1 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isTableRow(line: string): boolean {
  return line.includes('|') && splitTableRow(line).length > 1;
}

function parseMarkdown(text: string): MarkdownBlock[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: Array<{ text: string; checked?: boolean }> } | null = null;
  let code: { language: string; lines: string[] } | null = null;

  function flushParagraph() {
    if (paragraph.length === 0) return;
    blocks.push({ type: 'paragraph', text: paragraph.join('\n').trimEnd() });
    paragraph = [];
  }

  function flushList() {
    if (!list) return;
    blocks.push({ type: 'list', ordered: list.ordered, items: list.items });
    list = null;
  }

  function flushCode() {
    if (!code) return;
    blocks.push({ type: 'code', language: code.language, code: code.lines.join('\n') });
    code = null;
  }

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmed = line.trim();

    if (code) {
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        flushCode();
      } else {
        code.lines.push(line);
      }
      continue;
    }

    const fence = trimmed.match(/^(```|~~~)\s*([A-Za-z0-9_-]+)?\s*$/);
    if (fence) {
      flushParagraph();
      flushList();
      code = { language: fence[2] ?? '', lines: [] };
      continue;
    }

    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }

    if (trimmed === '$$') {
      flushParagraph();
      flushList();
      const math: string[] = [];
      lineIndex++;
      while (lineIndex < lines.length && lines[lineIndex].trim() !== '$$') {
        math.push(lines[lineIndex]);
        lineIndex++;
      }
      blocks.push({ type: 'math', source: math.join('\n').trim() });
      continue;
    }

    const image = trimmed.match(/^!\[([^\]\n]*)\]\(([^)]+)\)$/);
    if (image) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'image', alt: image[1], source: image[2].trim() });
      continue;
    }

    if (
      isTableRow(trimmed) &&
      lineIndex + 1 < lines.length &&
      isTableSeparator(lines[lineIndex + 1].trim())
    ) {
      flushParagraph();
      flushList();
      const headers = splitTableRow(trimmed);
      const rows: string[][] = [];
      lineIndex += 2;
      while (lineIndex < lines.length && lines[lineIndex].trim() && isTableRow(lines[lineIndex])) {
        rows.push(splitTableRow(lines[lineIndex]));
        lineIndex++;
      }
      lineIndex--;
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'heading', level: heading[1].length as HeadingLevel, text: heading[2] });
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'hr' });
      continue;
    }

    const unordered = trimmed.match(/^[-*]\s+(.+)$/);
    const ordered = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const nextOrdered = Boolean(ordered);
      if (!list || list.ordered !== nextOrdered) flushList();
      if (!list) list = { ordered: nextOrdered, items: [] };
      const text = (ordered ?? unordered)![1];
      const task = text.match(/^\[([ xX])\]\s+(.+)$/);
      list.items.push(task ? { text: task[2], checked: task[1].toLowerCase() === 'x' } : { text });
      continue;
    }

    if (trimmed.startsWith('>')) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'quote', text: trimmed.replace(/^>\s?/, '') });
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  flushCode();
  flushParagraph();
  flushList();
  return blocks;
}

function isSafeHref(href: string): boolean {
  return /^(https?:|mailto:|\/|#)/i.test(href);
}

function isSafeImageSource(source: string): boolean {
  if (source.startsWith('/') && !source.startsWith('//')) return true;
  try {
    const url = new URL(source);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function inline(text: string, t: ReturnType<typeof useTranslation>): ReactNode[] {
  const nodes: ReactNode[] = [];
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\$[^$\n]+\$|\[[^\]\n]+\]\([^)]+\))/g).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    if (part.startsWith('`') && part.endsWith('`')) {
      nodes.push(
        <code key={index} className="rounded bg-[var(--cortx-surface-hover)] px-1 py-0.5 font-mono text-[0.92em] text-[var(--cortx-text-secondary)]">
          {part.slice(1, -1)}
        </code>,
      );
    } else if (part.startsWith('**') && part.endsWith('**')) {
      nodes.push(<strong key={index} className="font-semibold text-[var(--cortx-text-primary)]">{part.slice(2, -2)}</strong>);
    } else if (part.startsWith('$') && part.endsWith('$')) {
      const source = part.slice(1, -1).trim();
      nodes.push(<span key={index} role="math" aria-label={t('markdown.math', { source })} className="rounded bg-[var(--cortx-surface-hover)] px-1 py-0.5 font-serif italic text-[var(--cortx-text-secondary)]">{source}</span>);
    } else {
      const link = part.match(/^\[([^\]\n]+)\]\(([^)]+)\)$/);
      if (link && isSafeHref(link[2])) {
        nodes.push(
          <a key={index} href={link[2]} className="font-medium text-[var(--cortx-status-info)] underline decoration-sky-300 underline-offset-2">
            {link[1]}
          </a>,
        );
      } else {
        nodes.push(part);
      }
    }
  }
  return nodes;
}

function headingClass(level: HeadingLevel): string {
  if (level === 1) return 'text-xl font-semibold tracking-tight text-[var(--cortx-text-primary)]';
  if (level === 2) return 'text-lg font-semibold tracking-tight text-[var(--cortx-text-primary)]';
  if (level === 3) return 'text-base font-semibold text-[var(--cortx-text-primary)]';
  if (level === 4) return 'text-sm font-semibold text-[var(--cortx-text-primary)]';
  if (level === 5) return 'text-sm font-medium text-[var(--cortx-text-secondary)]';
  return 'text-xs font-semibold uppercase tracking-[0.08em] text-[var(--cortx-text-tertiary)]';
}

export function MarkdownContent({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const t = useTranslation();
  const blocks = useMemo(() => parseMarkdown(text), [text]);

  return (
    <div className="space-y-3 break-words">
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          const Tag = (`h${block.level}`) as HeadingTag;
          const className = headingClass(block.level);
          return <Tag key={index} className={className}>{inline(block.text, t)}</Tag>;
        }
        if (block.type === 'code') {
          return (
            <div key={index} className="overflow-hidden rounded-lg border border-[var(--cortx-terminal-border)] cortx-terminal-surface">
              {block.language && (
                <div className="border-b border-[var(--cortx-terminal-border)] px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--cortx-text-faint)]">
                  {block.language}
                </div>
              )}
              <pre className="overflow-x-auto p-3 text-xs leading-5 text-[var(--cortx-terminal-text)]">
                <code>{block.code}</code>
              </pre>
            </div>
          );
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag key={index} className={`space-y-1 pl-5 ${block.ordered ? 'list-decimal' : 'list-disc'}`}>
              {block.items.map((item, itemIndex) => <li key={itemIndex} className={item.checked !== undefined ? 'flex list-none items-start gap-2' : undefined}>{item.checked !== undefined && <input type="checkbox" checked={item.checked} readOnly aria-label={t(item.checked ? 'markdown.completed' : 'markdown.incomplete')} className="mt-1" />}{inline(item.text, t)}</li>)}
            </Tag>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={index} className="overflow-x-auto rounded-lg border border-[var(--cortx-border)]">
              <table className="min-w-full border-collapse text-sm">
                <thead className="bg-[var(--cortx-surface-soft)] text-[var(--cortx-text-secondary)]">
                  <tr>
                    {block.headers.map((header, headerIndex) => (
                      <th key={headerIndex} className="border-b border-[var(--cortx-border)] px-3 py-2 text-left font-semibold">
                        {inline(header, t)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex} className="border-t border-[var(--cortx-border-subtle)]">
                      {block.headers.map((_, cellIndex) => (
                        <td key={cellIndex} className="px-3 py-2 align-top text-[var(--cortx-text-secondary)]">
                          {inline(row[cellIndex] ?? '', t)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.type === 'quote') {
          return (
            <blockquote key={index} className="border-l-2 border-[var(--cortx-border-strong)] pl-3 text-[var(--cortx-text-tertiary)]">
              {inline(block.text, t)}
            </blockquote>
          );
        }
        if (block.type === 'math') {
          return <div key={index} role="math" aria-label={t('markdown.math', { source: block.source })} className="overflow-x-auto rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] px-4 py-3 text-center font-serif italic text-[var(--cortx-text-secondary)]">{block.source}</div>;
        }
        if (block.type === 'image') {
          if (!isSafeImageSource(block.source)) return <p key={index} role="note" className="rounded-lg border border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] px-3 py-2 text-sm text-[var(--cortx-status-attention)]">{t('markdown.imageUnavailable', { description: block.alt || t('markdown.missingDescription') })}</p>;
          return <figure key={index} className="overflow-hidden rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)]"><img src={block.source} alt={block.alt} loading="lazy" referrerPolicy="no-referrer" className="max-h-[32rem] w-full object-contain" />{block.alt && <figcaption className="border-t border-[var(--cortx-border)] px-3 py-2 text-xs text-[var(--cortx-text-tertiary)]">{block.alt}</figcaption>}</figure>;
        }
        if (block.type === 'hr') {
          return <hr key={index} className="border-[var(--cortx-border)]" />;
        }
        return (
          <p key={index} className="whitespace-pre-wrap leading-7">
            {inline(block.text, t)}
            {streaming && index === blocks.length - 1 && (
              <span className="ml-1 inline-block h-4 w-1.5 animate-pulse rounded-sm bg-[var(--cortx-status-success)] align-text-bottom" />
            )}
          </p>
        );
      })}
      {streaming && blocks.length === 0 && (
        <span className="inline-block h-4 w-1.5 animate-pulse rounded-sm bg-[var(--cortx-status-success)] align-text-bottom" />
      )}
    </div>
  );
}
