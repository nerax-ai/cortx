import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PortableActorEnvelope, PortableCommandEnvelope, PortableQueryEnvelope, RuntimeAgentEventEnvelope } from '@cortx-ai/sdk';
import {
  ACTION_CAPABILITIES,
  ArtifactService,
  ChangesAgentAdapter,
  ChangesDomainService,
  MemoryActionProposalRepository,
  MemoryArtifactRepository,
  MemoryProductDomainRepository,
  ProductDomainService,
  createActor,
  createWorkspaceBoundary,
} from '../src/index';

const owner = createActor({
  actorId: 'human-owner', kind: 'human', principalId: 'principal-owner', authenticated: true,
  capabilities: [ACTION_CAPABILITIES.workspaceRead, ACTION_CAPABILITIES.workspaceWrite],
});
const agent = createActor({
  actorId: 'agent-u8', kind: 'agent', principalId: 'principal-owner', authenticated: true,
  capabilities: [ACTION_CAPABILITIES.workspaceRead, ACTION_CAPABILITIES.workspaceWrite],
});
const unrelatedHuman = createActor({
  actorId: 'human-unrelated', kind: 'human', principalId: 'principal-unrelated', authenticated: true,
  capabilities: [ACTION_CAPABILITIES.workspaceRead, ACTION_CAPABILITIES.workspaceWrite],
});

