import { describe, expect, test } from 'bun:test';
import {
  AgentsController,
  type PortableTransport,
} from '../src/index.js';

describe('U11 AgentsController', () => {
  test('projects the shared Child Session use cases and retains commandId across a lost response', async () => {
    const commands: any[] = [];
    let fail = true;
    const transport: PortableTransport = {
      async command(envelope) {
        commands.push(envelope);
        if (fail) {
          fail = false;
          return { ok: false as const, error: { kind: 'error' as const, protocolVersion: 1 as const, code: 'client_transport_error', message: 'lost response', retryable: true } };
        }
        return { ok: true as const, value: creation() };
      },
      async query() { return { ok: true as const, value: [] }; },
      subscribe() { return { close() {}, done: Promise.resolve() }; },
    };
    const controller = new AgentsController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      createCommandId: () => 'stable-child-command',
    });
    const input = {
      projectId: 'project-1',
      parentSessionId: 'session-1',
      expectedParentRevision: 3,
      title: 'Child',
      prompt: 'Do bounded work',
      delegation: { capabilities: ['workspace.read'], models: ['test'], tools: [], skills: [], egressDestinations: [], permissionProfile: 'standard' as const },
    };

    await expect(controller.createChildSession(input)).rejects.toThrow('lost response');
    const result = await controller.createChildSession(input);

    expect(result.productSession.sessionId).toBe('session-child');
    expect(commands).toHaveLength(2);
    expect(commands[0].commandId).toBe(commands[1].commandId);
    expect(commands[0]).toMatchObject({
      useCaseId: 'uc.child-session.create',
      scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1', revision: '3' }],
      expected: { kind: 'resource-revision', value: '3' },
    });
  });

  test('ignores a late child-list response after switching parent Sessions', async () => {
    const queries: Array<{ parentSessionId: string; resolve(value: unknown): void }> = [];
    const transport: PortableTransport = {
      async command() { return { ok: true as const, value: creation() }; },
      query(envelope) {
        const parentSessionId = String(envelope.input.parentSessionId);
        return new Promise((resolve) => queries.push({ parentSessionId, resolve })) as never;
      },
      subscribe() { return { close() {}, done: Promise.resolve() }; },
    };
    const controller = new AgentsController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
    });

    const first = controller.loadChildren({ projectId: 'project-1', parentSessionId: 'session-a' });
    const second = controller.loadChildren({ projectId: 'project-1', parentSessionId: 'session-b' });
    queries.find((query) => query.parentSessionId === 'session-b')!.resolve({ ok: true as const, value: [child('session-b', 'child-b')] });
    await second;
    queries.find((query) => query.parentSessionId === 'session-a')!.resolve({ ok: true as const, value: [child('session-a', 'child-a')] });
    await first;

    expect(controller.getSnapshot()).toMatchObject({
      parentSessionId: 'session-b',
      children: [{ sessionId: 'child-b', lineage: { parentSessionId: 'session-b' } }],
    });
  });
});

function child(parentSessionId: string, sessionId: string) {
  return {
    ...creation().productSession,
    sessionId,
    title: sessionId,
    lineage: { parentSessionId },
  };
}

function creation() {
  return {
    productSession: {
      schemaVersion: 2, sessionId: 'session-child', projectId: 'project-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a',
      title: 'Child', state: 'active', pinned: false, revision: 2, createdAt: 1, updatedAt: 1,
      lineage: { parentSessionId: 'session-1' }, effectiveConfiguration: {},
    },
    runtimeSession: { id: 'session-child', model: 'test', workingDirectory: '/workspace', runPhase: 'idle', resumable: true },
    context: {
      schemaVersion: 1, project: { projectId: 'project-1', profileId: 'profile-1', runtimeDomainId: 'runtime-1', workspaceRoot: '/workspace' },
      productSession: { sessionId: 'session-child', parentSessionId: 'session-1', rootSessionId: 'session-1', title: 'Child', revision: 2 },
      session: { sessionId: 'session-child', model: 'test', runPhase: 'idle' }, tools: [], skills: [], agents: [], files: [], commands: [], prompts: [], plugins: [], mcp: [],
      policy: { approval: 'authenticated-human-only', permissionProfile: 'standard', capabilities: ['workspace.read'], egressDestinations: [] },
      budget: { maxDepth: 4, maxChildren: 8, maxConcurrentChildren: 4, maxTokens: 1000, maxTimeMs: 1000, consumedTokens: 0, elapsedMs: 0 },
      recovery: { resumable: true }, provenance: { source: 'runtime-server', trust: 'trusted', untrustedContextPresent: false },
    },
    toolResult: { ok: true, kind: 'child-session-created', message: 'created', refs: { parentSessionId: 'session-1', childSessionId: 'session-child', sessionId: 'session-child' } },
  };
}
