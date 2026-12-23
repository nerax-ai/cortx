import { formatNumber, useLocale, useTranslation } from '../locales/locale';
import { memo } from 'react';
import { MarkdownContent } from './MarkdownContent';
import { CortxMark } from './Icons';
import { ThinkingPanel } from './ThinkingPanel';
import { ExtensionRenderer } from '../workbench/extension-host';

interface MessageBubbleProps {
  role: string;
  content: string;
  thinking?: string;
  source?: 'prompt' | 'follow_up';
  duration?: number;
}

export const MessageBubble = memo(function MessageBubble({ role, content, thinking, source, duration }: MessageBubbleProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const isUser = role === 'user';
  const label = isUser ? t('message.you') : 'Cortx';

  return (
    <article className={`group flex gap-3 ${isUser ? 'justify-end' : 'justify-start'}`}>
      {!isUser && (
        <div className="grid h-6 w-6 shrink-0 place-items-center text-[var(--cortx-text-primary)]">
          <CortxMark className="h-5 w-5" />
        </div>
      )}
      <div className={`min-w-0 ${isUser ? 'max-w-[min(620px,88%)]' : 'max-w-[720px] flex-1'}`}>
        <div
          className={isUser && source !== 'follow_up' ? 'sr-only' : `mb-1.5 flex min-h-6 items-center gap-2 text-[11px] text-[var(--cortx-text-tertiary)] ${isUser ? 'justify-end' : ''}`}
        >
          <span className="text-xs font-semibold text-[var(--cortx-text-primary)]">{label}</span>
          {isUser && source === 'follow_up' && (
            <span className="rounded-full border border-[var(--cortx-border)] px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-[0.08em] text-[var(--cortx-text-faint)]">
              {t('message.followup')}
            </span>
          )}
          {duration != null && duration > 0 && <span className="font-mono text-[var(--cortx-text-faint)]">{t('progress.seconds', { count: formatNumber(locale, duration, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}</span>}
        </div>
        <div className="space-y-3">
          {!isUser && thinking && <ThinkingPanel content={thinking} />}
          {content && (
            <div
              className={
                isUser
                  ? 'rounded-2xl bg-[var(--cortx-surface-soft)] px-4 py-2.5 text-[14px] leading-6 text-[var(--cortx-text-primary)]'
                  : 'text-[15px] leading-7 text-[var(--cortx-text-secondary)]'
              }
            >
              <ExtensionRenderer kind="message" match={role} projection={{ event: isUser ? { type: 'user_message', message: content } : { type: 'text', content } }} fallback={<MarkdownContent text={content} />} />
            </div>
          )}
        </div>
      </div>
    </article>
  );
});
