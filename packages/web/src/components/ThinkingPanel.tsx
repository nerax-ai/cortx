import { formatNumber, useLocale, useTranslation } from '../locales/locale';
import { useState } from 'react';
import { ChevronIcon, SparkIcon } from './Icons';

interface ThinkingPanelProps {
  content: string;
  defaultOpen?: boolean;
}

export function ThinkingPanel({ content, defaultOpen = false }: ThinkingPanelProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[11px] text-[var(--cortx-text-tertiary)] transition-colors hover:bg-[var(--cortx-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cortx-focus-ring)]"
      >
        <SparkIcon className="h-3.5 w-3.5 text-[var(--cortx-text-faint)]" />
        <span className="font-medium text-[var(--cortx-text-secondary)]">{t('message.reasoning')}</span>
        <span className="ml-1 text-[var(--cortx-text-faint)]">{t('message.characters', { count: formatNumber(locale, content.length) })}</span>
        <ChevronIcon open={open} className="ml-auto h-3.5 w-3.5 text-[var(--cortx-text-faint)]" />
      </button>
      {open && (
        <div className="max-h-64 overflow-y-auto border-t border-[var(--cortx-border)] bg-[var(--cortx-surface-panel-60)] px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap text-[var(--cortx-text-tertiary)]">
          {content}
        </div>
      )}
    </div>
  );
}
