export const BROWSER_PREVIEW_SCHEMA_VERSION = 1 as const;

export type BrowserPreviewProtocol = 'http:' | 'https:';

export interface BrowserPreviewEndpoint {
  url: string;
  origin: string;
  protocol: BrowserPreviewProtocol;
  address: '127.0.0.1' | '::1';
  port: number;
}

export interface PortableBrowserPreviewBinding {
  schemaVersion: typeof BROWSER_PREVIEW_SCHEMA_VERSION;
  previewId: string;
  sessionId: string;
  operationId: string;
  generation: number;
  sourceUrl: string;
  proxyUrl: string;
  websocketProxyUrl: string;
  sandbox: {
    credentialless: true;
    allowSameOrigin: false;
    allowTopNavigation: false;
    allowDownloads: false;
    trust: 'untrusted';
  };
  createdAt: number;
  expiresAt: number;
  status: 'ready' | 'blocked' | 'expired';
  frameable: boolean;
  externalOpenRequired: boolean;
  provenance: { source: 'browser'; trust: 'untrusted'; url: string; commandId?: string };
}

export class BrowserPreviewPolicyError extends Error {
  readonly code: 'invalid_url' | 'forbidden_destination' | 'cross_endpoint_navigation';
  constructor(
    code: BrowserPreviewPolicyError['code'],
    message: string,
  ) {
    super(message);
    this.name = 'BrowserPreviewPolicyError';
    this.code = code;
  }
}

export function normalizeLoopbackPreviewUrl(input: string): BrowserPreviewEndpoint {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new BrowserPreviewPolicyError('invalid_url', 'Preview URL must be an absolute HTTP URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BrowserPreviewPolicyError('invalid_url', 'Preview URL must use HTTP or HTTPS');
  }
  if (url.username || url.password) {
    throw new BrowserPreviewPolicyError('forbidden_destination', 'Preview URL credentials are forbidden');
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const address = hostname === 'localhost' || hostname === '127.0.0.1'
    ? '127.0.0.1'
    : hostname === '::1'
      ? '::1'
      : undefined;
  if (!address) {
    throw new BrowserPreviewPolicyError(
      'forbidden_destination',
      'Preview URL must target a Session-owned loopback endpoint',
    );
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new BrowserPreviewPolicyError('invalid_url', 'Preview URL port is invalid');
  }
  url.hostname = address === '::1' ? '[::1]' : address;
  url.hash = '';
  return {
    url: url.toString(),
    origin: url.origin,
    protocol: url.protocol as BrowserPreviewProtocol,
    address,
    port,
  };
}

export function resolvePreviewNavigation(endpoint: BrowserPreviewEndpoint, input: string): string {
  let navigation: URL;
  try {
    navigation = new URL(input, endpoint.url);
  } catch {
    throw new BrowserPreviewPolicyError('invalid_url', 'Browser navigation URL is invalid');
  }
  if (navigation.username || navigation.password || navigation.origin !== endpoint.origin) {
    throw new BrowserPreviewPolicyError(
      'cross_endpoint_navigation',
      'Browser navigation left the bound endpoint',
    );
  }
  navigation.hash = '';
  return navigation.toString();
}
