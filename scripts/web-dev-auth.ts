export const BUNDLED_DEVELOPMENT_KEY = 'cortx-dev-key';
export const WEB_DEV_PROXY_PATHS = [
  '/action-proposals',
  '/admin',
  '/agent',
  '/sessions',
  '/product',
  '/projects',
  '/agents',
  '/api',
  '/artifacts',
  '/agent-plugins',
  '/workspaces',
  '/models',
  '/protocol',
  '/search',
  '/templates',
  '/tool-profiles',
  '/workflows',
  '/auth',
  '/health',
] as const;
const DEFAULT_PROXY_TARGET = 'http://127.0.0.1:3000';

export interface LoopbackDevProxy {
  target: string;
  authorization?: string;
}

export function resolveLoopbackDevHost(env: Record<string, string | undefined>): string {
  const host = env.HOST?.trim() || '127.0.0.1';
  if (!isLoopbackHost(host)) throw new Error('The Cortx Web development host must be loopback');
  return host;
}

export function resolveLoopbackDevProxy(
  env: Record<string, string | undefined>,
): LoopbackDevProxy {
  const target = normalizeLoopbackTarget(env.CORTX_DEV_PROXY_TARGET ?? DEFAULT_PROXY_TARGET);
  const apiKey = env.CORTX_DEV_PROXY_API_KEY?.trim();
  if (apiKey === BUNDLED_DEVELOPMENT_KEY) {
    throw new Error('The bundled Cortx development key is not allowed');
  }
  return {
    target,
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

export function proxyAuthorization(
  proxy: LoopbackDevProxy,
  incomingAuthorization: string | string[] | undefined,
): string | undefined {
  if (incomingAuthorization !== undefined) return undefined;
  return proxy.authorization;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '::1' || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

function normalizeLoopbackTarget(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Cortx development proxy target must be an absolute loopback HTTP(S) URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !isLoopbackHost(url.hostname)) {
    throw new Error('Cortx development proxy authentication is limited to loopback HTTP(S) targets');
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error('Cortx development proxy target must not contain credentials, paths, queries or fragments');
  }
  return url.origin;
}
