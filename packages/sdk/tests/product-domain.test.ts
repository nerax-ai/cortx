import { describe, expect, test } from 'bun:test';
import {
  PRODUCT_DOMAIN_SCHEMA_VERSION,
  type PortableProject,
  type PortableProjectSession,
} from '../src/index';

describe('portable product domain contracts', () => {
  test('Project and Session aggregates round-trip without a Task identity layer', () => {
    const project: PortableProject = {
      schemaVersion: PRODUCT_DOMAIN_SCHEMA_VERSION,
      projectId: 'project-1',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-domain-1',
      ownerPrincipalId: 'principal-1',
      title: 'Cortx',
      workspace: { canonicalPath: '/workspace/cortx', trusted: true },
      defaults: { model: 'fixture-model' },
      pinned: true,
      state: 'active',
      revision: 2,
      createdAt: 100,
      updatedAt: 101,
    };
    const session: PortableProjectSession = {
      schemaVersion: PRODUCT_DOMAIN_SCHEMA_VERSION,
      sessionId: 'session-1',
      projectId: project.projectId,
      profileId: project.profileId,
      ownerPrincipalId: project.ownerPrincipalId,
      title: 'Implement product identity',
      state: 'active',
      pinned: false,
      revision: 3,
      createdAt: 102,
      updatedAt: 103,
      lineage: { forkedFromSessionId: 'session-root' },
      effectiveConfiguration: {
        agentPreset: {
          presetId: 'preset-1',
          agent: { plugin: 'review-tools', id: 'review-tools:agent:reviewer' },
          overrides: { model: 'fixture-model', reasoningEffort: 'high' },
        },
      },
    };

    expect(JSON.parse(JSON.stringify({ project, session }))).toEqual({ project, session });
    expect(session).not.toHaveProperty('taskId');
    expect(session).not.toHaveProperty('sessionIds');
    expect(session).not.toHaveProperty('currentSessionId');
  });
});
