import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ActionProposalError,
  ActionProposalService,
  FileActionProposalRepository,
  MemoryActionProposalRepository,
  createActor,
} from '../src/index';

const human = createActor({
  actorId: 'human-1',
  kind: 'human',
  principalId: 'human-1',
  authenticated: true,
  capabilities: ['human.approve'],
});
const agent = createActor({
  actorId: 'agent-1',
  kind: 'agent',
  principalId: 'human-1',
  authenticated: true,
  capabilities: ['human.approve'],
});

function binding() {
  return {
    parameters: { package: 'fixture-plugin', enabled: true },
    effects: [{ kind: 'plugin.manage' as const }, { kind: 'external.write' as const }],
    revisions: [{ type: 'server-profile', id: 'profile-1', revision: '3' }],
    destinations: [{ kind: 'plugin-source' as const, value: 'https://plugins.example.test' }],
    egress: {
      destinations: [{ kind: 'plugin-source' as const, value: 'https://plugins.example.test' }],
      dataClasses: ['plugin.package'],
    },
  };
}

describe('durable action proposal replay', () => {
  test('approval cannot be laundered through a normal question answer or a non-human actor', async () => {
    const service = new ActionProposalService(new MemoryActionProposalRepository(), { now: () => 100 });
    const proposal = await service.propose({
      useCaseId: 'uc.plugin.install',
      actor: agent,
      binding: binding(),
      expiresAt: 200,
    });

    await expect(
      service.approve(proposal.proposalId, {
        actor: human,
        interaction: { kind: 'question-answer', requestId: proposal.proposalId, answer: 'yes' },
        expectedActionHash: proposal.actionHash,
      }),
    ).rejects.toMatchObject({ code: 'invalid_approval_channel' });
    for (const kind of ['agent', 'child-agent', 'workflow', 'automation', 'server'] as const) {
      await expect(
        service.approve(proposal.proposalId, {
          actor: createActor({
            actorId: kind,
            kind,
            principalId: 'human-1',
            authenticated: true,
            capabilities: ['human.approve'],
          }),
          interaction: { kind: 'action-proposal-approval', proposalId: proposal.proposalId },
          expectedActionHash: proposal.actionHash,
        }),
      ).rejects.toMatchObject({ code: 'authenticated_human_required' });
    }
  });

  test('concurrent duplicate execution produces one effect and replays one durable receipt', async () => {
    const repository = new MemoryActionProposalRepository();
    const service = new ActionProposalService(repository, { now: () => 100 });
    const proposal = await service.propose({
      useCaseId: 'uc.plugin.install',
      actor: agent,
      binding: binding(),
      expiresAt: 200,
    });
    await service.approve(proposal.proposalId, {
      actor: human,
      interaction: { kind: 'action-proposal-approval', proposalId: proposal.proposalId },
      expectedActionHash: proposal.actionHash,
    });
    let effects = 0;
    const execute = () =>
      service.execute(proposal.proposalId, binding(), async () => {
        effects += 1;
        await Promise.resolve();
        return { data: { installed: true }, resources: [{ type: 'plugin', id: 'fixture-plugin', revision: '1' }] };
      });

    const [first, duplicate] = await Promise.all([execute(), execute()]);
    expect(effects).toBe(1);
    expect(duplicate).toEqual(first);
    expect(
      await service.execute(proposal.proposalId, binding(), async () => {
        effects += 1;
        return { data: { installed: false }, resources: [] };
      }),
    ).toEqual(first);
    expect(effects).toBe(1);
  });

  test('parameter, revision, destination, egress and expiry changes invalidate approval', async () => {
    const now = { value: 100 };
    const service = new ActionProposalService(new MemoryActionProposalRepository(), { now: () => now.value });
    const proposal = await service.propose({
      useCaseId: 'uc.plugin.install',
      actor: agent,
      binding: binding(),
      expiresAt: 150,
    });
    await service.approve(proposal.proposalId, {
      actor: human,
      interaction: { kind: 'action-proposal-approval', proposalId: proposal.proposalId },
      expectedActionHash: proposal.actionHash,
    });
    const changedParameters = binding();
    changedParameters.parameters = { package: 'different-plugin', enabled: true };
    const changedEffects = binding();
    changedEffects.effects = [{ kind: 'plugin.manage' }];
    const changedRevision = binding();
    changedRevision.revisions[0]!.revision = '4';
    const changedDestination = binding();
    changedDestination.destinations[0]!.value = 'https://other.example.test';
    const changedEgress = binding();
    changedEgress.egress.dataClasses = ['plugin.package', 'secret'];
    for (const changed of [changedParameters, changedEffects, changedRevision, changedDestination, changedEgress]) {
      await expect(
        service.execute(proposal.proposalId, changed, async () => ({ data: {}, resources: [] })),
      ).rejects.toBeInstanceOf(ActionProposalError);
    }

    now.value = 151;
    await expect(
      service.execute(proposal.proposalId, binding(), async () => ({ data: {}, resources: [] })),
    ).rejects.toMatchObject({
      code: 'proposal_expired',
    });
  });
});

