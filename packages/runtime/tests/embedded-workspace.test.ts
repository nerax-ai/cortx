import { expect, test } from 'bun:test';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { defineCortxPlugin, defineContributionBinding, WORKSPACE_PROVIDER_CONTRIBUTION, type WorkspaceProviderBoundary } from '@cortx-ai/sdk';
import { ProjectDomain } from '../src/project-domain.js';
import { CortxHostScope } from '../src/host-scope.js';

test('an embedded workspace host passes selected native options without changing other instances', async () => {
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ root: '/tmp', runtimeDomainId: 'embedded-workspace',
    secretsBackend: new MemoryPluginSecretsBackend('embedded-workspace') }) });
  const scope = new CortxHostScope('embedded', 'application');
  const boundary: WorkspaceProviderBoundary = { root: '/tmp', realRoot: '/tmp', deniedPaths: [], network: { mode: 'deny' }, environment: { allow: [] } };
  try {
    await project.register(defineCortxPlugin({ manifest: { manifestVersion: 1, id: 'workspace', name: 'workspace', version: '1.0.0', runtime: { main: 'inline' },
      contributes: { [WORKSPACE_PROVIDER_CONTRIBUTION]: [{ id: 'provider', executable: true, schema: { fields: [{ name: 'prefix', type: 'string', required: true }] } }] } },
      setup(ctx) { ctx.bind(defineContributionBinding(WORKSPACE_PROVIDER_CONTRIBUTION, 'provider', options => ({ prefix: options.prefix }) as never)); } }));
    const first = await project.createWorkspaceCapabilityProvider('workspace/provider', scope, boundary, { prefix: 'first' });
    const second = await project.createWorkspaceCapabilityProvider('workspace/provider', scope, boundary, { prefix: 'second' });
    expect((first as unknown as { prefix: string }).prefix).toBe('first');
    expect((second as unknown as { prefix: string }).prefix).toBe('second');
  } finally { await scope.close(); await project.close(); }
});
