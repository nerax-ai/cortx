import { describe, expect, test } from 'bun:test';
import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableCommandEnvelope,
} from '@cortx-ai/sdk';
import {
  ChildAgentDomainError,
  ChildAgentDomainService,
  FileProductDomainRepository,
  MemoryProductDomainRepository,
  ProductDomainService,
  createActor,
  delegateActor,
} from '../src/index.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const human = createActor({
  actorId: 'human-1',
  kind: 'human',
  principalId: 'principal-1',
  authenticated: true,
  capabilities: [
    'workspace.read',
    'workspace.write',
    'network.read',
    'child.delegate',
    'server.admin',
    'human.approve',
  ],
});

describe('U11 child Agent domain', () => {
  test('creates one durable child Session and independent Session for a repeated commandId', async () => {
    const { service, products, sessions } = await fixture();
    const parent = await products.getSession('session-parent', human);
    const command = createChildCommand(parent.revision, {
      title: 'Review auth boundary',
      prompt: 'Review only the authentication package.',
      delegation: {
        capabilities: ['workspace.read', 'server.admin', 'human.approve'],
        models: ['model-small'],
        tools: ['readFile'],
        skills: ['review'],
        egressDestinations: [],
        permissionProfile: 'full-access',
      },
      budget: {
        maxDepth: 2,
        maxChildren: 3,
        maxConcurrentChildren: 2,
        maxTokens: 4_000,
        maxTimeMs: 60_000,
      },
    });

    const first = await service.executeCommand(command, human, 'agent-tool');
    const replay = await service.executeCommand(command, human, 'http');

    expect(replay.productSession.sessionId).toBe(first.productSession.sessionId);
    expect(replay.runtimeSession.id).toBe(first.runtimeSession.id);
    expect(sessions.created).toHaveLength(1);
    expect(first.productSession.lineage).toEqual({ parentSessionId: 'session-parent' });
    expect(first.productSession.sessionId).toBe(first.runtimeSession.id);
    expect(first.productSession.childWork?.delegation.capabilities).toEqual(['workspace.read']);
    expect(first.productSession.childWork?.delegation.permissionProfile).toBe('full-access');
    expect(first.productSession.childWork?.status).toBe('queued');
    expect(first.toolResult).toMatchObject({
      ok: true,
      kind: 'child-session-created',
      refs: { parentSessionId: 'session-parent', childSessionId: first.productSession.sessionId },
    });
  });

  test('projects bounded context without secrets or unrelated Project data', async () => {
    const { service, products } = await fixture();
    const parent = await products.getSession('session-parent', human);
    const created = await service.executeCommand(
      createChildCommand(parent.revision, {
        title: 'Inspect context',
        prompt: 'Inspect the bounded context.',
        delegation: {
          capabilities: ['workspace.read'],
          models: ['model-small'],
          tools: ['readFile'],
          skills: ['review'],
          egressDestinations: [],
          permissionProfile: 'standard',
        },
      }),
      human,
      'web',
    );

    const context = await service.readSessionContext(created.productSession.sessionId, human);

    expect(context).toMatchObject({
      project: { projectId: 'project-1', workspaceRoot: expect.any(String) },
      productSession: { sessionId: created.productSession.sessionId, parentSessionId: 'session-parent' },
      session: { sessionId: created.runtimeSession.id, model: 'model-small' },
      branch: 'refactor/u11',
      goal: { title: 'Ship U11' },
      plan: { title: 'Bounded plan' },
      tools: [{ id: 'readFile', source: 'runtime', trust: 'trusted' }],
      skills: [{ id: 'review', source: 'workspace', trust: 'untrusted' }],
      policy: { approval: 'authenticated-human-only', permissionProfile: 'standard' },
      budget: { maxDepth: 4, maxChildren: 8, maxConcurrentChildren: 4 },
      recovery: { resumable: true },
    });
    expect(JSON.stringify(context)).not.toContain('provider-secret');
    expect(JSON.stringify(context)).not.toContain('project-other');
  });

  test('uses the Server-authorized requested model for an unbounded root Session and defaults root egress to none', async () => {
    const { service, products } = await fixture({
      parentOverrides: { tools: ['readFile'], skills: ['review'] },
    });
    const parent = await products.getSession('session-parent', human);

    const created = await service.executeCommand(
      createChildCommand(parent.revision, {
        title: 'Root delegation',
        prompt: 'Use the selected Server model.',
        delegation: {
          ...minimalDelegation(),
          egressDestinations: ['https://unreviewed.example'],
        },
      }),
      human,
      'web',
    );

    expect(created.runtimeSession.model).toBe('model-small');
    expect(created.productSession.childWork?.delegation.egressDestinations).toEqual([]);
  });

  test('strictly intersects nested model, tool, Skill, capability and egress delegation', async () => {
    const { service, products } = await fixture({
      parentOverrides: {
        allowedModels: ['model-small'],
        tools: ['readFile'],
        skills: ['review'],
        allowedEgressDestinations: ['https://allowed.example'],
      },
    });
    const parent = await products.getSession('session-parent', human);
    const first = await service.executeCommand(
      createChildCommand(parent.revision, {
        title: 'Delegating child',
        prompt: 'Delegate one bounded child.',
        delegation: {
          capabilities: ['workspace.read', 'child.delegate'],
          models: ['model-small'],
          tools: ['readFile'],
          skills: ['review'],
          egressDestinations: ['https://allowed.example', 'https://forbidden-at-root.example'],
          permissionProfile: 'standard',
        },
      }),
      human,
      'agent-tool',
    );
    const childActor = delegateActor(human, {
      actorId: first.productSession.childWork!.actorId,
      kind: 'child-agent',
      capabilities: first.productSession.childWork!.delegation.capabilities,
      executionProfile: first.productSession.childWork!.delegation.permissionProfile,
    });
    expect(first.productSession.childWork?.delegation.egressDestinations).toEqual(['https://allowed.example']);
    const nested = await service.executeCommand(
      createChildCommand(first.productSession.revision, {
        title: 'Nested child',
        prompt: 'Stay within the delegated boundary.',
        delegation: {
          capabilities: ['workspace.read', 'network.read', 'child.delegate'],
          models: ['model-small', 'model-large'],
          tools: ['readFile', 'writeFile'],
          skills: ['review', 'deploy'],
          egressDestinations: ['https://allowed.example', 'https://forbidden.example'],
          permissionProfile: 'full-access',
        },
      }, { commandId: 'nested-child', parentSessionId: first.productSession.sessionId, actor: childActor }),
      childActor,
      'agent-tool',
    );

    expect(nested.productSession.childWork?.delegation).toMatchObject({
      capabilities: ['child.delegate', 'workspace.read'],
      models: ['model-small'],
      tools: ['readFile'],
      skills: ['review'],
      egressDestinations: ['https://allowed.example'],
      permissionProfile: 'standard',
    });
    await expect(service.executeCommand(
      createChildCommand(first.productSession.revision, {
        title: 'Missing model bound',
        prompt: 'A delegated child cannot omit its inherited model selection.',
        delegation: { ...minimalDelegation(), models: [] },
      }, { commandId: 'nested-missing-model', parentSessionId: first.productSession.sessionId, actor: childActor }),
      childActor,
      'agent-tool',
    )).rejects.toMatchObject({ code: 'delegation_denied' });
  });

  test('stops recursion and child-count expansion with a visible typed reason', async () => {
    const { service, products } = await fixture({ limits: { maxDepth: 1, maxChildren: 1, maxConcurrentChildren: 1 } });
    const parent = await products.getSession('session-parent', human);
    await service.executeCommand(
      createChildCommand(parent.revision, { title: 'Only child', prompt: 'One', delegation: minimalDelegation() }),
      human,
      'http',
    );

    await expect(
      service.executeCommand(
        { ...createChildCommand(parent.revision, { title: 'Runaway child', prompt: 'Two', delegation: minimalDelegation() }), commandId: 'child-2' },
        human,
        'automation',
      ),
    ).rejects.toMatchObject<Partial<ChildAgentDomainError>>({
      code: 'child_count_limit',
      details: { parentSessionId: 'session-parent', limit: 1 },
    });
  });

  test('enforces recursion and concurrent-child budgets independently', async () => {
    const recursive = await fixture({ limits: { maxDepth: 1, maxChildren: 4, maxConcurrentChildren: 4 } });
    const recursiveParent = await recursive.products.getSession('session-parent', human);
    const first = await recursive.service.executeCommand(
      createChildCommand(recursiveParent.revision, {
        title: 'Depth one', prompt: 'Do not recurse.',
        delegation: { ...minimalDelegation(), capabilities: ['workspace.read', 'child.delegate'] },
        budget: { maxDepth: 1 },
      }),
      human,
      'http',
    );
    const childActor = delegateActor(human, {
      actorId: first.productSession.childWork!.actorId,
      kind: 'child-agent',
      capabilities: first.productSession.childWork!.delegation.capabilities,
    });
    await expect(recursive.service.executeCommand(
      createChildCommand(first.productSession.revision, {
        title: 'Too deep', prompt: 'Rejected.', delegation: minimalDelegation(),
      }, { commandId: 'too-deep', parentSessionId: first.productSession.sessionId, actor: childActor }),
      childActor,
      'agent-tool',
    )).rejects.toMatchObject({ code: 'recursion_limit' });

    const concurrent = await fixture({ limits: { maxDepth: 4, maxChildren: 4, maxConcurrentChildren: 1 } });
    const concurrentParent = await concurrent.products.getSession('session-parent', human);
    await concurrent.service.executeCommand(
      createChildCommand(concurrentParent.revision, { title: 'Running child', prompt: 'One', delegation: minimalDelegation() }),
      human,
      'http',
    );
    await expect(concurrent.service.executeCommand(
      createChildCommand(concurrentParent.revision, { title: 'Second running child', prompt: 'Two', delegation: minimalDelegation() }, { commandId: 'concurrent-child-2' }),
      human,
      'http',
    )).rejects.toMatchObject({ code: 'concurrency_limit' });
  });

  test('enforces exhausted token and time budgets before nested work is allocated', async () => {
    for (const exhausted of ['tokens', 'time'] as const) {
      const { service, products, sessions } = await fixture();
      const parent = await products.getSession('session-parent', human);
      const first = await service.executeCommand(
        createChildCommand(parent.revision, {
          title: `Budget ${exhausted}`,
          prompt: 'Delegate after budget accounting.',
          delegation: { ...minimalDelegation(), capabilities: ['workspace.read', 'child.delegate'] },
          budget: { maxTokens: 10, maxTimeMs: 10 },
        }, { commandId: `budget-${exhausted}` }),
        human,
        'http',
      );
      const budget = structuredClone(first.productSession.childWork!.budget);
      if (exhausted === 'tokens') budget.consumedTokens = budget.maxTokens;
      else budget.elapsedMs = budget.maxTimeMs;
      const updated = await products.updateChildSessionWork({
        actor: human,
        commandId: `exhaust-${exhausted}`,
        sessionId: first.productSession.sessionId,
        parentSessionId: parent.sessionId,
        expectedRevision: first.productSession.revision,
        budget,
      });
      const childActor = delegateActor(human, {
        actorId: updated.childWork!.actorId,
        kind: 'child-agent',
        capabilities: updated.childWork!.delegation.capabilities,
      });
      await expect(service.executeCommand(
        createChildCommand(updated.revision, {
          title: 'Over budget', prompt: 'Rejected.', delegation: minimalDelegation(),
        }, { commandId: `over-${exhausted}`, parentSessionId: updated.sessionId, actor: childActor }),
        childActor,
        'agent-tool',
      )).rejects.toMatchObject({ code: exhausted === 'tokens' ? 'token_budget' : 'time_budget' });
      expect(sessions.created).toHaveLength(1);
    }
  });

  test('rejects stale parent revisions and recovers idempotently after a file-backed restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cortx-u11-restart-'));
    try {
      const workspace = join(root, 'workspace');
      await mkdir(workspace);
      const firstProducts = new ProductDomainService(new FileProductDomainRepository(root), {
        allowedWorkspaceRoots: [root],
        createId: sequenceProductIds(),
      });
      const project = await firstProducts.createProject({
        actor: human, commandId: 'restart-project', profileId: 'profile-1', runtimeDomainId: 'runtime-1',
        workspacePath: workspace, title: 'Restart',
      });
      const parent = await firstProducts.registerSession({
        actor: human, commandId: 'restart-parent', projectId: project.projectId,
        expectedProjectRevision: project.revision,
        session: { sessionId: 'session-parent', ownerPrincipalId: human.principalId, profileId: project.profileId, workingDirectory: workspace },
        title: 'Parent',
      });
      const command = createChildCommand(parent.revision, {
        title: 'Durable child', prompt: 'Survive restart.', delegation: minimalDelegation(),
      }, { commandId: 'restart-child', parentSessionId: parent.sessionId });
      const firstSessions = new FakeChildSessions();
      const firstService = new ChildAgentDomainService({ products: firstProducts, sessions: firstSessions, profileId: 'profile-1' });
      const created = await firstService.executeCommand(command, human, 'http');

      await expect(firstService.executeCommand(
        createChildCommand(parent.revision + 1, {
          title: 'Stale child', prompt: 'Rejected.', delegation: minimalDelegation(),
        }, { commandId: 'stale-child', parentSessionId: parent.sessionId }),
        human,
        'http',
      )).rejects.toMatchObject({ code: 'revision_conflict' });

      const reopenedProducts = new ProductDomainService(new FileProductDomainRepository(root), {
        allowedWorkspaceRoots: [root],
        createId: sequenceProductIds(100),
      });
      const reopenedSessions = new FakeChildSessions();
      const reopenedService = new ChildAgentDomainService({ products: reopenedProducts, sessions: reopenedSessions, profileId: 'profile-1' });
      const replay = await reopenedService.executeCommand(command, human, 'agent-tool');

      expect(replay.productSession.sessionId).toBe(created.productSession.sessionId);
      expect(replay.runtimeSession.id).toBe(created.runtimeSession.id);
      expect(await reopenedService.listChildren(parent.sessionId, human)).toHaveLength(1);
      expect(reopenedSessions.created).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('parent messages and interrupts the independent child without timeline mixing', async () => {
    const { service, products, sessions } = await fixture();
    const parent = await products.getSession('session-parent', human);
    const created = await service.executeCommand(
      createChildCommand(parent.revision, { title: 'Child', prompt: 'Work', delegation: minimalDelegation() }),
      human,
      'http',
    );

    const messaged = await service.messageChild({
      actor: human,
      commandId: 'message-1',
      parentSessionId: parent.sessionId,
      childSessionId: created.productSession.sessionId,
      expectedRevision: created.productSession.revision,
      message: 'Please include regression tests.',
    });
    const interrupted = await service.interruptChild({
      actor: human,
      commandId: 'interrupt-1',
      parentSessionId: parent.sessionId,
      childSessionId: created.productSession.sessionId,
      expectedRevision: messaged.revision,
      reason: 'Parent changed direction',
    });

    expect(sessions.messages).toEqual([{ sessionId: created.runtimeSession.id, message: 'Please include regression tests.' }]);
    expect(sessions.interrupts).toEqual([{ sessionId: created.runtimeSession.id, reason: 'Parent changed direction' }]);
    expect(interrupted.childWork).toMatchObject({
      status: 'interrupted',
      attention: true,
      stopReason: { code: 'parent_interrupted', message: 'Parent changed direction' },
    });
    expect(parent.sessionId).toBe('session-parent');
    expect(interrupted.sessionId).toBe(created.runtimeSession.id);
  });
});

