export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface HttpConnection {
  apiKey: string;
  baseUrl: string;
  fetch: FetchLike;
}

export function createHttpConnection(apiKey = '', baseUrl = '', fetcher?: FetchLike): HttpConnection {
  return {
    apiKey,
    baseUrl: normalizeBaseUrl(baseUrl),
    fetch: fetcher ?? ((input, init) => globalThis.fetch(input, init)),
  };
}

export function authenticatedFetch(
  connection: HttpConnection,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (connection.apiKey) headers.set('Authorization', `Bearer ${connection.apiKey}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return connection.fetch(`${connection.baseUrl}${path}`, { ...init, headers });
}

function normalizeBaseUrl(baseUrl: string): string {
  const value = baseUrl.trim();
  if (!value) return '';
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Cortx Server baseUrl must use HTTP(S)');
  if (url.username || url.password) throw new Error('Cortx Server baseUrl must not contain credentials');
  if (url.search || url.hash) throw new Error('Cortx Server baseUrl must not contain query parameters or fragments');
  return url.toString().replace(/\/+$/, '');
}
