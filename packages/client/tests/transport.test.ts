import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PortableCommandEnvelope, PortableQueryEnvelope } from '@cortx-ai/sdk';
import { authenticatedFetch, createHttpConnection, CLIENT_TRANSPORT_PROTOCOL_VERSION, type PortableTransport, type PortableTransportResult } from '../src/index';

describe('@cortx-ai/client transport boundary', () => {
  test('a React-free transport can carry portable commands and queries', async () => {
    const calls: string[] = [];
    const transport: PortableTransport = {
      async command<TOutput>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<TOutput>> {
        calls.push(envelope.commandId);
        return { ok: true, value: { accepted: true } as TOutput };
      },
      async query<TOutput>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<TOutput>> {
        calls.push(envelope.queryId);
        return { ok: true, value: { items: [] } as TOutput };
      },
      subscribe() {
        return { close() {}, done: Promise.resolve() };
      },
    };

    expect(CLIENT_TRANSPORT_PROTOCOL_VERSION).toBe(1);
    expect(
      await transport.command<{ accepted: boolean }>({
        kind: 'command',
        protocolVersion: 1,
        commandId: 'c1',
        useCaseId: 'uc.session.abort',
        actor: { principalId: 'principal:human', delegationChain: [] },
        scopes: [{ type: 'session', id: 's1' }],
        expected: { kind: 'runtime-incarnation', value: 'runtime-1' },
        input: {},
      }),
    ).toEqual({ ok: true, value: { accepted: true } });
    expect(
      await transport.query<{ items: unknown[] }>({
        kind: 'query',
        protocolVersion: 1,
        queryId: 'q1',
        useCaseId: 'uc.session.list',
        actor: { principalId: 'principal:human', delegationChain: [] },
        scopes: [],
        input: {},
      }),
    ).toEqual({ ok: true, value: { items: [] } });
    expect(calls).toEqual(['c1', 'q1']);
  });

  test('the client package has no React dependency or source import', () => {
    const manifest = readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8');
    const source = readFileSync(join(import.meta.dir, '..', 'src', 'transport', 'transport.ts'), 'utf8');

    expect(manifest).not.toMatch(/"react(?:-dom)?"/);
    expect(source).not.toMatch(/from ['"]react['"]|react-dom/);
  });

  test('the default browser fetch keeps the global receiver instead of the connection object', async () => {
    const originalFetch = globalThis.fetch;
    let receiver: unknown;
    globalThis.fetch = function (this: unknown) {
      receiver = this;
      return Promise.resolve(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    } as typeof fetch;
    try {
      const connection = createHttpConnection('', 'https://cortx.test');
      await authenticatedFetch(connection, '/health');
      expect(receiver).toBe(globalThis);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
