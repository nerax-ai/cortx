import { describe, expect, test } from 'bun:test';
import {
  OPERATION_ENVELOPE_SCHEMA_VERSION,
  PROCESS_OPERATION_SCHEMA_VERSION,
  type PortableProcessOperation,
} from '../src/index';

describe('U9 process Operation contracts', () => {
  test('serializes Session ownership, bounded output recovery and audit metadata', () => {
    const value: PortableProcessOperation = {
      schemaVersion: PROCESS_OPERATION_SCHEMA_VERSION,
      operation: {
        schemaVersion: OPERATION_ENVELOPE_SCHEMA_VERSION,
        operationId: 'operation-1',
        kind: 'process',
        revision: 4,
        state: 'running',
        owner: { type: 'session', id: 'session-1', revision: '2' },
        createdAt: 100,
        updatedAt: 120,
        progress: { completed: 0, message: 'Running command' },
        resultArtifacts: [],
      },
      projectId: 'project-1',
      sessionId: 'session-1',
      command: { text: 'bun run dev', trust: 'untrusted' },
      mode: 'background',
      attempt: 1,
      target: { kind: 'terminal', label: 'bun run dev' },
      workspace: {
        effectiveWorkspace: '/workspace',
        deniedPaths: ['/workspace/.cortx'],
        permissionBoundary: 'workspace-only',
        isolation: 'seatbelt',
      },
      output: {
        generation: 1,
        earliestSequence: 9,
        nextSequence: 11,
        chunks: [
          { sequence: 9, stream: 'stdout', text: 'ready\n', timestamp: 110 },
          { sequence: 10, stream: 'stderr', text: 'warning\n', timestamp: 115 },
        ],
        gap: { after: 1, earliestAvailable: 9, recovery: 'artifact' },
        trust: 'untrusted',
      },
      audit: {
        commandId: 'command-1',
        actorId: 'actor-1',
        principalId: 'principal-1',
        source: 'http',
        effects: ['process.spawn'],
        startedAt: 100,
      },
      controls: { input: true, background: true, cancel: true, retry: false },
      notifications: [],
    };

    expect(JSON.parse(JSON.stringify(value))).toEqual(value);
    expect(value.operation.owner).toMatchObject({ type: 'session', id: 'session-1' });
    expect(value.output.trust).toBe('untrusted');
  });
});
