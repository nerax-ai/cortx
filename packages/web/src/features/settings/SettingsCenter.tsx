import { useTranslation } from '../../locales/locale';
import type { AdminController } from '@cortx-ai/client';
import {
  ADMIN_SETTINGS_SECTIONS,
  type PortableAdminInventory,
  type PortableAdminScope,
  type PortableAdminSettingsSection,
} from '@cortx-ai/sdk/admin';
import type { PortableJsonValue } from '@cortx-ai/sdk/envelopes';
import { useEffect, useRef, useState } from 'react';
import { assertAdminActionSucceeded } from '../capabilities/admin-action-result';


export function SettingsCenter({ controller, inventory, scope }: { controller: AdminController; inventory: PortableAdminInventory; scope: PortableAdminScope }) {
  const t = useTranslation();
  const [section, setSection] = useState<PortableAdminSettingsSection>('general');
  const [key, setKey] = useState('');
  const [rawValue, setRawValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function execute(action: 'setting.set' | 'setting.reset', input: Record<string, PortableJsonValue>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError(null);
    try {
      assertAdminActionSucceeded(await controller.execute(action, input));
      if (mounted.current && action === 'setting.set') { setKey(''); setRawValue(''); }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally { pending.current = false; if (mounted.current) setBusy(false); }
  }

  async function setValue() {
    let value: PortableJsonValue = rawValue;
    try {
      value = JSON.parse(rawValue) as PortableJsonValue;
    } catch {
      // Plain text is a valid setting value.
    }
    await execute('setting.set', { section, key: key.trim(), scope, value });
  }

  return (
    <section aria-label={t('activity.settings.overrides')} className="pb-4">
      <div className="rounded-lg bg-[var(--cortx-surface-soft)] p-3">
        <label className="flex flex-wrap items-center gap-2 text-xs font-medium">
          {t('activity.override.section')}
          <select aria-label={t('activity.override.section')} disabled={busy} value={section} onChange={event => setSection(event.target.value as PortableAdminSettingsSection)}
            className="min-h-9 rounded-md border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-2">
            {ADMIN_SETTINGS_SECTIONS.map(value => <option key={value} value={value}>{t(`activity.settingsSection.${value}`)}</option>)}
          </select>
        </label>
        <p className="mt-1 break-words text-xs text-[var(--cortx-text-tertiary)]">{t('activity.writeScope', { scope: scopeDescription(scope, t) })}</p>
        <form onSubmit={(event) => { event.preventDefault(); void setValue(); }} className="mt-3 grid gap-2 sm:grid-cols-[minmax(120px,0.6fr)_minmax(0,1.4fr)_auto]">
          <input disabled={busy} required aria-label={t('activity.setting.key')} placeholder={t('activity.setting.key')} value={key} onChange={(event) => setKey(event.target.value)} className={inputClass} />
          <input disabled={busy} required aria-label={t('activity.setting.value')} placeholder={t('activity.value.or.json')} value={rawValue} onChange={(event) => setRawValue(event.target.value)} className={inputClass} />
          <button disabled={busy || !key.trim()} className="min-h-9 rounded-md cortx-action-primary px-3 text-xs font-medium disabled:opacity-40">{t('activity.save.override')}</button>
        </form>
        {error && <p role="alert" className="mt-2 text-xs text-[var(--cortx-status-danger)]">{error} · {t('activity.settingError')}</p>}
      </div>
      <div className="mt-4">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-medium text-[var(--cortx-text-primary)]">{t('activity.effective.values')}</h3>
          <span className="text-[11px] text-[var(--cortx-text-tertiary)]">{t('activity.reset.to.parent.removes.only.the.current.scope.override')}</span>
        </div>
        <div className="mt-2 space-y-2">
          {inventory.settings.map((setting) => (
            <article key={`${setting.section}:${setting.key}`} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--cortx-border)] p-3">
              <div className="min-w-0">
                <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--cortx-text-faint)]">{t(`activity.settingsSection.${setting.section}`)}</div>
                <div className="mt-1 text-xs font-medium text-[var(--cortx-text-primary)]">{setting.key}</div>
                <code className="mt-1 block max-w-full truncate text-[11px] text-[var(--cortx-text-tertiary)]">{JSON.stringify(setting.value)}</code>
                <p className="mt-1 text-[10px] text-[var(--cortx-text-tertiary)]">{setting.inherited ? t('activity.settingInherited', { scope: scopeDescription(setting.inheritedFrom!, t), revision: setting.revision }) : t('activity.settingExplicit', { scope: scopeDescription(setting.scope, t), revision: setting.revision })}</p>
              </div>
              {!setting.inherited && scope.type !== 'global' && <button type="button" disabled={busy} onClick={() => void execute('setting.reset', { section: setting.section, key: setting.key, scope })} className="min-h-9 rounded-md border border-[var(--cortx-border)] px-2 text-xs text-[var(--cortx-text-secondary)] disabled:opacity-40">{t('activity.reset.to.parent')}</button>}
            </article>
          ))}
          {inventory.settings.length === 0 && <p className="rounded-lg border border-dashed border-[var(--cortx-border-strong)] p-4 text-xs text-[var(--cortx-text-tertiary)]">{t('activity.no.settings.are.defined.for.this.effective.scope.yet')}</p>}
        </div>
      </div>
    </section>
  );
}

function scopeDescription(scope: PortableAdminScope, t: ReturnType<typeof useTranslation>): string {
  if (scope.type === 'global') return t('activity.scopeGlobal');
  if (scope.type === 'project') return t('activity.scopeProject', { id: scope.projectId });
  return t('activity.scopeSession', { id: scope.sessionId });
}

const inputClass = 'min-h-9 w-full rounded-md border border-[var(--cortx-border-strong)] bg-[var(--cortx-surface-panel)] px-2 text-xs text-[var(--cortx-text-primary)] outline-none focus:border-[var(--cortx-border-strong)]';
