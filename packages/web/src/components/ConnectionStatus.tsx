import { CortxMark } from './Icons';
import { surface } from '../design';
import { LanguagePreferenceControl, useTranslation } from '../locales/locale';

interface ConnectionStatusProps {
  error: string | null;
  onRetry: () => void | Promise<void>;
}

export function ConnectionStatus({ error, onRetry }: ConnectionStatusProps) {
  const t = useTranslation();
  return (
    <div className={`${surface.page} grid min-h-screen place-items-center px-4`}>
      <div className="w-full max-w-sm rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-5 shadow-[var(--cortx-shadow-popover)]">
        <div className="mb-4 flex items-center gap-3">
          <div className="grid h-9 w-9 place-items-center rounded-md border border-[var(--cortx-border-strong)] bg-[var(--cortx-surface-panel)] text-sm font-semibold text-[var(--cortx-text-primary)]">
            <CortxMark className="h-6 w-6" />
          </div>
          <div>
            <div className="text-sm font-semibold text-[var(--cortx-text-primary)]">Cortx</div>
            <div className="text-xs text-[var(--cortx-text-tertiary)]">{error ? t('connection.failed') : t('connection.connecting')}</div>
          </div>
        </div>
        {error ? (
          <>
            <div className="rounded-lg border border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] px-3 py-2 text-xs leading-5 text-[var(--cortx-status-danger)]">
              {error}
            </div>
            <button
              type="button"
              onClick={() => void onRetry()}
              className={`mt-4 h-10 w-full rounded-lg cortx-action-primary px-4 text-sm font-medium transition-colors ${surface.focus}`}
            >
              {t('connection.retry')}
            </button>
          </>
        ) : (
          <div className="text-sm leading-6 text-[var(--cortx-text-tertiary)]">
            {t('connection.opening')}
          </div>
        )}
        <div className="mt-4"><LanguagePreferenceControl /></div>
      </div>
    </div>
  );
}
