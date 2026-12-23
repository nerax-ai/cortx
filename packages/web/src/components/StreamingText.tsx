import { useTranslation } from '../locales/locale';
import { MarkdownContent } from './MarkdownContent';
import { SparkIcon } from './Icons';

interface StreamingTextProps {
  text: string;
}

export function StreamingText({ text }: StreamingTextProps) {
  const t = useTranslation();
  return (
    <article className="flex gap-3">
      <div className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] text-[var(--cortx-text-secondary)]">
        <SparkIcon className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 max-w-[720px] flex-1">
        <div className="mb-1.5 flex items-center gap-2 text-[11px] text-[var(--cortx-text-tertiary)]">
          <span className="font-medium text-[var(--cortx-text-secondary)]">Cortx</span>
          <span className="flex items-center gap-1 text-[var(--cortx-status-success)]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--cortx-status-success)]" />
            {t('streaming.working')}
          </span>
        </div>
        <div className="text-[14px] leading-7 text-[var(--cortx-text-secondary)]">
          <MarkdownContent text={text} streaming />
        </div>
      </div>
    </article>
  );
}
