import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ACTION_CAPABILITIES, ActionProposalService, ChangesDomainService, MemoryActionProposalRepository, MemoryArtifactRepository, MemoryProductDomainRepository, ProductDomainService, createActor, createWorkspaceBoundary } from '@cortx-ai/runtime';
import type { PortableActionProposal, PortableCommandEnvelope } from '@cortx-ai/sdk';
import type { WorkspaceCapabilityRuntime } from '@cortx-ai/runtime';

/** Only the physical workspace effect and clock are controlled. All authorization,
 * hash/CAS, identity checks and receipts run through the real domain and HTTP route. */
export async function createReviewBrowserFixture(workspace: string, profileId: string) {
  const products = new ProductDomainService(new MemoryProductDomainRepository(), { allowedWorkspaceRoots: [workspace] });
  const proposals = new MemoryActionProposalRepository();
  const boundary = await createWorkspaceBoundary({ root: workspace });
  const control = { now: Date.now(), revision: 'review-1', effects: 0, holdEffect: undefined as (() => Promise<void>) | undefined };
  const capabilities = {
    async gitStatus() { return { revision: control.revision, branch: { head: 'fixture', detached: false, ahead: 0, behind: 0 }, entries: [], provenance: { source: 'git', trust: 'untrusted' } }; },
    async gitBranches() { return { branches: [] }; },
    async gitLog() { return { commits: [] }; },
    async gitDiff() { return { revision: control.revision, files: [], patch: '', provenance: { source: 'git', trust: 'untrusted' } }; },
    async gitMutate(input: { expectedRevision: string; action: string; message?: string }) {
      if (input.expectedRevision !== control.revision) throw Object.assign(new Error('Workspace revision changed'), { code: 'revision_conflict' });
      control.effects++;
      await control.holdEffect?.();
      await writeFile(join(workspace, 'proposal-effect.json'), JSON.stringify(input));
      control.revision = `review-${control.effects + 1}`;
      return { action: input.action, revision: control.revision, provenance: { source: 'git', trust: 'untrusted' } };
    },
  };
  const service = new ChangesDomainService({ products, proposals, artifacts: new MemoryArtifactRepository(), profileId, now: () => control.now,
    resolveWorkspace: async ({ actor, commandId, source }) => ({ capabilities: capabilities as unknown as WorkspaceCapabilityRuntime,
      context: { actor, commandId, boundary, provenance: { source, trust: 'untrusted' } } }),
  });
  const actionCapabilities = [ACTION_CAPABILITIES.workspaceRead, ACTION_CAPABILITIES.workspaceWrite];
  const actor = createActor({ actorId: 'fixture-agent', kind: 'agent', principalId: 'web-fixture', authenticated: true, capabilities: actionCapabilities });
  async function propose(projectId: string, sessionId: string, message: string): Promise<PortableActionProposal> {
    const command: PortableCommandEnvelope = { kind: 'command', protocolVersion: 1, commandId: crypto.randomUUID(), useCaseId: 'uc.git.commit',
      actor: { principalId: actor.principalId, delegationChain: [] }, scopes: [{ type: 'project', id: projectId }, { type: 'session', id: sessionId }],
      expected: { kind: 'runtime-incarnation', value: 'fixture' }, input: { expectedRevision: control.revision, message } };
    try { await service.executeCommand(command, actor, 'agent-tool'); }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'action_proposal_required') return (error as unknown as { details: { proposal: PortableActionProposal } }).details.proposal;
      throw error;
    }
    throw new Error('Agent action must require a Proposal');
  }
  const approveOnly = (proposal: PortableActionProposal) => new ActionProposalService(proposals, { now: () => control.now }).approve(proposal.proposalId, {
    actor: createActor({ actorId: 'fixture-previous-human', kind: 'human', principalId: 'web-fixture', authenticated: true, capabilities: actionCapabilities }),
    interaction: { kind: 'action-proposal-approval', proposalId: proposal.proposalId }, expectedActionHash: proposal.actionHash,
  });
  return { products, service, proposals, control, actionCapabilities, propose, approveOnly };
}
