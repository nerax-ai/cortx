import { formatNumber, translate, useLocale, useTranslation } from '../locales/locale';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { TokenUsage } from '@cortx-ai/client';
import type { ContextUsageSummary } from '../context-usage';
import {
  contextRowPercent,
  formatContextPercent as formatPercent,
  formatContextTokenCount as formatTokens,
  sessionCacheHitRate,
} from '../context-usage';
import { surface } from '../design';
import { GaugeIcon } from './Icons';

function contextMeter({ usedTokens, windowTokens, usedSource }: ContextUsageSummary, locale: string) {
  const formatContextTokenCount = (value: number | undefined) => formatTokens(value, locale);
  const used = usedTokens !== undefined && Number.isFinite(usedTokens) && usedTokens >= 0 ? usedTokens : undefined;
  const limit = windowTokens !== undefined && Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : undefined;
  const count = (usedSource === 'runtime_estimate' ? '≈' : '') + formatContextTokenCount(used);
  if (used !== undefined && limit !== undefined) {
    return { label: count + '/' + formatContextTokenCount(limit), percent: used / limit * 100 };
  }
  if (used !== undefined) return { label: translate(locale, 'context.used', { count }), hint: translate(locale, 'context.windowMissing') };
  if (limit !== undefined) return { label: translate(locale, 'context.limit', { count: formatContextTokenCount(limit) }), hint: translate(locale, 'context.usageMissing') };
  return { label: translate(locale, 'unavailable'), hint: translate(locale, 'context.bothMissing') };
}

function progressBarWidth(percent: number): string {
  if (percent <= 0) return '0%';
  return `max(1px, ${Math.max(0, Math.min(100, percent))}%)`;
}

export function breakdownDotColor(percent: number): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const opacity = clamped <= 0 ? 0.14 : 0.2 + Math.sqrt(clamped / 100) * 0.78;
  return `color-mix(in srgb, var(--cortx-progress-fill) ${(opacity * 100).toFixed(0)}%, transparent)`;
}

function MetricRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-[var(--cortx-text-tertiary)]">{label}</span>
      <span className="font-mono text-[11px] font-semibold text-[var(--cortx-text-primary)]">{value}</span>
    </div>
  );
}

function MetricGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="mb-2 text-xs font-semibold text-[var(--cortx-text-primary)]">{title}</div>
      {children}
    </div>
  );
}

export function ContextUsagePanel({
  summary,
  sessionTokenUsage,
  embedded = false,
}: {
  summary: ContextUsageSummary;
  sessionTokenUsage?: TokenUsage;
  embedded?: boolean;
}) {
  const { locale } = useLocale();
  const t = useTranslation();
  const formatContextTokenCount = (value: number | undefined) => value === undefined ? t('context.unknown') : formatTokens(value, locale);
  const formatContextPercent = (value: number | undefined) => value === undefined ? t('context.unknown') : formatPercent(value, locale);
  const sessionHitRate = sessionCacheHitRate(sessionTokenUsage);
  const { label, percent, hint } = contextMeter(summary, locale);
  const hasRequest = [summary.requestInputTokens, summary.requestOutputTokens, summary.requestCacheReadTokens,
    summary.requestCacheCreationTokens].some(value => value !== undefined);
  // The session store starts with two zero counters before the first usage report.
  const hasSession = sessionTokenUsage && (sessionTokenUsage.inputTokens > 0 || sessionTokenUsage.outputTokens > 0
    || sessionTokenUsage.cacheReadTokens !== undefined || sessionTokenUsage.cacheCreationTokens !== undefined);
  const hasDetails = summary.breakdown.length > 0 || hasRequest || hasSession;
  const [showDetails, setShowDetails] = useState(embedded);

  return (
    <div
      className={`${embedded ? 'w-full border-0 bg-transparent p-3 shadow-none' : 'w-[380px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4'} text-[var(--cortx-text-primary)]`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--cortx-text-primary)]">
          <span className="grid h-7 w-7 place-items-center rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] text-[var(--cortx-text-tertiary)] shadow-[var(--cortx-shadow-sm)]">
            <GaugeIcon className="h-4 w-4" />
          </span>
          {t('context.current')}
        </div>
        <div className="font-mono text-[11px] text-[var(--cortx-text-tertiary)]">
          {label}
          {percent !== undefined && <span className="ml-1">({formatContextPercent(percent)})</span>}
        </div>
      </div>
      {summary.usedSource === 'runtime_estimate' && (
        <p className="mt-2 text-xs text-[var(--cortx-text-tertiary)]">{t('context.estimated')}</p>
      )}
      {percent !== undefined ? (
        <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-[var(--cortx-surface-active-80)]">
          <div className="h-full rounded-full cortx-progress-fill" style={{ width: progressBarWidth(percent) }} />
        </div>
      ) : <p className="mt-2 text-xs text-[var(--cortx-text-tertiary)]">{hint}</p>}

      {hasDetails && !showDetails && (
        <div className="mt-3 flex items-center justify-end">
          <button
            type="button"
            aria-expanded={showDetails}
            onClick={() => setShowDetails(true)}
            className={`rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-hover)] hover:text-[var(--cortx-text-primary)] ${surface.focus}`}
          >
            {t('context.more')}
          </button>
        </div>
      )}

      {hasDetails && showDetails && (
        <div className="mt-3 space-y-4">
          <div className="space-y-2">
            {summary.breakdown.map((row) => {
              const rowPercent = contextRowPercent(row, summary);
              return (
                <div key={row.key} className="flex items-center gap-2.5 text-[12px]">
                  <span
                    className="h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: breakdownDotColor(rowPercent ?? 0) }}
                  />
                  <span className="text-[var(--cortx-text-tertiary)]">{row.label}</span>
                  {row.count !== undefined && <span className="text-[11px] text-[var(--cortx-text-faint)]">{formatNumber(locale, row.count)}</span>}
                  <span className="ml-auto font-mono text-xs font-semibold text-[var(--cortx-text-primary)]">
                    {formatContextPercent(rowPercent)}
                  </span>
                  <span className="w-14 text-right font-mono text-[11px] text-[var(--cortx-text-tertiary)]">
                    {formatContextTokenCount(row.tokens)}
                  </span>
                </div>
              );
            })}
          </div>

          {(hasRequest || hasSession) && <div className="grid gap-3 rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-3 text-[11px] sm:grid-cols-2">
            {hasRequest && <MetricGroup title={t('context.latestRequest')}>
              <MetricRow label={t('context.input')} value={formatContextTokenCount(summary.requestInputTokens)} />
              <MetricRow label={t('context.output')} value={formatContextTokenCount(summary.requestOutputTokens)} />
              <MetricRow label={t('context.cacheRead')} value={formatContextTokenCount(summary.requestCacheReadTokens)} />
              <MetricRow label={t('context.cacheWrite')} value={formatContextTokenCount(summary.requestCacheCreationTokens)} />
            </MetricGroup>}
            {hasSession && <MetricGroup title={t('context.session')}>
              <MetricRow label={t('context.input')} value={formatContextTokenCount(sessionTokenUsage.inputTokens)} />
              <MetricRow label={t('context.output')} value={formatContextTokenCount(sessionTokenUsage.outputTokens)} />
              <MetricRow label={t('context.cacheRead')} value={formatContextTokenCount(sessionTokenUsage.cacheReadTokens)} />
              <MetricRow label={t('context.cacheWrite')} value={formatContextTokenCount(sessionTokenUsage.cacheCreationTokens)} />
            </MetricGroup>}
          </div>}

          <div className="flex items-center justify-end">
            <button
              type="button"
              aria-expanded={showDetails}
              onClick={() => setShowDetails(false)}
              className={`rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-hover)] hover:text-[var(--cortx-text-primary)] ${surface.focus}`}
            >
              {t('context.collapse')}
            </button>
          </div>
        </div>
      )}

      {sessionHitRate !== undefined && <div className="mt-4 border-t border-[var(--cortx-border)] pt-3 text-[11px]">
        <MetricRow label={t('context.hitRate')} value={formatContextPercent(sessionHitRate)} />
      </div>}
    </div>
  );
}

