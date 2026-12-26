import {
  BROWSER_PREVIEW_SCHEMA_VERSION,
  normalizeLoopbackPreviewUrl,
  resolvePreviewNavigation,
  type BrowserPreviewEndpoint,
  type PortableActorEnvelope,
  type PortableBrowserPreviewBinding,
  type PortableProcessOperation,
  type WorkspacePreviewDescription,
} from '@cortx-ai/sdk';

const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;

interface BindingRecord {
  binding: PortableBrowserPreviewBinding;
  endpoint: BrowserPreviewEndpoint;
  principalId: string;
  profileId: string;
}

export interface BrowserPreviewDomainServiceOptions {
  readProcess(operationId: string, actor: PortableActorEnvelope): Promise<PortableProcessOperation>;
  describeEndpoint(
    url: string,
    providerProcessId: string,
    process: PortableProcessOperation,
    actor: PortableActorEnvelope,
    commandId: string,
  ): Promise<WorkspacePreviewDescription>;
  fetch?: typeof fetch;
  now?: () => number;
  createToken?: () => string;
  ttlMs?: number;
  maxResponseBytes?: number;
}

export interface BrowserPreviewFetchInput {
  actor: PortableActorEnvelope;
  profileId: string;
  path: string;
  method: 'GET' | 'HEAD' | string;
  headers: Record<string, string | undefined>;
}
export type BrowserPreviewTokenFetchInput = Omit<BrowserPreviewFetchInput, 'actor' | 'profileId'>;

export interface BrowserPreviewFetchResult {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  frameable: boolean;
}

export interface BrowserPreviewWebSocketTarget {
  url: string;
  trust: 'untrusted';
}

export class BrowserPreviewDomainError extends Error {
  readonly code: 'invalid_request' | 'permission_denied' | 'blocked_navigation' | 'response_too_large' | 'expired';
  constructor(code: BrowserPreviewDomainError['code'], message: string) {
    super(message);
    this.name = 'BrowserPreviewDomainError';
    this.code = code;
  }
}

export class BrowserPreviewDomainService {
  readonly #readProcess: BrowserPreviewDomainServiceOptions['readProcess'];
  readonly #describeEndpoint: BrowserPreviewDomainServiceOptions['describeEndpoint'];
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #createToken: () => string;
  readonly #ttlMs: number;
  readonly #maxResponseBytes: number;
  readonly #bindings = new Map<string, BindingRecord>();

  constructor(options: BrowserPreviewDomainServiceOptions) {
    this.#readProcess = options.readProcess;
    this.#describeEndpoint = options.describeEndpoint;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#createToken = options.createToken ?? (() => crypto.randomUUID().replaceAll('-', ''));
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async create(input: {
    actor: PortableActorEnvelope;
    profileId: string;
    sessionId: string;
    operationId: string;
    url: string;
    commandId: string;
    proxyBaseUrl: string;
  }): Promise<PortableBrowserPreviewBinding> {
    if (!input.actor.capabilities.includes('workspace.read') || !input.actor.capabilities.includes('network.read')) {
      throw new BrowserPreviewDomainError('permission_denied', 'Browser preview requires workspace.read and network.read capabilities');
    }
    const process = await this.#readProcess(input.operationId, input.actor);
    if (process.sessionId !== input.sessionId || process.operation.owner.type !== 'session' || process.operation.owner.id !== input.sessionId) {
      throw new BrowserPreviewDomainError('permission_denied', 'Browser preview must bind to a Session-owned process Operation');
    }
    if (process.audit.principalId !== input.actor.principalId) throw new BrowserPreviewDomainError('permission_denied', 'Browser preview process principal mismatch');
    if (process.operation.state !== 'running' && process.operation.state !== 'waiting') {
      throw new BrowserPreviewDomainError('invalid_request', 'Browser preview requires a running process Operation');
    }
    if (!process.providerProcessId) {
      throw new BrowserPreviewDomainError('invalid_request', 'Browser preview process has no provider identity');
    }
    const base = new URL(input.proxyBaseUrl);
    const localHttp = base.protocol === 'http:' && ['localhost', '127.0.0.1', 'preview.localhost'].includes(base.hostname);
    if ((base.protocol !== 'https:' && !localHttp) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
      throw new BrowserPreviewDomainError('invalid_request', 'Browser preview sandbox origin must use HTTPS or an exact local HTTP preview origin');
    }
    // Reject invalid destinations at the host boundary; the provider still
    // verifies that the live process actually owns this loopback endpoint.
    normalizeLoopbackPreviewUrl(input.url);
    const described = await this.#describeEndpoint(
      input.url,
      process.providerProcessId,
      process,
      input.actor,
      input.commandId,
    );
    const preflight = await this.#preflight(described.endpoint);
    const token = this.#createToken();
    const httpProxy = scopedPreviewUrl(base, token, new URL(described.endpoint.url).pathname + new URL(described.endpoint.url).search);
    const websocketProxy = scopedPreviewUrl(base, token, '/');
    websocketProxy.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    const createdAt = this.#now();
    const binding: PortableBrowserPreviewBinding = {
      schemaVersion: BROWSER_PREVIEW_SCHEMA_VERSION,
      previewId: token,
      sessionId: input.sessionId,
      operationId: input.operationId,
      generation: process.output.generation,
      sourceUrl: described.endpoint.url,
      proxyUrl: httpProxy.toString(),
      websocketProxyUrl: websocketProxy.toString(),
      sandbox: { credentialless: true, allowSameOrigin: false, allowTopNavigation: false, allowDownloads: false, trust: 'untrusted' },
      createdAt,
      expiresAt: createdAt + this.#ttlMs,
      status: preflight.frameable ? 'ready' : 'blocked',
      frameable: preflight.frameable,
      externalOpenRequired: !preflight.frameable,
      provenance: {
        source: 'browser',
        trust: 'untrusted',
        url: described.endpoint.url,
        ...(described.provenance.commandId ? { commandId: described.provenance.commandId } : {}),
      },
    };
    this.#bindings.set(token, { binding, endpoint: described.endpoint, principalId: input.actor.principalId, profileId: input.profileId });
    return structuredClone(binding);
  }

