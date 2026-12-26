import { describe, expect, test } from 'bun:test';
import { type PortableCommandEnvelope } from '@cortx-ai/sdk';
import { ACTION_CAPABILITIES, defineActionDescriptor } from '@cortx-ai/runtime';
import { SharedServerAuthorizationMiddleware, actorFromAuthPrincipal } from '../src/authorization';
import type { AuthPrincipal } from '../src/auth';

const command: PortableCommandEnvelope<{ payload: string }> = {
  kind: 'command',
  protocolVersion: 1,
  commandId: 'command-1',
  useCaseId: 'uc.plugin.install',
  actor: { principalId: 'forged-human', delegationChain: [] },
  scopes: [{ type: 'server-profile', id: 'profile-1', revision: '3' }],
  expected: { kind: 'resource-revision', value: '3' },
  input: { payload: 'fixture' },
};

const descriptor = defineActionDescriptor({
  useCaseId: 'uc.plugin.install',
  inputSchema: { id: 'schema.plugin.install.input', version: 1 },
  outputSchema: { id: 'schema.plugin.install.output', version: 1 },
  commandClass: 'mutation',
  applicableScopes: [{ kind: 'server-profile', presence: 'required', revision: 'required' }],
  versionFence: { kind: 'scope-revision', scope: 'server-profile' },
  agentClass: 'proposal',
  effects: [{ kind: 'plugin.manage' }, { kind: 'external.write' }],
  approvalPolicy: 'authenticated-human',
  unattendedEligibility: 'attention-required',
  resumability: 'operation-managed',
  requiredCapabilities: [ACTION_CAPABILITIES.pluginManage],
  egress: {
    destinations: [{ kind: 'plugin-source', value: 'https://plugins.example.test' }],
    dataClasses: ['plugin.package'],
  },
});

describe('shared Server authorization middleware contract', () => {
  test('grants default Web administrator principals Workbench read and write capabilities', () => {
    const actor = actorFromAuthPrincipal({
      id: 'default',
      isAdmin: true,
      pluginGrants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'],
    });

    expect(actor).toMatchObject({ kind: 'human', authenticated: true });
    expect(actor.capabilities).toContain(ACTION_CAPABILITIES.workspaceRead);
    expect(actor.capabilities).toContain(ACTION_CAPABILITIES.workspaceWrite);
    expect(actor.capabilities).toContain(ACTION_CAPABILITIES.serverAdmin);
  });

  test('derives the actor only from AuthPrincipal and invokes Runtime admission', () => {
    const principal: AuthPrincipal = {
      id: 'automation-1',
      isAdmin: false,
      pluginGrants: ['plugins.manage'],
      actorKind: 'automation',
      actionCapabilities: [ACTION_CAPABILITIES.pluginManage],
    };
    const result = new SharedServerAuthorizationMiddleware().authorize(principal, { descriptor, command });

    expect(result.actor).toMatchObject({
      actorId: 'auth:automation-1',
      kind: 'automation',
      principalId: 'automation-1',
    });
    expect(result.actor.principalId).not.toBe(command.actor.principalId);
    expect(result.decision).toMatchObject({ kind: 'attention-required' });
  });

  test('full-access remains a workspace execution profile, not administrator authority', () => {
    const actor = actorFromAuthPrincipal({
      id: 'agent-1',
      isAdmin: false,
      pluginGrants: [],
      actorKind: 'agent',
      actionCapabilities: [ACTION_CAPABILITIES.workspaceWrite],
      executionProfile: 'full-access',
    });

    expect(actor.capabilities).toEqual([ACTION_CAPABILITIES.workspaceWrite]);
    expect(actor.capabilities).not.toContain(ACTION_CAPABILITIES.serverAdmin);
    expect(actor.capabilities).not.toContain(ACTION_CAPABILITIES.humanApprove);
  });
});
