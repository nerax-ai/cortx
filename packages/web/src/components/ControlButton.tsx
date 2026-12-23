import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { surface } from '../design';

interface ControlButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  tone?: 'neutral' | 'primary' | 'danger';
  children: ReactNode;
}

const toneClass: Record<NonNullable<ControlButtonProps['tone']>, string> = {
  neutral: 'border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] text-[var(--cortx-text-secondary)] hover:bg-[var(--cortx-surface-soft)]',
  primary: 'cortx-action-primary',
  danger: 'border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] text-[var(--cortx-status-danger)] hover:bg-[var(--cortx-status-danger-soft)]',
};

export function ControlButton({ tone = 'neutral', className = '', children, ...props }: ControlButtonProps) {
  return (
    <button
      type="button"
      {...props}
      className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:border-[var(--cortx-border)] disabled:bg-[var(--cortx-surface-hover)] disabled:text-[var(--cortx-text-faint)] ${toneClass[tone]} ${surface.focus} ${className}`}
    >
      {children}
    </button>
  );
}