async function fixture(options: {
  limits?: { maxDepth: number; maxChildren: number; maxConcurrentChildren: number };
  parentOverrides?: Record<string, unknown>;
} = {}) {
  const products = new ProductDomainService(new MemoryProductDomainRepository(), {
    allowedWorkspaceRoots: [process.cwd()],
    createId: () => 'project-1',
  });
  const project = await products.createProject({
    actor: human,
    commandId: 'seed-project',
    profileId: 'profile-1',
    runtimeDomainId: 'runtime-1',
    workspacePath: process.cwd(),
    title: 'Cortx',
    defaults: { branch: 'refactor/u11', providerApiKey: 'provider-secret' },
  });
  await products.registerSession({
    actor: human,
    commandId: 'seed-parent',
    projectId: project.projectId,
    expectedProjectRevision: project.revision,
    session: { sessionId: 'session-parent', ownerPrincipalId: human.principalId, profileId: project.profileId, workingDirectory: process.cwd() },
    title: 'Parent',
    overrides: options.parentOverrides ?? { allowedModels: ['model-small'], tools: ['readFile'], skills: ['review'] },
  });
  const sessions = new FakeChildSessions();
  const service = new ChildAgentDomainService({
    products,
    sessions,
    profileId: 'profile-1',
    limits: options.limits,
    loadContext: async () => ({
      branch: 'refactor/u11',
      goal: { title: 'Ship U11' },
      plan: { title: 'Bounded plan' },
      tools: [{ id: 'readFile', source: 'runtime' as const, trust: 'trusted' as const }],
      skills: [{ id: 'review', source: 'workspace' as const, trust: 'untrusted' as const }],
      policy: { approval: 'authenticated-human-only' as const },
      recovery: { resumable: true },
      secret: 'provider-secret',
      unrelated: { projectId: 'project-other' },
    }),
  });
  return { service, products, sessions };
}

