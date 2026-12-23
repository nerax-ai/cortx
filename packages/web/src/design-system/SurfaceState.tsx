import { useTranslation } from '../locales/locale';
import type { ReactNode } from 'react';

export const SUPPORTED_SURFACE_STATES = ['loading', 'empty', 'partial', 'stale', 'offline', 'denied', 'incompatible', 'failed', 'completed'] as const;
export type SurfaceStateKind = (typeof SUPPORTED_SURFACE_STATES)[number];

interface SurfaceStateProps {
  state: SurfaceStateKind;
  title: string;
  detail?: string;
  safeContent?: string;
  action?: ReactNode;
  compact?: boolean;
  className?: string;
}

export function SurfaceState({ state, title, detail, safeContent, action, compact = false, className = '' }: SurfaceStateProps) {
  const t = useTranslation();
  const urgent = state === 'failed' || state === 'denied' || state === 'incompatible';
  return (
    <div
      role={urgent ? 'alert' : 'status'}
      aria-live={urgent ? 'assertive' : 'polite'}
      data-surface-state={state}
      className={`${compact ? 'px-3 py-2' : 'p-5'} rounded-xl border text-sm ${toneForState(state)} ${className}`}
    >
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className="mt-1 h-2 w-2 shrink-0 rounded-full bg-current opacity-70" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{title}</p>
          {detail && <p className="mt-1 text-xs leading-5 opacity-80">{detail}</p>}
          {safeContent && <p className="mt-1 text-xs leading-5 opacity-70">{t('surface.safe', { content: safeContent })}</p>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
    </div>
  );
}

function toneForState(state: SurfaceStateKind): string {
  if (state === 'failed' || state === 'denied') return 'border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] text-[var(--cortx-status-danger)]';
  if (state === 'incompatible' || state === 'stale' || state === 'offline' || state === 'partial') return 'border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] text-[var(--cortx-status-attention)]';
  if (state === 'completed') return 'border-[var(--cortx-status-success-border)] bg-[var(--cortx-status-success-soft)] text-[var(--cortx-status-success)]';
  return 'border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] text-[var(--cortx-text-muted)]';
}
