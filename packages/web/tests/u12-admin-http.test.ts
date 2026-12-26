import { describe, expect, test } from 'bun:test';
import { AdminController } from '@cortx-ai/client';
import { HttpProductTransport } from '@cortx-ai/client';

describe('U12 admin HTTP projection', () => {
  test('maps typed client queries and commands onto the exact admin route inventory', async () => {
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    let revision = 1;
    const transport = new HttpProductTransport({
      apiKey: 'admin-key', baseUrl: 'https://cortx.test',
      request: async (path, init) => {
        requests.push({ path, init });
        if (path === '/admin/profile') return Response.json({ profile: { schemaVersion: 1, profileId: 'profile-1', canonicalOrigin: 'https://cortx.test' } });
        if (path.startsWith('/admin/inventory')) return Response.json({ inventory: inventory(revision) });
        if (path === '/admin/actions') return Response.json({ catalog: { schemaVersion: 1, actions: [], operationKinds: [] } });
        if (path === '/admin/diagnostics') return Response.json({ diagnostics: { schemaVersion: 1, profileId: 'profile-1', generatedAt: 1, compatibility: { protocolVersion: 1, supported: true, message: 'ok' }, diagnostics: [] } });
        if (path === '/admin/commands') {
          revision += 1;
          const body = JSON.parse(String(init?.body));
          expect(body).toEqual({
            commandId: 'admin-command-1', expectedRevision: 1, action: 'setting.set',
            input: { section: 'appearance', key: 'theme', scope: { type: 'project', projectId: 'project-1' }, value: 'dark' },
          });
          return Response.json({ result: { kind: 'completed', inventory: inventory(revision), resources: [], operation: { schemaVersion: 1, operationId: 'operation-1', kind: 'admin.setting.set', revision: 1, state: 'succeeded', owner: { type: 'server-profile', id: 'profile-1' }, createdAt: 1, updatedAt: 1, resultArtifacts: [] } } });
        }
        return Response.json({ error: 'unexpected route' }, { status: 404 });
      },
    });
    const controller = new AdminController({
      transport,
      actor: { principalId: 'human-1', delegationChain: [] },
      createCommandId: () => 'admin-command-1',
    });

    await controller.start({ type: 'project', projectId: 'project-1' });
    await controller.execute('setting.set', { section: 'appearance', key: 'theme', scope: { type: 'project', projectId: 'project-1' }, value: 'dark' });

    expect(requests.map((entry) => entry.path)).toEqual([
      '/admin/profile',
      '/admin/inventory?scope=project&projectId=project-1',
      '/admin/actions',
      '/admin/diagnostics',
      '/admin/commands',
    ]);
  });
});

function inventory(revision: number) {
  return {
    schemaVersion: 1, profileId: 'profile-1', canonicalOrigin: 'https://cortx.test', revision,
    effectiveScope: { type: 'project', projectId: 'project-1' }, items: [], settings: [], operations: [],
  };
}
