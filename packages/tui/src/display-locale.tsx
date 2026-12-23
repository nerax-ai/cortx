import { createContext, useContext } from 'react';
import { createStorage } from '@nerax-ai/storage';
import { en } from './locales/en.js';
import { zhCN } from './locales/zh-CN.js';

export { en, zhCN };
export type DisplayLocale = 'en' | 'zh-CN';
export const DisplayLocaleContext = createContext<DisplayLocale>('en');
export function useDisplayLocale(): DisplayLocale { return useContext(DisplayLocaleContext); }
export function resolveLocale(value: unknown): DisplayLocale { return value === 'zh-CN' ? 'zh-CN' : 'en'; }
type Catalogs = Record<DisplayLocale, Record<string, string>>;
const catalogs: Catalogs = { en, 'zh-CN': zhCN };
export function translate(locale: string | undefined, key: string, values: Record<string, string | number> = {}, resources: Catalogs = catalogs): string {
  const messages = resources[resolveLocale(locale)];
  const template = Object.hasOwn(messages, key) ? messages[key]
    : Object.hasOwn(resources.en, key) ? resources.en[key] : en['message.unavailable'];
  return template.replace(/\{(\w+)\}/g, (match, name: string) => !Object.hasOwn(values, name) ? match : String(values[name]));
}
export function formatNumber(locale: string | undefined, value: number): string {
  return new Intl.NumberFormat(resolveLocale(locale)).format(value);
}
export function formatDate(locale: string | undefined, value: Date | number, options?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(resolveLocale(locale), options).format(value);
}
export async function loadDisplayLocale(): Promise<DisplayLocale> {
  const preference = await createStorage('cortx').config.readJSON<{ locale?: unknown }>('tui-display.json');
  return resolveLocale(preference?.locale);
}
export async function saveDisplayLocale(locale: DisplayLocale): Promise<void> {
  await createStorage('cortx').config.writeJSON('tui-display.json', { locale });
}
export function parseLocaleCommand(value: string): { locale: DisplayLocale } | { error: true } | null {
  if (!/^\/locale(?:\s|$)/.test(value)) return null;
  const match = /^\/locale\s+(en|zh-CN)\s*$/.exec(value);
  return match ? { locale: match[1] as DisplayLocale } : { error: true };
}
