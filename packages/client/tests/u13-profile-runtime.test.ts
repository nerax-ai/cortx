import { describe, expect, test } from 'bun:test';
import {
  ClientProfileRegistry,
  HttpProductTransport,
  type ClientProtocolHandshake,
  type PortableTransport,
} from '../src/index';
import type { PortableCommandEnvelope } from '@cortx-ai/sdk';

describe('U13 client profile runtime', () => {
  test('keeps transport, cache, receipt identity, and generation isolated per activation', async () => {
    const transports: FakeTransport[] = [];
    const registry = new ClientProfileRegistry({
      createTransport(profile) {
        const transport = new FakeTransport(profile.profileId);
        transports.push(transport);
        return transport;
      },
    });

    const alpha = await registry.activate(profile('alpha', 'https://alpha.example'));
    alpha.cache.set('task:one', { revision: 3 });
    const alphaCommand = alpha.receipts.commandId('task:one:rename', '3');
    expect(alpha.receipts.commandId('task:one:rename', '3')).toBe(alphaCommand);

    const beta = await registry.activate(profile('beta', 'https://beta.example'));
    expect(alpha.transport.closed).toBe(true);
    expect(beta.generation).toBeGreaterThan(alpha.generation);
    expect(beta.cache.has('task:one')).toBe(false);
    expect(beta.receipts.commandId('task:one:rename', '3')).not.toBe(alphaCommand);

    const alphaAgain = await registry.activate(profile('alpha', 'https://alpha.example'));
    expect(beta.transport.closed).toBe(true);
    expect(alphaAgain.transport).not.toBe(alpha.transport);
    expect(alphaAgain.cache.has('task:one')).toBe(false);
    expect(alphaAgain.generation).toBeGreaterThan(beta.generation);
    expect(transports).toHaveLength(3);
  });

  test('generation fences late profile work and revision changes invalidate command identity', async () => {
    const registry = new ClientProfileRegistry({ createTransport: (value) => new FakeTransport(value.profileId) });
    const alpha = await registry.activate(profile('alpha', 'https://alpha.example'));
    const deferred = Promise.withResolvers<string>();
    const late = alpha.run(() => deferred.promise);

    await registry.activate(profile('beta', 'https://beta.example'));
    deferred.resolve('stale alpha');
    await expect(late).rejects.toMatchObject({ code: 'stale_generation' });

    const beta = registry.active!;
    const revisionOne = beta.receipts.commandId('task:one:rename', '1');
    const revisionTwo = beta.receipts.commandId('task:one:rename', '2');
    expect(revisionTwo).not.toBe(revisionOne);
  });

  test('a slower activation cannot replace a newer active profile', async () => {
    const alphaHandshake = Promise.withResolvers<ClientProtocolHandshake>();
    const transports: FakeTransport[] = [];
    const registry = new ClientProfileRegistry({
      createTransport(value) {
        const transport = new FakeTransport(
          value.profileId,
          value.profileId === 'alpha' ? alphaHandshake.promise : undefined,
        );
        transports.push(transport);
        return transport;
      },
    });

    const alphaActivation = registry.activate(profile('alpha', 'https://alpha.example'));
    const beta = await registry.activate(profile('beta', 'https://beta.example'));
    alphaHandshake.resolve(handshake('alpha', 'https://alpha.example'));

    await expect(alphaActivation).rejects.toMatchObject({ code: 'stale_generation' });
    expect(registry.active).toBe(beta);
    expect(beta.profile.profileId).toBe('beta');
    expect(transports[0]?.closed).toBe(true);
    expect(transports[1]?.closed).toBe(false);
  });

  test('HTTP transport performs a typed compatibility handshake before domain traffic', async () => {
    const calls: Array<{ path: string; init: RequestInit }> = [];
    const transport = new HttpProductTransport({
      apiKey: 'profile-key',
      baseUrl: 'https://cortx.example',
      request: async (path, init = {}) => {
        calls.push({ path, init });
        return Response.json(handshake('profile-1', 'https://cortx.example'));
      },
    });

    const value = await transport.handshake({ profileId: 'profile-1', clientVersion: '0.2.0' });

    expect(value).toMatchObject({ compatible: true, server: { profileId: 'profile-1' } });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('/protocol/handshake');
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get('authorization')).toBe('Bearer profile-key');
    expect(headers.get('x-cortx-protocol-version')).toBe('1');
    expect(headers.get('x-cortx-client-version')).toBe('0.2.0');
  });

  test('a proxy-authenticated handshake does not send an empty Authorization override', async () => {
    let sent: Headers | undefined;
    const transport = new HttpProductTransport({ request: async (_path, init) => {
      sent = new Headers(init?.headers);
      return Response.json(handshake('web', 'http://127.0.0.1'));
    } });
    await transport.handshake({ profileId: 'web', clientVersion: '0.2.0' });
    expect(sent?.has('authorization')).toBe(false);
    expect(sent?.get('x-cortx-protocol-version')).toBe('1');
    transport.close();
  });

  test('HTTP transport maps permanent Session removal to the canonical product route', async () => {
    const calls: Array<{ path: string; init: RequestInit }> = [];
    const transport = new HttpProductTransport({
      request: async (path, init = {}) => {
        calls.push({ path, init });
        return Response.json({ session: { sessionId: 'session-1', revision: 4 } });
      },
    });
    const envelope: PortableCommandEnvelope = {
      kind: 'command',
      protocolVersion: 1,
      commandId: 'remove-1',
      useCaseId: 'uc.session.remove',
      actor: { principalId: 'principal-a', delegationChain: [] },
      scopes: [{ type: 'session', id: 'session-1', revision: '3' }],
      expected: { kind: 'resource-revision', value: '3' },
      input: { sessionId: 'session-1' },
    };

    const result = await transport.command(envelope);

    expect(result).toMatchObject({ ok: true, value: { sessionId: 'session-1', revision: 4 } });
    expect(calls[0]?.path).toBe('/product/sessions/session-1');
    expect(calls[0]?.init.method).toBe('DELETE');
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      commandId: 'remove-1',
      expectedRevision: 3,
      sessionId: 'session-1',
    });
  });
});