export function ContextUsageButton({
  summary,
  sessionTokenUsage,
}: {
  summary: ContextUsageSummary;
  sessionTokenUsage?: TokenUsage;
}) {
  const { locale } = useLocale();
  const t = useTranslation();
  const formatContextPercent = (value: number | undefined) => formatPercent(value, locale);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ bottom: number; right: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const meter = contextMeter(summary, locale);
  const percent = Math.min(100, meter.percent ?? 0);
  const percentLabel = meter.percent === undefined ? t('context.unavailableLower') : (summary.usedSource === 'runtime_estimate' ? '≈' : '') + formatContextPercent(meter.percent);
  const ringColor = percent >= 85
    ? 'var(--cortx-status-danger)'
    : percent >= 65
      ? 'var(--cortx-status-attention)'
      : 'var(--cortx-progress-fill)';
  const ringRadius = 10;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - percent / 100);

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;

    function updatePosition() {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (!rect) return;
      const right = Math.max(12, window.innerWidth - rect.right);
      const bottom = Math.max(12, window.innerHeight - rect.top + 8);
      setPosition({ bottom, right });
    }

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={t('context.usageLabel', { value: percentLabel })}
        aria-expanded={open}
        title={t('context.usageLabel', { value: percentLabel })}
        onClick={() => setOpen((value) => !value)}
        className={`grid h-8 w-8 place-items-center rounded-full bg-[var(--cortx-surface-panel)] transition hover:bg-[var(--cortx-surface-soft)] ${surface.focus}`}
      >
        {meter.percent === undefined ? <GaugeIcon aria-hidden="true" className="h-5 w-5 text-[var(--cortx-text-tertiary)]" /> : (
          <span aria-hidden="true" className="relative grid h-6 w-6 place-items-center rounded-full">
            <svg className="absolute inset-0 h-6 w-6 -rotate-90" viewBox="0 0 24 24">
              <circle cx="12" cy="12" r={ringRadius} fill="none" stroke="var(--cortx-progress-track)" strokeWidth="3" />
              {percent > 0 && (
                <circle
                  cx="12"
                  cy="12"
                  r={ringRadius}
                  fill="none"
                  stroke={ringColor}
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeDasharray={ringCircumference}
                  strokeDashoffset={ringOffset}
                />
              )}
            </svg>
            <span className="relative h-[10px] w-[10px] rounded-full bg-[var(--cortx-surface-panel)]" />
          </span>
        )}
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed z-[100] max-w-[calc(100vw-24px)] overflow-y-auto rounded-2xl shadow-[var(--cortx-shadow-modal)]"
            style={{
              maxHeight: `calc(100dvh - ${(position?.bottom ?? 56) + 12}px)`,
              bottom: position?.bottom ?? 56,
              right: `min(${position?.right ?? 12}px, max(12px, 100vw - 392px))`,
            }}
          >
            <ContextUsagePanel summary={summary} sessionTokenUsage={sessionTokenUsage} />
          </div>,
          document.body,
        )}
    </>
  );
}
