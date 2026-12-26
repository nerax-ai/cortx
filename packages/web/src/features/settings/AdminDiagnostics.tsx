import { useTranslation } from '../../locales/locale';
import type { PortableAdminDiagnostics } from '@cortx-ai/sdk/admin';

export function AdminDiagnostics({ diagnostics }: { diagnostics: PortableAdminDiagnostics }) {
  const t = useTranslation();
  return <section aria-labelledby="admin-diagnostics-title" className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 id="admin-diagnostics-title" className="text-base font-semibold text-[var(--cortx-text-primary)]">{t('activity.recovery.and.compatibility')}</h2><p className="mt-1 text-xs text-[var(--cortx-text-tertiary)]">{t('activity.provider.health.server.protocol.compatibility.extension.lifecycle.and.bounded.recovery.details')}</p></div>
      <span className={`rounded-full px-2 py-1 text-[11px] ${diagnostics.compatibility.supported ? 'bg-[var(--cortx-status-success-soft)] text-[var(--cortx-status-success)]' : 'bg-[var(--cortx-status-danger-soft)] text-[var(--cortx-status-danger)]'}`}>{diagnostics.compatibility.message}</span>
    </div>
    <div className="mt-3 space-y-2">
      {diagnostics.diagnostics.map((item) => <article key={item.id} className="rounded-lg border border-[var(--cortx-border)] p-3"><div className="flex flex-wrap items-start justify-between gap-3"><div><div className="text-[10px] font-medium uppercase text-[var(--cortx-text-faint)]">{item.severity}</div><p className="mt-1 text-xs text-[var(--cortx-text-secondary)]">{item.message}</p></div>{item.recovery && <span className="rounded bg-[var(--cortx-surface-hover)] px-2 py-1 text-[11px] text-[var(--cortx-text-secondary)]">{item.recovery.label}</span>}</div>{item.boundedDetails && <pre className="mt-2 overflow-auto rounded cortx-terminal-surface p-2 text-[10px] text-[var(--cortx-terminal-text)]">{JSON.stringify(item.boundedDetails, null, 2)}</pre>}</article>)}
      {diagnostics.diagnostics.length === 0 && <p className="text-xs text-[var(--cortx-text-tertiary)]">{t('activity.no.recoverable.administration.issues.were.reported')}</p>}
    </div>
  </section>;
}
