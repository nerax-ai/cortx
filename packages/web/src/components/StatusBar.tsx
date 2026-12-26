import { formatNumber, useLocale, useTranslation } from '../locales/locale';
import type { AgentStatus, TokenUsage, WebRuntimeSessionInfo } from '@cortx-ai/client';
import { statusTone } from '../design';

interface StatusBarProps {
  status: AgentStatus;
  session: WebRuntimeSessionInfo | null;
  tokenUsage: TokenUsage;
  elapsed: number;
  iteration: number;
}

function compactPath(path: string): string {
  const parts = path.replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length === 0) return '/';
  if (parts.length === 1) return parts[0];
  return `${parts.at(-2)}/${parts.at(-1)}`;
}

export function StatusBar({ status, session, tokenUsage, elapsed, iteration }: StatusBarProps) {
  const { locale } = useLocale();
  const t = useTranslation();
  const tone = statusTone(status);

  return (
    <div className="flex items-center gap-3 border-b border-[var(--cortx-border)] bg-[var(--cortx-surface-rail)] px-4 py-2 text-sm select-none">
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 rounded-full ${tone.dotClass} ${tone.busy ? 'animate-pulse' : ''}`} />
        <span className={`font-medium ${tone.textClass}`}>{t(`status.${status}`)}</span>
      </div>
      {iteration > 0 && <span className="text-xs text-[var(--cortx-text-tertiary)]">{t('status.iteration', { count: formatNumber(locale, iteration) })}</span>}
      {session && (
        <span className="max-w-72 truncate font-mono text-xs text-[var(--cortx-text-faint)]">
          {session.model} · {compactPath(session.workingDirectory)} · {session.id.slice(0, 20)}
        </span>
      )}
      <div className="ml-auto flex gap-3 font-mono text-xs text-[var(--cortx-text-tertiary)]">
        <span title={t('status.input')}>
          <span className="text-[var(--cortx-text-faint)]">{t('status.in')}</span> {formatNumber(locale, tokenUsage.inputTokens)}
        </span>
        <span title={t('status.output')}>
          <span className="text-[var(--cortx-text-faint)]">{t('status.out')}</span> {formatNumber(locale, tokenUsage.outputTokens)}
        </span>
        <span title={t('status.elapsed')}>
          <span className="text-[var(--cortx-text-faint)]">{t('status.time')}</span> {formatNumber(locale, elapsed, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}s
        </span>
      </div>
    </div>
  );
}
