import { describe, expect, test } from 'bun:test';
import { AgentsController } from '@cortx-ai/client';
import { HttpProductTransport } from '@cortx-ai/client';

describe('U11 Agents HTTP projection', () => {
  test('maps Child Session commands and queries to the Server-owned routes', async () => {
    const requests: Array<{ path: string; init: RequestInit }> = [];
    const transport = new HttpProductTransport({
      apiKey: 'key', baseUrl: 'https://cortx.test',
      request: async (path, init = {}) => {
        requests.push({ path, init });
        if (path.endsWith('/children') && init.method !== 'POST') return Response.json({ children: [] });
        if (path.endsWith('/agent-context')) return Response.json({ context: creation().context });
        if (path === '/agent/actions') return Response.json({ catalog: { revision: 'one', actions: [] } });
        return Response.json(path.endsWith('/messages') || path.endsWith('/interrupt')
          ? { session: creation().productSession }
          : { result: creation() }, { status: path.endsWith('/children') ? 201 : 200 });
      },
    });
    const controller = new AgentsController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      createCommandId: () => 'command-1',
    });
    const created = await controller.createChildSession({
      projectId: 'project-1', parentSessionId: 'session-1', expectedParentRevision: 1,
      title: 'Child', prompt: 'Work',
      delegation: { capabilities: ['workspace.read'], models: ['test'], tools: [], skills: [], egressDestinations: [], permissionProfile: 'standard' },
    });
    await controller.loadChildren({ projectId: 'project-1', parentSessionId: 'session-1' });
    await controller.loadContext({ sessionId: created.productSession.sessionId });
    await controller.loadActionCatalog();
    await controller.messageChild({ projectId: 'project-1', parentSessionId: 'session-1', childSessionId: created.productSession.sessionId, expectedRevision: 2, message: 'status?' });
    await controller.interruptChild({ projectId: 'project-1', parentSessionId: 'session-1', childSessionId: created.productSession.sessionId, expectedRevision: 2, reason: 'stop' });

    expect(requests.map((item) => [item.init.method ?? 'GET', item.path])).toEqual([
      ['POST', '/sessions/session-1/children'],
      ['GET', '/sessions/session-1/children'],
      ['GET', '/sessions/session-child/agent-context'],
      ['GET', '/agent/actions'],
      ['POST', '/sessions/session-1/children/session-child/messages'],
      ['POST', '/sessions/session-1/children/session-child/interrupt'],
    ]);
    expect(JSON.parse(String(requests[0]!.init.body))).toMatchObject({ commandId: 'command-1', expectedRevision: 1 });
  });
});

function creation(): any {
  return {
    productSession: { schemaVersion: 2, sessionId: 'session-child', projectId: 'project-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a', title: 'Child', state: 'active', pinned: false, revision: 2, createdAt: 1, updatedAt: 1, lineage: { parentSessionId: 'session-1' }, effectiveConfiguration: {} },
    runtimeSession: { id: 'session-child', model: 'test', workingDirectory: '/workspace', runPhase: 'idle', resumable: true },
    context: { schemaVersion: 1, project: { projectId: 'project-1', profileId: 'profile-1', runtimeDomainId: 'runtime-1', workspaceRoot: '/workspace' }, productSession: { sessionId: 'session-child', parentSessionId: 'session-1', rootSessionId: 'session-1', title: 'Child', revision: 2 }, session: { sessionId: 'session-child', model: 'test', runPhase: 'idle' }, tools: [], skills: [], agents: [], files: [], commands: [], prompts: [], plugins: [], mcp: [], policy: { approval: 'authenticated-human-only', permissionProfile: 'standard', capabilities: [], egressDestinations: [] }, budget: { maxDepth: 4, maxChildren: 8, maxConcurrentChildren: 4, maxTokens: 1000, maxTimeMs: 1000, consumedTokens: 0, elapsedMs: 0 }, recovery: { resumable: true }, provenance: { source: 'runtime-server', trust: 'trusted', untrustedContextPresent: false } },
    toolResult: { ok: true, kind: 'child-session-created', message: 'created', refs: { parentSessionId: 'session-1', childSessionId: 'session-child', sessionId: 'session-child' } },
  };
}
