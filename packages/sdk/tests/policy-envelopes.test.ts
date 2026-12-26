import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACTION_PROPOSAL_SCHEMA_VERSION,
  OPERATION_ENVELOPE_SCHEMA_VERSION,
  type PortableActionProposal,
  type PortableActorEnvelope,
  type PortableOperationEnvelope,
  type PortableStructuredResult,
} from '../src/index';

describe('portable policy and Operation envelopes', () => {
  test('actor, proposal, safe result and Operation contracts round-trip as data', () => {
    const actor: PortableActorEnvelope = {
      schemaVersion: 1,
      actorId: 'agent-1',
      kind: 'agent',
      principalId: 'human-1',
      authenticated: true,
      capabilities: ['workspace.read'],
      delegationChain: [],
      executionProfile: 'standard',
    };
    const result: PortableStructuredResult = {
      data: { ok: true },
      resources: [{ type: 'artifact', id: 'artifact-1', revision: '1' }],
    };
    const proposal: PortableActionProposal = {
      schemaVersion: ACTION_PROPOSAL_SCHEMA_VERSION,
      proposalId: 'proposal-1',
      useCaseId: 'uc.export.create',
      proposedBy: actor,
      parameters: { format: 'zip' },
      effects: [{ kind: 'external.write' }],
      revisions: [{ type: 'project', id: 'project-1', revision: '3' }],
      destinations: [{ kind: 'https-origin', value: 'https://exports.example.test' }],
      egress: {
        destinations: [{ kind: 'https-origin', value: 'https://exports.example.test' }],
        dataClasses: ['artifact.content'],
      },
      createdAt: 1,
      expiresAt: 10,
      actionHash: 'sha256:test',
      state: 'proposed',
      revision: 1,
    };
    const operation: PortableOperationEnvelope = {
      schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
      operationId: 'operation-1',
      kind: 'export',
      revision: 1,
      state: 'queued',
      owner: { type: 'session', id: 'session-1', revision: '2' },
      createdAt: 1,
      updatedAt: 1,
      progress: { completed: 0, total: 1, unit: 'stage' },
      resultArtifacts: [],
    };

    expect(JSON.parse(JSON.stringify({ actor, result, proposal, operation }))).toEqual({
      actor,
      result,
      proposal,
      operation,
    });
  });

  test('all policy envelopes stay free of Runtime, Server and React imports', () => {
    const root = join(import.meta.dir, '..', 'src', 'envelopes');
    const source = readdirSync(root)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => readFileSync(join(root, file), 'utf8'))
      .join('\n');

    expect(source).not.toMatch(/@cortx-ai\/(runtime|server)/);
    expect(source).not.toMatch(/from ['"]react['"]|react-dom/);
  });
});