class FakeChildSessions {
  created: Array<{ id: string; model: string; workingDirectory: string }> = [];
  messages: Array<{ sessionId: string; message: string }> = [];
  interrupts: Array<{ sessionId: string; reason: string }> = [];

  async ensureSession(input: { id: string; model: string; workingDirectory: string }) {
    const existing = this.created.find((session) => session.id === input.id);
    if (!existing) this.created.push(input);
    return { id: input.id, model: input.model, workingDirectory: input.workingDirectory, runPhase: 'idle' as const, resumable: true };
  }

  async message(sessionId: string, message: string) {
    this.messages.push({ sessionId, message });
  }

  async interrupt(sessionId: string, reason: string) {
    this.interrupts.push({ sessionId, reason });
  }
}

function createChildCommand(
  expectedRevision: number,
  input: Record<string, unknown>,
  options: { commandId?: string; parentSessionId?: string; actor?: typeof human } = {},
): PortableCommandEnvelope {
  const actor = options.actor ?? human;
  return {
    kind: 'command',
    protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
    commandId: options.commandId ?? 'child-1',
    useCaseId: 'uc.child-session.create',
    actor: { principalId: actor.principalId, delegationChain: actor.delegationChain.map((hop) => hop.actorId) },
    scopes: [
      { type: 'project', id: 'project-1' },
      { type: 'session', id: options.parentSessionId ?? 'session-parent', revision: String(expectedRevision) },
    ],
    expected: { kind: 'resource-revision', value: String(expectedRevision) },
    input: input as never,
  };
}

function sequenceProductIds(start = 0) {
  let project = start;
  return (_kind: 'project') => `project-${++project}`;
}

function minimalDelegation() {
  return {
    capabilities: ['workspace.read'],
    models: ['model-small'],
    tools: ['readFile'],
    skills: ['review'],
    egressDestinations: [],
    permissionProfile: 'standard',
  };
}
