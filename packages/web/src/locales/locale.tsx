import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import enBase from './en-ui.json';
import zhCNBase from './zh-CN.ui.json';

import workspaceEn from './en.workspace.json';
import workspaceZh from './zh-CN.workspace.json';
import activityEn from './en.activity.json';
import activityZh from './zh-CN.activity.json';
import dialogsEn from './en.dialogs.json';
import dialogsZh from './zh-CN.dialogs.json';
export const en = { ...enBase, ...workspaceEn, ...activityEn, ...dialogsEn };
export const zhCN = { ...zhCNBase, ...workspaceZh, ...activityZh, ...dialogsZh };

export type Locale = 'en' | 'zh-CN';
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;

export function localeStorageKey(baseUrl: string, workbenchOrigin: string): string {
  try {
    const origin = new URL(baseUrl || workbenchOrigin, workbenchOrigin).origin;
    return `cortx.display-language.v1:${origin}`;
  } catch {
    return 'cortx.display-language.v1:local';
  }
}
export function readLocale(storage: StorageAccess | undefined, key: string): Locale {
  try { return storage?.getItem(key) === 'zh-CN' ? 'zh-CN' : 'en'; } catch { return 'en'; }
}
export function writeLocale(storage: StorageAccess | undefined, key: string, locale: Locale): void {
  try { storage?.setItem(key, locale); } catch { /* The preference still applies for this session. */ }
}
export function translate(locale: string, key: string, values: Record<string, string | number> = {}): string {
  const english = en as Record<string, string>;
  const chinese = zhCN as Record<string, string>;
  const template = locale === 'zh-CN' && Object.hasOwn(chinese, key) ? chinese[key]
    : Object.hasOwn(english, key) ? english[key] : english.unavailable;
  return template.replace(/\{(\w+)\}/g, (placeholder, name: string) => !Object.hasOwn(values, name) ? placeholder : String(values[name]));
}
export function formatNumber(locale: string, value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale === 'zh-CN' ? 'zh-CN' : 'en', options).format(value);
}
export function formatDate(locale: string, value: number | Date, options?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en', options).format(value);
}
interface LocaleContextValue { locale: Locale; setLocale(locale: Locale): void }
const LocaleContext = createContext<LocaleContextValue>({ locale: 'en', setLocale: () => undefined });

export function LocaleProvider({ children, baseUrl = '', initialLocale }: { children: ReactNode; baseUrl?: string; initialLocale?: Locale }) {
  const key = localeStorageKey(baseUrl, typeof window === 'undefined' ? 'http://localhost' : window.location?.origin ?? 'http://localhost');
  const storage = () => { try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; } };
  const [locale, updateLocale] = useState<Locale>(() => initialLocale ?? readLocale(storage(), key));
  const setLocale = useCallback((next: Locale) => { updateLocale(next); writeLocale(storage(), key, next); }, [key]);
  useEffect(() => {
    if (initialLocale === undefined) updateLocale(readLocale(storage(), key));
    const onStorage = (event: StorageEvent) => { if (event.key === key) updateLocale(readLocale(storage(), key)); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key, initialLocale]);
  useEffect(() => { if (typeof document !== 'undefined') document.documentElement.lang = locale; }, [locale]);
  const value = useMemo(() => ({ locale, setLocale }), [locale, setLocale]);
  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}
export function useLocale() { return useContext(LocaleContext); }
export function useTranslation() {
  const { locale } = useLocale();
  return (key: string, values?: Record<string, string | number>) => translate(locale, key, values);
}
export function LanguagePreferenceControl() {
  const { locale, setLocale } = useLocale();
  const t = useTranslation();
  return <label className="flex flex-wrap items-center gap-2 text-sm">{t('language.label')}
    <select aria-label={t('language.label')} value={locale} onChange={event => setLocale(event.target.value === 'zh-CN' ? 'zh-CN' : 'en')} className="min-h-9 rounded-md border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-2">
      <option value="en">{t('language.english')}</option><option value="zh-CN">{t('language.chinese')}</option>
    </select>
  </label>;
}
