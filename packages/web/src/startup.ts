import type { WebToolProfileInfo } from '@cortx-ai/client';

export interface WebApiEnvironment {
  VITE_CORTX_API_KEY?: string;
  VITE_CORTX_API_BASE_URL?: string;
}

export function resolveWebApiConnection(env: WebApiEnvironment, profileBaseUrl?: string): { apiKey: string; baseUrl: string } {
  const override = profileBaseUrl?.trim();
  return {
    // A profile-origin switch must never launder one origin's bearer credential to another.
    apiKey: override ? '' : env.VITE_CORTX_API_KEY?.trim() ?? '',
    baseUrl: override ? validateServerProfileBaseUrl(override) : env.VITE_CORTX_API_BASE_URL?.trim() ?? '',
  };
}

export function browserServerProfileBaseUrl(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try { return window.localStorage.getItem('cortx.server-profile.base-url.v1') ?? undefined; } catch { return undefined; }
}

export function switchBrowserServerProfile(baseUrl: string): void {
  if (typeof window === 'undefined') return;
  const validated = validateServerProfileBaseUrl(baseUrl);
  window.localStorage.setItem('cortx.server-profile.base-url.v1', validated);
  window.location.reload();
}

export function validateServerProfileBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.username || url.password) throw new Error('Server profile URL must not contain credentials');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Server profiles require HTTPS, except loopback HTTP during local development');
  }
  url.hash = '';
  url.search = '';
  return url.href.replace(/\/$/, '');
}

/** Prefer the full official profile when available; otherwise let the server apply its safe default. */
export function preferredInitialToolMode(profiles: WebToolProfileInfo[]): string | undefined {
  const profile = profiles.find((candidate) =>
    candidate.id === 'all' ||
    candidate.use === 'all' ||
    candidate.id.endsWith('/all') ||
    candidate.use.endsWith('/all'),
  );
  return profile?.use || profile?.id;
}
