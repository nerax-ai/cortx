import { describe, expect, test } from 'bun:test';
import type { PortableActorEnvelope, PortableProcessOperation } from '@cortx-ai/sdk';
import { BrowserPreviewDomainService, BrowserPreviewDomainError } from '../src/index';

describe('U9 BrowserPreviewDomainService', () => {
  test('accepts the Server default dedicated local preview origin and preserves its port', async () => {
    const binding = await browserService().create({
      actor: actor(), profileId: 'profile-1', sessionId: 'session-1', operationId: 'operation-1',
      url: 'http://127.0.0.1:4173/app?mode=dev', commandId: 'local-preview', proxyBaseUrl: 'http://preview.localhost:43127',
    });
    expect(binding.proxyUrl).toBe('http://token-1.preview.localhost:43127/app?mode=dev');
    expect(binding.websocketProxyUrl).toBe('ws://token-1.preview.localhost:43127/');
    expect(binding.sandbox).toMatchObject({ credentialless: true, allowSameOrigin: false, allowTopNavigation: false, allowDownloads: false });
  });

  test('rejects non-HTTP protocols and lookalike or external cleartext preview origins', async () => {
    for (const proxyBaseUrl of [
      'http://preview.localhost.evil.test', 'http://sub.preview.localhost', 'http://example.test',
      'ftp://localhost', 'ws://127.0.0.1', 'ftp://preview.localhost',
      'https://user:secret@preview.example.test', 'https://preview.example.test/app',
    ]) {
      let requests = 0;
      await expect(browserService(async () => { requests++; return new Response('ok'); }).create({
        actor: actor(), profileId: 'profile-1', sessionId: 'session-1', operationId: 'operation-1',
        url: 'http://127.0.0.1:4173/', commandId: 'invalid-origin', proxyBaseUrl,
      })).rejects.toThrow(/origin/i);
      expect(requests).toBe(0);
    }
  });

  test('issues actor/profile-scoped credentialless bindings only for Session-owned running processes', async () => {
    const descriptions: Array<{ providerProcessId: string; url: string }> = [];
    const service = browserService(undefined, 1024, descriptions);
    const binding = await service.create({
      actor: actor(), profileId: 'profile-1', sessionId: 'session-1', operationId: 'operation-1',
      url: 'http://localhost:4173/app', commandId: 'browser-1', proxyBaseUrl: 'https://preview.cortx.test',
    });
    expect(binding).toMatchObject({
      sessionId: 'session-1', operationId: 'operation-1', sourceUrl: 'http://127.0.0.1:4173/app',
      proxyUrl: 'https://token-1.preview.cortx.test/app',
      websocketProxyUrl: 'wss://token-1.preview.cortx.test/',
      sandbox: { credentialless: true, allowSameOrigin: false, allowDownloads: false, trust: 'untrusted' },
      status: 'ready', frameable: true,
    });
    expect(() => service.get(binding.previewId, { actor: otherActor(), profileId: 'profile-1' })).toThrow(/principal/i);
    expect(() => service.get(binding.previewId, { actor: actor(), profileId: 'profile-2' })).toThrow(/profile/i);
    expect(service.prepareWebSocketByToken(binding.previewId, '/hmr')).toEqual({ url: 'ws://127.0.0.1:4173/hmr', trust: 'untrusted' });
    expect(descriptions).toEqual([{ providerProcessId: 'provider-1', url: 'http://localhost:4173/app' }]);
  });

  test('validates the loopback URL before asking a provider to describe it', async () => {
    const descriptions: Array<{ providerProcessId: string; url: string }> = [];
    const service = browserService(undefined, 1024, descriptions);
    await expect(service.create({ actor: actor(), profileId: 'profile-1', sessionId: 'session-1', operationId: 'operation-1',
      url: 'http://169.254.169.254/latest', commandId: 'ssrf', proxyBaseUrl: 'http://preview.localhost:43127',
    })).rejects.toThrow(/loopback/i);
    expect(descriptions).toEqual([]);
  });

  test('blocks cross-endpoint redirects, ambient credentials, downloads and oversized responses', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const service = browserService(async (url, init) => {
      requests.push({ url: String(url), init });
      if (String(url).endsWith('/redirect')) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
      if (String(url).endsWith('/download')) return new Response('secret', { headers: { 'content-disposition': 'attachment; filename=secret.txt' } });
      return new Response('x'.repeat(32), { headers: { 'content-type': 'text/html', 'x-frame-options': 'DENY' } });
    }, 16);
    const binding = await service.create({ actor: actor(), profileId: 'profile-1', sessionId: 'session-1', operationId: 'operation-1', url: 'http://127.0.0.1:4173/', commandId: 'browser-1', proxyBaseUrl: 'https://preview.cortx.test' });
    await expect(service.fetch(binding.previewId, { actor: actor(), profileId: 'profile-1', path: '/redirect', method: 'GET', headers: { cookie: 'ambient=secret', authorization: 'Bearer secret' } })).rejects.toThrow(/bound endpoint/i);
    await expect(service.fetch(binding.previewId, { actor: actor(), profileId: 'profile-1', path: '/download', method: 'GET', headers: {} })).rejects.toThrow(/download/i);
    await expect(service.fetch(binding.previewId, { actor: actor(), profileId: 'profile-1', path: '/', method: 'GET', headers: {} })).rejects.toThrow(/response limit/i);
    expect(requests.every((request) => !new Headers(request.init?.headers).has('cookie') && !new Headers(request.init?.headers).has('authorization'))).toBe(true);
    await expect(service.fetch(binding.previewId, { actor: actor(), profileId: 'profile-1', path: '/', method: 'POST', headers: {} })).rejects.toThrow(/GET and HEAD/i);
  });

  test('preflights frame restrictions and preserves arbitrary same-origin resource paths and queries', async () => {
    const requests: Array<{ url: string; method?: string }> = [];
    const service = browserService(async (url, init) => {
      requests.push({ url: String(url), method: init?.method });
      if (init?.method === 'HEAD') return new Response(null, { status: 405 });
      if (String(url).endsWith('/app?mode=dev')) {
        return new Response('<h1>blocked</h1>', { headers: { 'x-frame-options': 'DENY', 'content-type': 'text/html' } });
      }
      return new Response('asset', { headers: { 'content-type': 'text/javascript' } });
    });
    const binding = await service.create({
      actor: actor(), profileId: 'profile-1', sessionId: 'session-1', operationId: 'operation-1',
      url: 'http://127.0.0.1:4173/app?mode=dev', commandId: 'browser-1', proxyBaseUrl: 'https://preview.cortx.test',
    });
    expect(binding).toMatchObject({
      proxyUrl: 'https://token-1.preview.cortx.test/app?mode=dev',
      status: 'blocked', frameable: false, externalOpenRequired: true,
    });
    expect(requests.slice(0, 2)).toEqual([
      { url: 'http://127.0.0.1:4173/app?mode=dev', method: 'HEAD' },
      { url: 'http://127.0.0.1:4173/app?mode=dev', method: 'GET' },
    ]);
    const asset = await service.fetchByToken(binding.previewId, {
      path: '/assets/app.js?v=7', method: 'GET', headers: { cookie: 'ambient=secret' },
    });
    expect(requests.at(-1)).toEqual({ url: 'http://127.0.0.1:4173/assets/app.js?v=7', method: 'GET' });
    expect(asset.headers['content-security-policy']).toContain("connect-src 'self'");
    expect(asset.headers['content-security-policy']).not.toMatch(/\bws:|\bwss:/);
  });

  test("treats frame-ancestors 'self' as non-frameable after moving content to the preview origin", async () => {
    const service = browserService(async () => new Response('<h1>same-origin only</h1>', {
      headers: { 'content-security-policy': "default-src 'self'; frame-ancestors 'self'" },
    }));
    const binding = await service.create({
      actor: actor(), profileId: 'profile-1', sessionId: 'session-1', operationId: 'operation-1',
      url: 'http://127.0.0.1:4173/', commandId: 'browser-self', proxyBaseUrl: 'https://preview.cortx.test',
    });
    expect(binding).toMatchObject({ status: 'blocked', frameable: false, externalOpenRequired: true });
  });
});

