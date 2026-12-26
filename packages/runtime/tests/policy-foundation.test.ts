import { describe, expect, test } from 'bun:test';
import type { PortableCommandEnvelope } from '@cortx-ai/sdk';
import {
  ActionAdmissionBoundary,
  ACTION_CAPABILITIES,
  createActor,
  defineActionDescriptor,
  delegateActor,
} from '../src/index';

const boundary = new ActionAdmissionBoundary();

function command(
  scopes: PortableCommandEnvelope['scopes'],
  expected: PortableCommandEnvelope['expected'],
  useCaseId = 'uc.session.test',
): PortableCommandEnvelope<{ value: string }> {
  return {
    kind: 'command',
    protocolVersion: 1,
    commandId: crypto.randomUUID(),
    useCaseId,
    actor: { principalId: 'human-1', delegationChain: [] },
    scopes,
    expected,
    input: { value: 'test' },
  };
}

describe('application use-case admission policy', () => {
  test('create commands omit nonexistent scopes while mutations require their real target revision', () => {
    const actor = createActor({
      actorId: 'human-1',
      kind: 'human',
      principalId: 'human-1',
      authenticated: true,
      capabilities: [ACTION_CAPABILITIES.workspaceWrite],
    });
    const createDescriptor = defineActionDescriptor({
      useCaseId: 'uc.session.test',
      inputSchema: { id: 'schema.session.create.input', version: 1 },
      outputSchema: { id: 'schema.session.output', version: 1 },
      commandClass: 'create',
      applicableScopes: [{ kind: 'project', presence: 'required', revision: 'none' }],
      versionFence: { kind: 'runtime-incarnation' },
      agentClass: 'direct',
      effects: [{ kind: 'workspace.write' }],
      approvalPolicy: 'none',
      unattendedEligibility: 'allowed',
      resumability: 'not-resumable',
      requiredCapabilities: [ACTION_CAPABILITIES.workspaceWrite],
      egress: { destinations: [], dataClasses: [] },
    });

    expect(
      boundary.admit({
        actor,
        descriptor: createDescriptor,
        command: command([{ type: 'project', id: 'project-1', revision: '4' }], {
          kind: 'runtime-incarnation',
          value: 'runtime-1',
        }),
      }),
    ).toMatchObject({ kind: 'direct' });
    expect(
      boundary.admit({
        actor,
        descriptor: createDescriptor,
        command: command(
          [
            { type: 'project', id: 'project-1', revision: '4' },
            { type: 'session', id: 'fake-session' },
          ],
          { kind: 'runtime-incarnation', value: 'runtime-1' },
        ),
      }),
    ).toMatchObject({ kind: 'denied', code: 'scope_not_applicable' });

    const mutationDescriptor = defineActionDescriptor({
      ...createDescriptor,
      commandClass: 'mutation',
      applicableScopes: [{ kind: 'session', presence: 'required', revision: 'required' }],
      versionFence: { kind: 'scope-revision', scope: 'session' },
    });
    expect(
      boundary.admit({
        actor,
        descriptor: mutationDescriptor,
        command: command([{ type: 'session', id: 'session-1' }], { kind: 'resource-revision', value: '7' }),
      }),
    ).toMatchObject({ kind: 'denied', code: 'missing_scope_revision' });
    expect(
      boundary.admit({
        actor,
        descriptor: mutationDescriptor,
        command: command([{ type: 'session', id: 'session-1', revision: '7' }], {
          kind: 'resource-revision',
          value: '7',
        }),
      }),
    ).toMatchObject({ kind: 'direct' });
  });

  test('delegation is an intersection and full-access cannot escalate sensitive authority', () => {
    const human = createActor({
      actorId: 'human-1',
      kind: 'human',
      principalId: 'human-1',
      authenticated: true,
      capabilities: [
        ACTION_CAPABILITIES.workspaceWrite,
        ACTION_CAPABILITIES.serverAdmin,
        ACTION_CAPABILITIES.secretSubmit,
        ACTION_CAPABILITIES.trustManage,
        ACTION_CAPABILITIES.pluginManage,
        ACTION_CAPABILITIES.humanApprove,
      ],
    });
    const agent = delegateActor(human, {
      actorId: 'agent-1',
      kind: 'agent',
      capabilities: [
        ACTION_CAPABILITIES.workspaceWrite,
        ACTION_CAPABILITIES.serverAdmin,
        ACTION_CAPABILITIES.secretSubmit,
        ACTION_CAPABILITIES.trustManage,
        ACTION_CAPABILITIES.pluginManage,
        ACTION_CAPABILITIES.humanApprove,
        'capability.not-owned',
      ],
      executionProfile: 'full-access',
    });
    const child = delegateActor(agent, {
      actorId: 'child-1',
      kind: 'child-agent',
      capabilities: [ACTION_CAPABILITIES.workspaceWrite, ACTION_CAPABILITIES.serverAdmin],
    });

    expect(agent.capabilities).toEqual([ACTION_CAPABILITIES.workspaceWrite]);
    expect(child.capabilities).toEqual([ACTION_CAPABILITIES.workspaceWrite]);
    expect(agent.delegationChain.map((hop) => hop.actorId)).toEqual(['human-1']);

    const workspaceProposal = defineActionDescriptor({
      useCaseId: 'uc.session.workspace.write',
      inputSchema: { id: 'schema.workspace.write.input', version: 1 },
      outputSchema: { id: 'schema.workspace.write.output', version: 1 },
      commandClass: 'mutation',
      applicableScopes: [{ kind: 'session', presence: 'required', revision: 'required' }],
      versionFence: { kind: 'scope-revision', scope: 'session' },
      agentClass: 'proposal',
      effects: [{ kind: 'workspace.write' }],
      approvalPolicy: 'authenticated-human',
      unattendedEligibility: 'allowed',
      resumability: 'not-resumable',
      requiredCapabilities: [ACTION_CAPABILITIES.workspaceWrite],
      egress: { destinations: [], dataClasses: [] },
    });
    expect(
      boundary.admit({
        actor: agent,
        descriptor: workspaceProposal,
        command: command(
          [{ type: 'session', id: 'session-1', revision: '2' }],
          { kind: 'resource-revision', value: '2' },
          'uc.session.workspace.write',
        ),
      }),
    ).toMatchObject({ kind: 'direct' });
    const projectProposal = defineActionDescriptor({
      ...workspaceProposal,
      useCaseId: 'uc.project.workspace.write',
      applicableScopes: [{ kind: 'project', presence: 'required', revision: 'required' }],
      versionFence: { kind: 'scope-revision', scope: 'project' },
    });
    expect(
      boundary.admit({
        actor: agent,
        descriptor: projectProposal,
        command: command(
          [{ type: 'project', id: 'project-1', revision: '2' }],
          { kind: 'resource-revision', value: '2' },
          'uc.project.workspace.write',
        ),
      }),
    ).toMatchObject({ kind: 'proposal-required' });

    for (const kind of ['agent', 'child-agent', 'workflow', 'automation'] as const) {
      const delegated = delegateActor(human, {
        actorId: `${kind}-actor`,
        kind,
        capabilities: [ACTION_CAPABILITIES.workspaceWrite, ACTION_CAPABILITIES.humanApprove],
      });
      expect(delegated.capabilities).toEqual([ACTION_CAPABILITIES.workspaceWrite]);
    }
  });

  test('secret submission and approvals fail closed outside an authenticated human channel', () => {
    const secretDescriptor = defineActionDescriptor({
      useCaseId: 'uc.provider.secret.submit',
      inputSchema: { id: 'schema.secret.input', version: 1 },
      outputSchema: { id: 'schema.secret.output', version: 1 },
      commandClass: 'mutation',
      applicableScopes: [{ kind: 'server-profile', presence: 'required', revision: 'required' }],
      versionFence: { kind: 'scope-revision', scope: 'server-profile' },
      agentClass: 'human-only',
      effects: [{ kind: 'secret.submit' }],
      approvalPolicy: 'authenticated-human',
      unattendedEligibility: 'denied',
      resumability: 'not-resumable',
      requiredCapabilities: [ACTION_CAPABILITIES.secretSubmit],
      egress: { destinations: [], dataClasses: [] },
    });
    const automation = createActor({
      actorId: 'automation-1',
      kind: 'automation',
      principalId: 'human-1',
      authenticated: true,
      capabilities: [ACTION_CAPABILITIES.secretSubmit],
    });
    const unauthenticatedHuman = createActor({
      actorId: 'human-2',
      kind: 'human',
      principalId: 'human-2',
      authenticated: false,
      capabilities: [ACTION_CAPABILITIES.secretSubmit],
    });
    const request = {
      descriptor: secretDescriptor,
      command: command(
        [{ type: 'server-profile', id: 'profile-1', revision: '2' }],
        { kind: 'resource-revision' as const, value: '2' },
        'uc.provider.secret.submit',
      ),
    };

    expect(boundary.admit({ ...request, actor: automation })).toMatchObject({ kind: 'attention-required' });
    expect(boundary.admit({ ...request, actor: unauthenticatedHuman })).toMatchObject({
      kind: 'denied',
      code: 'authenticated_human_required',
    });
    const authenticatedHuman = createActor({
      actorId: 'human-3',
      kind: 'human',
      principalId: 'human-3',
      authenticated: true,
      capabilities: [ACTION_CAPABILITIES.secretSubmit],
    });
    expect(boundary.admit({ ...request, actor: authenticatedHuman })).toMatchObject({ kind: 'direct' });
  });

  test('external writes reject destination or data-class expansion', () => {
    const actor = createActor({
      actorId: 'agent-1',
      kind: 'agent',
      principalId: 'human-1',
      authenticated: true,
      capabilities: [ACTION_CAPABILITIES.externalWrite],
    });
    const descriptor = defineActionDescriptor({
      useCaseId: 'uc.external.publish',
      inputSchema: { id: 'schema.publish.input', version: 1 },
      outputSchema: { id: 'schema.publish.output', version: 1 },
      commandClass: 'mutation',
      applicableScopes: [{ kind: 'project', presence: 'required', revision: 'required' }],
      versionFence: { kind: 'scope-revision', scope: 'project' },
      agentClass: 'proposal',
      effects: [{ kind: 'external.write' }],
      approvalPolicy: 'authenticated-human',
      unattendedEligibility: 'attention-required',
      resumability: 'operation-managed',
      requiredCapabilities: [ACTION_CAPABILITIES.externalWrite],
      egress: {
        destinations: [{ kind: 'https-origin', value: 'https://api.example.com' }],
        dataClasses: ['artifact.metadata'],
      },
    });
    const base = {
      actor,
      descriptor,
      command: command(
        [{ type: 'project', id: 'project-1', revision: '4' }],
        { kind: 'resource-revision' as const, value: '4' },
        'uc.external.publish',
      ),
    };

    expect(
      boundary.admit({
        ...base,
        requestedEgress: {
          destinations: [{ kind: 'https-origin', value: 'https://evil.example' }],
          dataClasses: ['artifact.metadata'],
        },
      }),
    ).toMatchObject({ kind: 'denied', code: 'egress_expanded' });
    expect(
      boundary.admit({
        ...base,
        requestedEgress: {
          destinations: [{ kind: 'https-origin', value: 'https://api.example.com' }],
          dataClasses: ['artifact.metadata', 'secret'],
        },
      }),
    ).toMatchObject({ kind: 'denied', code: 'egress_expanded' });
  });
});