describe('file-backed action proposal repository', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cortx-proposals-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test('lost response retry after reopening returns the original receipt', async () => {
    const first = new ActionProposalService(new FileActionProposalRepository(root), { now: () => 100 });
    const proposal = await first.propose({
      useCaseId: 'uc.export.create',
      actor: agent,
      binding: binding(),
      expiresAt: 200,
    });
    await first.approve(proposal.proposalId, {
      actor: human,
      interaction: { kind: 'action-proposal-approval', proposalId: proposal.proposalId },
      expectedActionHash: proposal.actionHash,
    });
    let effects = 0;
    const receipt = await first.execute(proposal.proposalId, binding(), async () => {
      effects += 1;
      return { data: { artifactId: 'artifact-1' }, resources: [{ type: 'artifact', id: 'artifact-1' }] };
    });

    const reopened = new ActionProposalService(new FileActionProposalRepository(root), { now: () => 101 });
    const replay = await reopened.execute(proposal.proposalId, binding(), async () => {
      effects += 1;
      return { data: {}, resources: [] };
    });

    expect(replay).toEqual(receipt);
    expect(effects).toBe(1);
  });

  test('file CAS coordinates concurrent duplicate execution across repository instances', async () => {
    const first = new ActionProposalService(new FileActionProposalRepository(root), { now: () => 100 });
    const second = new ActionProposalService(new FileActionProposalRepository(root), { now: () => 100 });
    const proposal = await first.propose({
      useCaseId: 'uc.plugin.install',
      actor: agent,
      binding: binding(),
      expiresAt: 200,
    });
    await first.approve(proposal.proposalId, {
      actor: human,
      interaction: { kind: 'action-proposal-approval', proposalId: proposal.proposalId },
      expectedActionHash: proposal.actionHash,
    });
    let effects = 0;
    const executor = async () => {
      effects += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { data: { installed: true }, resources: [{ type: 'plugin', id: 'fixture-plugin', revision: '1' }] };
    };

    const [left, right] = await Promise.all([
      first.execute(proposal.proposalId, binding(), executor),
      second.execute(proposal.proposalId, binding(), executor),
    ]);

    expect(left).toEqual(right);
    expect(effects).toBe(1);
  });

  test('an executing proposal survives expiry and duplicate approval recovers its durable receipt', async () => {
    let now = 100;
    const repository = new FileActionProposalRepository(root);
    const first = new ActionProposalService(repository, { now: () => now });
    const second = new ActionProposalService(new FileActionProposalRepository(root), { now: () => now });
    const proposal = await first.propose({ useCaseId: 'uc.git.commit', actor: agent, binding: binding(), expiresAt: 200 });
    const approval = { actor: human, interaction: { kind: 'action-proposal-approval' as const, proposalId: proposal.proposalId }, expectedActionHash: proposal.actionHash };
    await first.approve(proposal.proposalId, approval);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let effects = 0;
    const executor = async () => { effects++; entered.resolve(); await gate.promise; return { data: { committed: true }, resources: [] }; };
    const execution = first.execute(proposal.proposalId, binding(), executor);
    // Observe rejection immediately even when a regression corrupts the receipt CAS.
    const outcome = execution.then(value => ({ value }), error => ({ error }));
    try {
      await entered.promise;
      const changed = binding();
      changed.parameters.package = 'not-approved';
      // Settle after releasing the effect so a broken in-flight fast path fails
      // an assertion instead of hanging the test's cleanup on its own gate.
      const invalid = first.execute(proposal.proposalId, changed, executor).then(() => null, error => error);
      now = 201;
      expect((await second.approve(proposal.proposalId, approval)).state).toBe('executing');
      expect((await repository.get(proposal.proposalId))!.state).toBe('executing');
      const replay = second.execute(proposal.proposalId, binding(), executor);
      gate.resolve();
      const receipt = await execution;
      expect(await invalid).toMatchObject({ code: 'proposal_invalidated' });
      expect(await replay).toEqual(receipt);
      expect((await repository.get(proposal.proposalId))!.executionReceipt).toEqual(receipt);
      expect((await second.approve(proposal.proposalId, approval)).state).toBe('executed');
      expect(effects).toBe(1);
    } finally { gate.resolve(); await outcome; }
  });

  test('lists durable proposals after reopening for review projections', async () => {
    const service = new ActionProposalService(new FileActionProposalRepository(root), { now: () => 100 });
    const proposal = await service.propose({
      proposalId: 'git:review-proposal',
      useCaseId: 'uc.git.commit',
      actor: agent,
      binding: binding(),
      expiresAt: 200,
    });

    const reopened = new FileActionProposalRepository(root);
    expect(await reopened.list()).toEqual([proposal]);
  });
});