function browserService(
  fetchImpl: (url: URL | RequestInfo, init?: RequestInit) => Promise<Response> = async () => new Response('ok'),
  maxResponseBytes = 1024,
  descriptions: Array<{ providerProcessId: string; url: string }> = [],
) {
  return new BrowserPreviewDomainService({
    readProcess: async () => processOperation(),
    describeEndpoint: async (url, providerProcessId) => {
      descriptions.push({ providerProcessId, url });
      const normalized = new URL(url.replace('localhost', '127.0.0.1'));
      return { url: normalized.toString(), endpoint: { url: normalized.toString(), origin: normalized.origin, protocol: normalized.protocol as 'http:', address: '127.0.0.1', port: Number(normalized.port) }, provenance: { source: 'browser', trust: 'untrusted', url: normalized.toString(), commandId: 'browser-1' } };
    },
    fetch: Object.assign(fetchImpl, { preconnect: fetch.preconnect }),
    maxResponseBytes,
    now: () => 100,
    createToken: () => 'token-1',
  });
}
function processOperation(): PortableProcessOperation {
  return {
    schemaVersion: 1, operation: { schemaVersion: 1, operationId: 'operation-1', kind: 'process', revision: 1, state: 'running', owner: { type: 'session', id: 'session-1' }, createdAt: 1, updatedAt: 1, resultArtifacts: [] },
    projectId: 'project-1', sessionId: 'session-1', command: { text: 'dev', trust: 'untrusted' }, mode: 'background', attempt: 1,
    target: { kind: 'terminal', label: 'dev' }, workspace: { effectiveWorkspace: '/workspace', deniedPaths: [], permissionBoundary: 'workspace-only', isolation: 'seatbelt' },
    output: { generation: 1, earliestSequence: 1, nextSequence: 1, chunks: [], trust: 'untrusted' }, audit: { commandId: 'c', actorId: 'actor-1', principalId: 'principal-1', source: 'http', effects: ['process.spawn'], startedAt: 1 },
    controls: { input: true, background: true, cancel: true, retry: false }, notifications: [], providerProcessId: 'provider-1',
  };
}
function actor(): PortableActorEnvelope { return { schemaVersion: 1, actorId: 'actor-1', principalId: 'principal-1', kind: 'human', authenticated: true, capabilities: ['workspace.read', 'network.read'], delegationChain: [], executionProfile: 'standard' }; }
function otherActor(): PortableActorEnvelope { return { ...actor(), actorId: 'actor-2', principalId: 'principal-2' }; }