function profile(profileId: string, canonicalOrigin: string) {
  return { profileId, canonicalOrigin, apiKey: `${profileId}-key` };
}

function handshake(profileId: string, canonicalOrigin = `https://${profileId}.example`): ClientProtocolHandshake {
  return {
    schemaVersion: 1,
    protocolVersion: 1,
    compatible: true,
    server: { profileId, canonicalOrigin, version: '0.2.0' },
    runtime: { incarnation: `${profileId}-runtime` },
    streams: {
      session: { maxConnectionsGlobal: 32, maxConnectionsPerPrincipal: 8, maxConnectionsPerScope: 2, maxBufferedFramesPerConnection: 256 },
      projection: { maxConnectionsGlobal: 32, maxConnectionsPerPrincipal: 8, maxConnectionsPerScope: 2, maxBufferedFramesPerConnection: 256 },
    },
    request: { maxBodyBytes: 1_048_576 },
  };
}

class FakeTransport implements PortableTransport {
  closed = false;

  constructor(
    readonly profileId: string,
    private readonly handshakeResult?: Promise<ClientProtocolHandshake>,
  ) {}

  async handshake(): Promise<ClientProtocolHandshake> {
    return this.handshakeResult ?? handshake(this.profileId);
  }

  async command<TOutput>(): Promise<{ ok: true; value: TOutput }> {
    return { ok: true, value: {} as TOutput };
  }

  async query<TOutput>(): Promise<{ ok: true; value: TOutput }> {
    return { ok: true, value: {} as TOutput };
  }

  subscribe() {
    return { close() {}, done: Promise.resolve() };
  }

  close(): void {
    this.closed = true;
  }
}
