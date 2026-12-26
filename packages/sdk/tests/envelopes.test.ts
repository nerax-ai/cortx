import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableQueryEnvelope,
  type PortableResourceReference,
} from '../src/index';

describe('portable SDK envelopes', () => {
  test('command, query, error and resource-reference envelopes round-trip as data', () => {
    const resource: PortableResourceReference = {
      type: 'session',
      id: 'session-1',
      revision: '7',
    };
    const command: PortableCommandEnvelope<{ message: string }> = {
      kind: 'command',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      commandId: 'command-1',
      useCaseId: 'uc.session.prompt',
      actor: { principalId: 'principal:human', delegationChain: [] },
      scopes: [resource],
      expected: { kind: 'runtime-incarnation', value: 'runtime-1' },
      input: { message: 'hello' },
    };
    const query: PortableQueryEnvelope<{ before: number }> = {
      kind: 'query',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      queryId: 'query-1',
      useCaseId: 'uc.session.history.list',
      actor: { principalId: 'principal:human', delegationChain: [] },
      scopes: [resource],
      input: { before: 7 },
    };
    const error: PortableErrorEnvelope = {
      kind: 'error',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      code: 'revision_conflict',
      message: 'The resource changed.',
      retryable: true,
      resource,
      details: { expected: '7', actual: '8' },
    };

    const value = { command, query, error, resource };
    expect(JSON.parse(JSON.stringify(value))).toEqual(value);
  });

  test('envelope modules stay data-only and portable', () => {
    const root = join(import.meta.dir, '..', 'src', 'envelopes');
    const source = readdirSync(root)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => readFileSync(join(root, file), 'utf8'))
      .join('\n');

    expect(source).not.toMatch(/@cortx-ai\/(runtime|server)/);
    expect(source).not.toMatch(/from ['"]react['"]|react-dom/);
  });
});