  get(previewId: string, context: { actor: PortableActorEnvelope; profileId: string }): PortableBrowserPreviewBinding {
    const record = this.#record(previewId, context);
    return structuredClone(record.binding);
  }

  async fetch(previewId: string, input: BrowserPreviewFetchInput): Promise<BrowserPreviewFetchResult> {
    const record = this.#record(previewId, input);
    return this.#fetchRecord(record, input);
  }

  async fetchByToken(previewId: string, input: BrowserPreviewTokenFetchInput): Promise<BrowserPreviewFetchResult> {
    const record = this.#tokenRecord(previewId);
    return this.#fetchRecord(record, input);
  }

  prepareWebSocketByToken(previewId: string, path: string): BrowserPreviewWebSocketTarget {
    const record = this.#tokenRecord(previewId);
    let target: URL;
    try {
      target = new URL(resolvePreviewNavigation(record.endpoint, path));
    } catch (error) {
      throw new BrowserPreviewDomainError('blocked_navigation', error instanceof Error ? error.message : String(error));
    }
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
    return { url: target.toString(), trust: 'untrusted' };
  }

  async #fetchRecord(record: BindingRecord, input: BrowserPreviewTokenFetchInput): Promise<BrowserPreviewFetchResult> {
    if (input.method !== 'GET' && input.method !== 'HEAD') {
      throw new BrowserPreviewDomainError('blocked_navigation', 'Browser proxy permits only GET and HEAD');
    }
    let target: string;
    try {
      target = resolvePreviewNavigation(record.endpoint, input.path);
    } catch (error) {
      throw new BrowserPreviewDomainError('blocked_navigation', error instanceof Error ? error.message : String(error));
    }
    let response: Response | undefined;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      response = await this.#fetch(target, {
        method: input.method,
        redirect: 'manual',
        credentials: 'omit',
        headers: outboundHeaders(input.headers),
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      if (!location) throw new BrowserPreviewDomainError('blocked_navigation', 'Browser redirect omitted Location');
      try {
        target = resolvePreviewNavigation(record.endpoint, new URL(location, target).toString());
      } catch (error) {
        throw new BrowserPreviewDomainError('blocked_navigation', error instanceof Error ? error.message : String(error));
      }
      if (redirects === MAX_REDIRECTS) throw new BrowserPreviewDomainError('blocked_navigation', 'Browser redirect limit exceeded');
    }
    if (!response) throw new BrowserPreviewDomainError('blocked_navigation', 'Browser proxy produced no response');
    if (/attachment/i.test(response.headers.get('content-disposition') ?? '')) {
      await response.body?.cancel().catch(() => undefined);
      throw new BrowserPreviewDomainError('blocked_navigation', 'Browser preview downloads require an explicit external policy');
    }
    const body = input.method === 'HEAD' ? new Uint8Array() : await readBounded(response, this.#maxResponseBytes);
    const frameable = frameableResponse(response.headers);
    return {
      status: response.status,
      headers: safeResponseHeaders(response.headers),
      body,
      frameable,
    };
  }

  async #preflight(endpoint: BrowserPreviewEndpoint): Promise<{ frameable: boolean }> {
    let response = await this.#fetchPreviewResponse(endpoint, endpoint.url, 'HEAD', {});
    if (response.status === 405) {
      await response.body?.cancel().catch(() => undefined);
      response = await this.#fetchPreviewResponse(endpoint, endpoint.url, 'GET', {});
    }
    const frameable = response.ok && frameableResponse(response.headers);
    await response.body?.cancel().catch(() => undefined);
    return { frameable };
  }

  async #fetchPreviewResponse(
    endpoint: BrowserPreviewEndpoint,
    initialTarget: string,
    method: 'GET' | 'HEAD',
    headers: Record<string, string | undefined>,
  ): Promise<Response> {
    let target = initialTarget;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await this.#fetch(target, {
        method,
        redirect: 'manual',
        credentials: 'omit',
        headers: outboundHeaders(headers),
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location) throw new BrowserPreviewDomainError('blocked_navigation', 'Browser redirect omitted Location');
      try {
        target = resolvePreviewNavigation(endpoint, new URL(location, target).toString());
      } catch (error) {
        throw new BrowserPreviewDomainError('blocked_navigation', error instanceof Error ? error.message : String(error));
      }
      if (redirects === MAX_REDIRECTS) throw new BrowserPreviewDomainError('blocked_navigation', 'Browser redirect limit exceeded');
    }
    throw new BrowserPreviewDomainError('blocked_navigation', 'Browser proxy produced no response');
  }

  close(): void { this.#bindings.clear(); }

  #record(previewId: string, context: { actor: PortableActorEnvelope; profileId: string }): BindingRecord {
    const record = this.#tokenRecord(previewId);
    if (record.principalId !== context.actor.principalId) throw new BrowserPreviewDomainError('permission_denied', 'Browser preview principal mismatch');
    if (record.profileId !== context.profileId) throw new BrowserPreviewDomainError('permission_denied', 'Browser preview profile mismatch');
    return record;
  }

  #tokenRecord(previewId: string): BindingRecord {
    const record = this.#bindings.get(previewId);
    if (!record) throw new BrowserPreviewDomainError('invalid_request', 'Browser preview does not exist');
    if (record.binding.expiresAt <= this.#now()) {
      this.#bindings.delete(previewId);
      throw new BrowserPreviewDomainError('expired', 'Browser preview expired; create a fresh binding');
    }
    return record;
  }
}

