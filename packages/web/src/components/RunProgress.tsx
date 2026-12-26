import { formatNumber, translate, useLocale } from '../locales/locale';
import { useEffect, useState } from 'react';
import type { ActivityEntry } from '@cortx-ai/client';
import { ActivityIcon } from './Icons';

interface RunProgressProps {
  model?: string;
  startedAt: number;
  currentIteration: number;
  activity: ActivityEntry[];
}

interface RunProgressDetails {
  label: string;
  detail: string;
  delayed: boolean;
}

function findLatestActivity(
  activity: ActivityEntry[],
  predicate: (entry: ActivityEntry) => boolean,
): ActivityEntry | undefined {
  for (let index = activity.length - 1; index >= 0; index -= 1) {
    const entry = activity[index];
    if (entry && predicate(entry)) return entry;
  }
  return undefined;
}

function runProgressDetails({
  model,
  startedAt,
  currentIteration,
  activity,
  elapsedSeconds,
  locale,
}: RunProgressProps & { elapsedSeconds: number; locale: string }): RunProgressDetails {
  const currentActivity = activity.filter(
    (entry) => entry.iteration === currentIteration && entry.timestamp >= startedAt,
  );
  const runningAgent = findLatestActivity(
    currentActivity,
    (entry) => entry.kind === 'agent' && entry.session.status === 'running',
  );
  if (runningAgent?.kind === 'agent') {
    return {
      label: translate(locale, runningAgent.session.isBackground ? 'progress.background' : 'progress.agent'),
      detail: runningAgent.session.progress?.trim() || runningAgent.session.description,
      delayed: false,
    };
  }

  const pendingTool = findLatestActivity(
    currentActivity,
    (entry) => entry.kind === 'tool' && entry.entry.status === 'pending',
  );
  if (pendingTool?.kind === 'tool') {
    return {
      label: translate(locale, 'progress.running', { tool: pendingTool.entry.toolName }),
      detail: pendingTool.entry.progress?.trim() || translate(locale, 'progress.waitTool'),
      delayed: false,
    };
  }

  const latestActivity = currentActivity.at(-1);
  if (latestActivity?.kind === 'tool' && latestActivity.entry.status === 'complete') {
    return {
      label: translate(locale, 'progress.processing'),
      detail: translate(locale, 'progress.finished', { tool: latestActivity.entry.toolName }),
      delayed: elapsedSeconds >= 12,
    };
  }

  const modelName = model?.trim() || translate(locale, 'progress.model');
  return {
    label: translate(locale, elapsedSeconds < 2 ? 'progress.contacting' : 'progress.waiting', { model: modelName }),
    detail: elapsedSeconds >= 12
      ? translate(locale, 'progress.delayed')
      : translate(locale, 'progress.first'),
    delayed: elapsedSeconds >= 12,
  };
}

export function RunProgress(props: RunProgressProps) {
  const { locale } = useLocale();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [props.startedAt]);
  const elapsedSeconds = Math.max(0, (now - props.startedAt) / 1_000);
  const progress = runProgressDetails({ ...props, elapsedSeconds, locale });

  return (
    <div
      role="status"
      aria-live="polite"
      className="ml-10 rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] px-3 py-2.5"
    >
      <div className="flex min-w-0 items-center gap-2">
        <ActivityIcon className="h-3.5 w-3.5 shrink-0 text-[var(--cortx-text-tertiary)]" />
        <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--cortx-status-success)]" />
        <span className="truncate text-[11px] font-medium text-[var(--cortx-text-secondary)]">{progress.label}</span>
        <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-[var(--cortx-text-faint)]">
          {tSeconds(locale, elapsedSeconds)}
        </span>
      </div>
      <div className={`mt-1 pl-7 text-[10px] leading-4 ${progress.delayed ? 'text-[var(--cortx-status-attention)]' : 'text-[var(--cortx-text-muted)]'}`}>
        {progress.detail}
      </div>
    </div>
  );
}

function tSeconds(locale: string, value: number) {
  return translate(locale, 'progress.seconds', { count: formatNumber(locale, Math.floor(value)) });
}