describe('U8 canonical Changes and Review use cases', () => {
  let root: string;
  let workspace: string;
  let projectId: string;
  let sessionId: string;
  let products: ProductDomainService;
  let capabilities: FakeGitCapabilities;
  let service: ChangesDomainService;
  let proposals: MemoryActionProposalRepository;
  let artifacts: MemoryArtifactRepository;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cortx-changes-domain-'));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    products = new ProductDomainService(new MemoryProductDomainRepository(), {
      allowedWorkspaceRoots: [root], createId: sequenceIds(), now: sequenceClock(),
    });
    const project = await products.createProject({
      actor: owner, commandId: 'project', profileId: 'profile-1', runtimeDomainId: 'runtime-1',
      workspacePath: workspace, title: 'Cortx',
    });
    const session = await products.registerSession({
      actor: owner, commandId: 'session', projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: {
        sessionId: 'session-1',
        ownerPrincipalId: owner.principalId,
        profileId: project.profileId,
        workingDirectory: workspace,
      },
      title: 'Implement U8',
    });
    projectId = project.projectId;
    sessionId = session.sessionId;
    capabilities = new FakeGitCapabilities();
    artifacts = new MemoryArtifactRepository();
    await new ArtifactService(artifacts).create({
      actor: owner, artifactId: 'artifact-1', projectId, sessionId, profileId: 'profile-1',
      name: 'verification.txt', mediaType: 'text/plain', contentBase64: Buffer.from('focused tests passed').toString('base64'),
      source: { projectId, sessionId, turnId: '1', producingActionId: 'tool-test' }, now: 200,
    });
    const boundary = await createWorkspaceBoundary({ root: workspace });
    proposals = new MemoryActionProposalRepository();
    service = new ChangesDomainService({
      products,
      artifacts,
      proposals,
      profileId: 'profile-1',
      now: sequenceClock(),
      resolveWorkspace: async ({ actor, commandId, source }) => ({
        capabilities: capabilities as never,
        context: { commandId, actor, boundary, provenance: { source, trust: 'untrusted' } },
      }),
      readSessionEvents: async () => events(),
    });
  });

  afterEach(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });

  test('projects one diff consistently across workspace, Session and Turn scopes with producing source links', async () => {
    const workspaceDiff = await service.executeQuery(query('uc.changes.diff', owner, { scope: { kind: 'workspace' } }), owner);
    const sessionDiff = await service.executeQuery(query('uc.changes.diff', owner, { scope: { kind: 'session' } }), owner);
    const turnDiff = await service.executeQuery(query('uc.changes.diff', owner, { scope: { kind: 'turn', turnId: '1', sessionId: 'session-1' } }), owner);

    expect(workspaceDiff.stats).toEqual({ files: 2, additions: 2, deletions: 1, staged: 1, unstaged: 1 });
    expect(sessionDiff.files.map((file: any) => file.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(turnDiff.files.map((file: any) => file.path)).toEqual(['src/a.ts']);
    expect(turnDiff.files[0]).toMatchObject({
      sources: [{ projectId, sessionId, turnId: '1', producingActionId: 'tool-edit-a' }],
      resource: { type: 'workspace-diff', revision: capabilities.revision },
    });
    expect(workspaceDiff.files[0].sources).toHaveLength(1);
    expect(turnDiff.files[0].hunks[0].source).toMatchObject({ turnId: '1', producingActionId: 'tool-edit-a' });
  });

  test('invalidates a stale mutation and classifies direct, proposal and human-only Agent actions canonically', async () => {
    const adapter = new ChangesAgentAdapter(service, agent);
    const status = await adapter.executeQuery(query('uc.git.status', agent, {}));
    capabilities.revision = 'revision-concurrent';
    await expect(adapter.executeCommand(command('uc.git.stage', agent, {
      expectedRevision: status.revision, paths: ['src/a.ts'],
    }, 'stage-stale'))).rejects.toMatchObject({ code: 'revision_conflict', retryable: true });
    expect(capabilities.mutations).toHaveLength(0);

    capabilities.revision = 'revision-1';
    let proposalError: any;
    try {
      await adapter.executeCommand(command('uc.git.commit', agent, {
        expectedRevision: 'revision-1', message: 'feat: U8',
      }, 'commit-proposal'));
    } catch (error) {
      proposalError = error;
    }
    const proposal = proposalError.details.proposal;
    expect(typeof proposal.actionHash).toBe('string');
    expect(proposalError).toMatchObject({
      code: 'action_proposal_required',
      details: { proposal: { useCaseId: 'uc.git.commit', state: 'proposed' } },
    });
    await expect(adapter.executeCommand(command('uc.git.reset', agent, {
      expectedRevision: 'revision-1', target: 'HEAD~1',
    }, 'reset-denied'))).rejects.toMatchObject({ code: 'action_admission_denied' });

    const receipt = await service.approveProposal(proposal.proposalId, proposal.actionHash, owner, 'http');
    const replay = await service.approveProposal(proposal.proposalId, proposal.actionHash, owner, 'http');
    expect(replay.receiptId).toBe(receipt.receiptId);
    expect(capabilities.mutations).toEqual([expect.objectContaining({ action: 'commit', message: 'feat: U8' })]);
  });

  test('denies publish before proposal creation when the workspace has no destination-bound Git egress', async () => {
    await expect(service.executeCommand(command('uc.git.publish', agent, {
      expectedRevision: capabilities.revision,
      remote: 'origin',
    }, 'publish-without-egress'), agent, 'agent-tool')).rejects.toMatchObject({
      code: 'action_admission_denied',
      details: {
        recovery: { action: 'configure-destination-bound-git-egress' },
      },
    });
    expect(await proposals.list()).toEqual([]);
    expect(capabilities.mutations).toEqual([]);
  });

  test('builds an evidence-linked review summary for files, tests, warnings, approvals, Artifacts and completion', async () => {
    const review = await service.executeQuery(query('uc.review.summary', owner, { scope: { kind: 'session' } }), owner);

    expect(review.files).toHaveLength(2);
    expect(review.tests).toEqual([expect.objectContaining({ name: 'bun test focused', state: 'passed', source: expect.objectContaining({ producingActionId: 'tool-test' }) })]);
    expect(review.warnings).toEqual([expect.objectContaining({ message: 'lint warning', source: expect.objectContaining({ producingActionId: 'tool-warning' }) }),
      expect.objectContaining({ message: 'failed', source: expect.objectContaining({ producingActionId: 'failed' }) })]);
    expect(review.artifacts).toEqual([expect.objectContaining({ type: 'artifact', id: 'artifact-1' })]);
    expect(review.completion).toMatchObject({ state: 'complete', summary: 'U8 complete', source: expect.objectContaining({ turnId: '2' }) });
    expect(review.evidence.some((item: any) => item.type === 'workspace-diff')).toBe(true);
  });

  test('restores durable unresolved proposals in Review after the Changes service restarts', async () => {
    let proposalError: any;
    try {
      await service.executeCommand(command('uc.git.commit', agent, {
        expectedRevision: capabilities.revision, message: 'feat: durable review',
      }, 'durable-proposal'), agent, 'agent-tool');
    } catch (error) {
      proposalError = error;
    }
    expect(proposalError).toMatchObject({ code: 'action_proposal_required' });

    await service.close();
    const boundary = await createWorkspaceBoundary({ root: workspace });
    service = new ChangesDomainService({
      products,
      artifacts,
      proposals,
      profileId: 'profile-1',
      now: sequenceClock(),
      resolveWorkspace: async ({ actor, commandId, source }) => ({
        capabilities: capabilities as never,
        context: { commandId, actor, boundary, provenance: { source, trust: 'untrusted' } },
      }),
      readSessionEvents: async () => events(),
    });

    const review = await service.executeQuery(query('uc.review.summary', owner, { scope: { kind: 'session' } }), owner);
    expect(review.approvals).toEqual([
      expect.objectContaining({ proposalId: 'git:durable-proposal', state: 'proposed' }),
    ]);
    expect(review.approvals[0]).toMatchObject({
      parameters: proposalError.details.proposal.parameters,
      effects: proposalError.details.proposal.effects,
      revisions: proposalError.details.proposal.revisions,
      destinations: proposalError.details.proposal.destinations,
      egress: proposalError.details.proposal.egress,
      proposedBy: proposalError.details.proposal.proposedBy,
      createdAt: proposalError.details.proposal.createdAt,
      expiresAt: proposalError.details.proposal.expiresAt,
    });
  });

  test('does not leak an executed proposal receipt to an unrelated authenticated human', async () => {
    let proposalError: any;
    try {
      await service.executeCommand(command('uc.git.commit', agent, {
        expectedRevision: capabilities.revision, message: 'feat: scoped receipt',
      }, 'scoped-proposal'), agent, 'agent-tool');
    } catch (error) {
      proposalError = error;
    }
    const proposal = proposalError.details.proposal;
    await service.approveProposal(proposal.proposalId, proposal.actionHash, owner, 'http');

    await expect(service.approveProposal(proposal.proposalId, proposal.actionHash, unrelatedHuman, 'http'))
      .rejects.toMatchObject({ code: 'forbidden' });
    const review = await service.executeQuery(query('uc.review.summary', owner, { scope: { kind: 'session' } }), owner);
    expect(review.approvals).toEqual([]);
  });

  test('preserves actionable Git recovery details instead of surfacing an internal error', async () => {
    capabilities.failure = Object.assign(new Error('The effective workspace is not a Git repository'), {
      code: 'not_git_repository',
      details: { recovery: { action: 'initialize-or-select-repository', message: 'Initialize Git or select a repository workspace.' } },
    });

    await expect(service.executeQuery(query('uc.git.status', owner, {}), owner)).rejects.toMatchObject({
      code: 'invalid_request',
      details: { recovery: { action: 'initialize-or-select-repository' } },
    });
  });

  function query(useCaseId: string, actor: PortableActorEnvelope, input: Record<string, unknown>): PortableQueryEnvelope {
    return {
      kind: 'query', protocolVersion: 1, queryId: crypto.randomUUID(), useCaseId,
      actor: actorRef(actor), scopes: scopes(), input: input as never,
    };
  }

  function command(useCaseId: string, actor: PortableActorEnvelope, input: Record<string, unknown>, commandId: string): PortableCommandEnvelope {
    return {
      kind: 'command', protocolVersion: 1, commandId, useCaseId,
      actor: actorRef(actor), scopes: scopes(), expected: { kind: 'runtime-incarnation', value: 'changes-1' }, input: input as never,
    };
  }

  function scopes() {
    return [{ type: 'project', id: projectId }, { type: 'session', id: sessionId }];
  }
});

