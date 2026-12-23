import { useTranslation } from '../locales/locale';
import { useEffect, useState } from 'react';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

interface ThemeDocumentTarget {
  documentElement: {
    dataset: Record<string, string | undefined>;
    style: { colorScheme: string };
  };
}

export function normalizeThemePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  return preference === 'system' ? (systemDark ? 'dark' : 'light') : preference;
}

export function applyTheme(
  target: ThemeDocumentTarget,
  preference: ThemePreference,
  systemDark: boolean,
): ResolvedTheme {
  const resolved = resolveTheme(preference, systemDark);
  target.documentElement.dataset.theme = resolved;
  target.documentElement.dataset.themePreference = preference;
  target.documentElement.style.colorScheme = resolved;
  return resolved;
}

export function applyInitialTheme(): ResolvedTheme {
  const preference = readThemePreference(themeStorageKey());
  const resolved = resolveTheme(preference, browserSystemDark());
  if (typeof document !== 'undefined') applyTheme(document, preference, resolved === 'dark');
  return resolved;
}

export function useThemePreference(profileId?: string) {
  const key = themeStorageKey(profileId);
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readThemePreference(key));
  const [systemDark, setSystemDark] = useState(() => browserSystemDark());

  useEffect(() => { setPreferenceState(readThemePreference(key)); }, [key]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystemDark(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const resolved = resolveTheme(preference, systemDark);
  useEffect(() => {
    applyTheme(document, preference, systemDark);
  }, [preference, resolved]);

  function setPreference(next: ThemePreference) {
    setPreferenceState(next);
    try { window.localStorage.setItem(key, next); } catch { /* UI preferences remain best-effort. */ }
  }

  return { preference, resolved, setPreference } as const;
}

export function ThemePreferenceControl({ preference, resolved, onChange }: { preference: ThemePreference; resolved: ResolvedTheme; onChange(value: ThemePreference): void }) {
  const t = useTranslation();
  return (
    <fieldset className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4">
      <legend className="px-1 text-sm font-semibold">{t('theme.appearance')}</legend>
      <p className="mt-1 text-xs text-[var(--cortx-text-muted)]">{t('theme.systemCurrent', { theme: t('theme.' + resolved) })}</p>
      <div role="radiogroup" aria-label={t('theme.label')} className="mt-3 grid grid-cols-3 gap-2">
        {(['system', 'light', 'dark'] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={preference === value}
            onClick={() => onChange(value)}
            className={`cortx-compact-target min-h-9 rounded-lg border px-3 text-xs font-medium capitalize ${preference === value ? 'border-[var(--cortx-border-strong)] bg-[var(--cortx-surface-active)] text-[var(--cortx-text)]' : 'border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] text-[var(--cortx-text-muted)] hover:bg-[var(--cortx-surface-hover)]'}`}
          >
            {t('theme.' + value)}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

function themeStorageKey(profileId?: string): string { return `cortx.ui.theme.v1:${profileId?.trim() || 'default'}`; }
function browserSystemDark(): boolean { return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches; }
function readThemePreference(key: string): ThemePreference {
  if (typeof window === 'undefined') return 'system';
  try { return normalizeThemePreference(window.localStorage.getItem(key)); } catch { return 'system'; }
}