function outboundHeaders(input: Record<string, string | undefined>): Headers {
  const headers = new Headers();
  for (const name of ['accept', 'accept-language', 'user-agent']) {
    const value = input[name];
    if (value) headers.set(name, value);
  }
  headers.set('sec-fetch-site', 'same-origin');
  return headers;
}

function safeResponseHeaders(input: Headers): Record<string, string> {
  const output: Record<string, string> = {};
  for (const name of ['content-type', 'cache-control', 'etag', 'last-modified']) {
    const value = input.get(name);
    if (value) output[name] = value;
  }
  output['content-security-policy'] = "sandbox allow-scripts allow-forms; default-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'";
  output['cross-origin-resource-policy'] = 'same-origin';
  output['x-content-type-options'] = 'nosniff';
  return output;
}

function scopedPreviewUrl(base: URL, token: string, path: string): URL {
  const scoped = new URL(base);
  scoped.hostname = `${token}.${base.hostname}`;
  const target = new URL(path, scoped);
  target.protocol = scoped.protocol;
  target.hostname = scoped.hostname;
  target.port = scoped.port;
  return target;
}

function frameableResponse(headers: Headers): boolean {
  if (/deny|sameorigin/i.test(headers.get('x-frame-options') ?? '')) return false;
  const csp = headers.get('content-security-policy') ?? '';
  const frameAncestors = csp
    .split(';')
    .map((directive) => directive.trim())
    .find((directive) => /^frame-ancestors(?:\s|$)/i.test(directive));
  if (!frameAncestors) return true;
  const sources = frameAncestors.split(/\s+/).slice(1);
  return sources.length === 1 && sources[0] === '*';
}

async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new BrowserPreviewDomainError('response_too_large', `Browser response limit exceeded (${limit} bytes)`);
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}