class FakeGitCapabilities {
  revision = 'revision-1';
  readonly mutations: any[] = [];
  failure?: Error;

  async gitStatus() {
    if (this.failure) throw this.failure;
    return {
      revision: this.revision,
      branch: { head: 'feature/u8', oid: 'abc123', upstream: 'origin/feature/u8', ahead: 1, behind: 0, detached: false },
      entries: [
        { path: 'src/a.ts', index: '.', workingTree: 'M' },
        { path: 'src/b.ts', index: 'M', workingTree: '.' },
      ],
      provenance: gitProvenance(),
    };
  }

  async gitBranches() {
    return { branches: [{ name: 'feature/u8', current: true, upstream: 'origin/feature/u8' }], provenance: gitProvenance() };
  }

  async gitLog() {
    return { commits: [{ oid: 'abc123', shortOid: 'abc123', author: 'Cortx', authoredAt: '2026-08-22T00:00:00Z', subject: 'U7' }], provenance: gitProvenance() };
  }

  async gitDiff() {
    return {
      files: [
        { path: 'src/a.ts', additions: 1, deletions: 1, binary: false, hunks: [{ header: '@@ -1 +1 @@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: 'remove', oldLine: 1, text: 'a' }, { kind: 'add', newLine: 1, text: 'b' }] }] },
        { path: 'src/b.ts', additions: 1, deletions: 0, binary: false, hunks: [{ header: '@@ -1,0 +1 @@', oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', newLine: 1, text: 'b' }] }] },
      ],
      provenance: gitProvenance(),
    };
  }

  async gitMutate(input: any) {
    if (input.expectedRevision !== this.revision) {
      throw Object.assign(new Error('Workspace Git state changed; refresh Changes and reauthorize the action'), {
        code: 'revision_conflict', retryable: true,
      });
    }
    this.mutations.push(structuredClone(input));
    this.revision = `revision-${this.mutations.length + 1}`;
    return { action: input.action, revision: this.revision, head: 'def456', provenance: gitProvenance() };
  }
}

function events(): RuntimeAgentEventEnvelope[] {
  return [
    envelope(1, 1, { type: 'tool_result', toolCallId: 'tool-edit-a', result: 'edited a', details: { kind: 'file_edit', path: 'src/a.ts' } }),
    envelope(2, 1, { type: 'tool_result', toolCallId: 'tool-test', result: 'bun test focused: passed', details: { kind: 'test', name: 'bun test focused', state: 'passed' } }),
    envelope(3, 2, { type: 'tool_result', toolCallId: 'tool-edit-b', result: 'edited b', details: { kind: 'file_edit', path: 'src/b.ts' } }),
    envelope(4, 2, { type: 'tool_result', toolCallId: 'tool-warning', result: 'lint warning', isError: true }),
    envelope(5, 2, { type: 'text', content: 'U8 complete' }),
    envelope(6, 2, { type: 'tool_result', toolCallId: 'failed', isError: true, result: 'failed', details: { kind: 'file_edit', path: 'src/a.ts' } }),
    { ...envelope(7, 1, { type: 'tool_result', toolCallId: 'foreign', result: 'ok', details: { kind: 'file_edit', path: 'src/b.ts' } }), sessionId: 'other' },
    envelope(8, 2, { type: 'done' }),
  ];
}

function envelope(sequence: number, runId: number, event: RuntimeAgentEventEnvelope['event']): RuntimeAgentEventEnvelope {
  return { sequence, timestamp: sequence, sessionId: 'session-1', runId, event };
}

function actorRef(actor: PortableActorEnvelope) {
  return { principalId: actor.principalId, delegationChain: actor.delegationChain.map((hop) => hop.actorId) };
}

function gitProvenance() {
  return { source: 'git' as const, trust: 'untrusted' as const };
}

function sequenceIds() {
  let project = 0;
  return (_kind: 'project') => `project-${++project}`;
}

function sequenceClock() {
  let now = 100;
  return () => ++now;
}
