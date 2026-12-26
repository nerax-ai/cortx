import { useEffect, useRef, useState } from 'react';
import type { SessionController } from '@cortx-ai/client';
import type { AgentPluginCatalogEntry, AgentPluginChange } from '@cortx-ai/sdk';
import { formatNumber, useLocale, useTranslation } from '../../locales/locale';

/** Resource inventory, deliberately separate from executable runtime Extensions. */
export function AgentPluginManager({ controller, plugins }: { controller: SessionController; plugins: readonly AgentPluginCatalogEntry[] }) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [source, setSource] = useState('');
  const [revision, setRevision] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function run(action?: () => Promise<unknown>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await action?.();
      if (action && mounted.current) setNotice(result && typeof result === 'object' && 'cleanupPending' in result && result.cleanupPending
        ? t('plugins.cleanup') : t('plugins.saved'));
      try { await controller.refreshAssets(); }
      catch (reason) { throw new Error(`${action ? t('plugins.refreshFailedAfterAction') : t('plugins.refreshFailed')} ${reason instanceof Error ? reason.message : String(reason)}`); }
      if (!action && mounted.current) setNotice(t('plugins.refreshed'));
    } catch (reason) { if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  }
  const change = (id: string, patch: AgentPluginChange) => run(() => controller.api.manageAgentPlugin(id, patch));
  return <section aria-label={t('plugins.section')} className="mb-4 rounded-xl border border-[var(--cortx-border)] p-4">
    <h2 className="text-base font-semibold">{t('plugins.title')}</h2>
    <p className="my-2 text-xs text-[var(--cortx-text-secondary)]">{t('plugins.description')}</p>
    <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); void run(() => controller.api.installAgentPlugin(source.startsWith('https://')
      ? { git: { url: source, revision: revision || undefined } } : { path: source })); }}>
      <input required disabled={busy} aria-label={t('plugins.source')} placeholder={t('plugins.sourcePlaceholder')} value={source} onChange={(event) => setSource(event.target.value)} className="min-h-9 min-w-0 w-full md:flex-1 rounded border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-2 text-sm" />
      <input disabled={busy} aria-label={t('plugins.gitRevision')} placeholder={t('plugins.gitOptional')} value={revision} onChange={(event) => setRevision(event.target.value)} className="min-h-9 min-w-0 w-full md:w-44 rounded border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-2 text-sm" />
      <button disabled={busy} className={button}>{t('plugins.install')}</button>
      <button type="button" disabled={busy} className={button} onClick={() => void run()}>{t('plugins.refresh')}</button>
    </form>
    {error && <p role="alert" className="mt-2 text-sm text-[var(--cortx-status-danger)]">{error}</p>}
    {notice && <p role="status" className="mt-2 text-xs">{notice}</p>}
    {plugins.map((plugin) => <article key={plugin.id} aria-label={t('dialogs.plugin.article', { id: plugin.id })} className="mt-3 rounded-lg border border-[var(--cortx-border)] p-3">
      <h3 className="font-medium">{plugin.name} · {plugin.version ?? t('plugins.noVersion')} · {plugin.enabled === false ? t('plugins.disabled') : t('plugins.enabled')} · {plugin.status} · {plugin.trusted ? t('plugins.trusted') : t('plugins.untrusted')}</h3>
      <p className="my-2 break-all text-xs text-[var(--cortx-text-secondary)]">{t('plugins.formatSource', { format: plugin.format ?? 'unknown', source: plugin.source?.kind === 'git' ? plugin.source.url ?? 'unknown' : t('plugins.localSnapshot') })}{plugin.source?.revision && ` · ${t('dialogs.plugin.revision', { value: plugin.source.revision })}`}{plugin.source?.commit && ` · ${t('dialogs.plugin.commit', { value: plugin.source.commit })}`}</p>
      <p className="my-2 break-all font-mono text-xs">{plugin.fingerprint ?? t('plugins.legacy')}</p>
      {plugin.diagnostics.map((entry, index) => <p key={index} className="text-xs">{entry.message}</p>)}
      <div className="my-2 flex flex-wrap gap-2">
        <button disabled={busy} className={button} onClick={() => void change(plugin.id, { enabled: plugin.enabled === false })}>{plugin.enabled === false ? t('plugins.enable') : t('plugins.disable')}</button>
        <button disabled={busy} className={button} onClick={() => void run(() => controller.api.updateAgentPlugin(plugin.id))}>{t('plugins.update')}</button>
        <button disabled={busy || !plugin.fingerprint || plugin.status !== 'available' || plugin.trusted} className={button} onClick={() => {
          if (!window.confirm(t('plugins.confirmTrust', { fingerprint: plugin.fingerprint ?? '' }))) return;
          void change(plugin.id, { trust: { fingerprint: plugin.fingerprint!, granted: true } });
        }}>{t('plugins.trust')}</button>
        <button disabled={busy || !plugin.fingerprint} className={button} onClick={() => void change(plugin.id, { trust: { fingerprint: plugin.fingerprint!, granted: false } })}>{t('plugins.revoke')}</button>
        <button disabled={busy} className={button} onClick={() => { if (window.confirm(t('plugins.confirmUninstall', { id: plugin.id }))) void run(() => controller.api.uninstallAgentPlugin(plugin.id)); }}>{t('plugins.uninstall')}</button>
      </div>
      <details><summary className="cursor-pointer text-sm">{t('plugins.resources', { count: formatNumber(locale, plugin.resources.length) })}</summary>
        <button disabled={busy || plugin.status !== 'available'} className={button} onClick={() => void change(plugin.id, { selection: null })}>{t('plugins.all')}</button>
        <button disabled={busy || plugin.status !== 'available'} className={button} onClick={() => void change(plugin.id, { selection: [] })}>{t('plugins.none')}</button>
        {plugin.resources.map((resource) => <label key={resource.id} className="my-1 flex gap-2 text-xs">
          <input type="checkbox" disabled={busy} checked={!plugin.selection || plugin.selection.includes(resource.id)} onChange={(event) => {
            const selected = plugin.selection ?? plugin.resources.map((entry) => entry.id);
            void change(plugin.id, { selection: event.target.checked ? [...selected, resource.id] : selected.filter((id) => id !== resource.id) });
          }} />{resource.kind} · {resource.id}
        </label>)}
      </details>
    </article>)}
  </section>;
}
const button = 'min-h-9 rounded border border-[var(--cortx-border)] px-3 text-xs disabled:opacity-40';
