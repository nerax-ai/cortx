import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import {
  CHANGES_SCHEMA_VERSION,
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  changeScopeResourceKey,
  diffFileResourceKey,
  type PortableActionExecutionReceipt,
  type PortableActionProposal,
  type PortableActorEnvelope,
  type PortableChangeFileStatus,
  type PortableChangeScope,
  type PortableChangedFile,
  type PortableChangesSnapshot,
  type PortableCommandEnvelope,
  type PortableGitMutationResult,
  type PortableGitStatusSummary,
  type PortableJsonValue,
  type PortableProject,
  type PortableQueryEnvelope,
  type PortableResourceReference,
  type PortableReviewSummary,
  type PortableSourceReference,
  type PortableProjectSession,
  type RuntimeAgentEventEnvelope,
  type WorkspaceGitDiffFile,
  type WorkspaceGitEntry,
  type WorkspaceGitMutationAction,
  type WorkspaceProviderBoundary,
  type WorkspaceRequestContext,
} from '@cortx-ai/sdk';
import { ACTION_CAPABILITIES, actorHasCapabilities, isAuthenticatedHuman } from '../actors/index.js';
import { ArtifactService } from '../artifacts/service.js';
import type { ArtifactRepository } from '../artifacts/repository.js';
import { ActionAdmissionBoundary, type ActionAdmissionDecision } from '../policy/index.js';
import { ActionProposalError, ActionProposalService, MemoryActionProposalRepository } from '../proposals/index.js';
import type { ActionProposalBinding, ActionProposalRepository } from '../proposals/types.js';
import { stableJson } from '../serialization/stable-json.js';
import type { ProductDomainService } from '../product-sessions/service.js';
import { WorkbenchDomainError } from '../workbench/errors.js';
import type { WorkspaceCapabilityRuntime } from '../workspaces/runtime.js';
import { CHANGES_COMMAND_DESCRIPTORS, type ChangesCommandUseCaseId } from './actions.js';

const MAX_COMMAND_RECEIPTS = 2_048;
const PROPOSAL_TTL_MS = 15 * 60_000;

export type ChangesAdapterSource = 'web' | 'http' | 'agent-tool' | 'automation';

export interface ResolveChangesWorkspaceInput {
  project: PortableProject;
  session: PortableProjectSession;
  actor: PortableActorEnvelope;
  commandId: string;
  source: ChangesAdapterSource;
}

export interface ResolvedChangesWorkspace {
  capabilities: WorkspaceCapabilityRuntime;
  context: WorkspaceRequestContext;
}

export interface ChangesDomainServiceOptions {
  products: ProductDomainService;
  artifacts: ArtifactRepository;
  proposals?: ActionProposalRepository;
  resolveWorkspace(input: ResolveChangesWorkspaceInput): Promise<ResolvedChangesWorkspace>;
  readSessionEvents?(session: PortableProjectSession): Promise<RuntimeAgentEventEnvelope[]>;
  profileId?: string;
  now?: () => number;
  admission?: ActionAdmissionBoundary;
}

interface CommandReceipt {
  useCaseId: string;
  payloadHash: string;
  result: PortableGitMutationResult;
}

interface ScopedWorkspace {
  project: PortableProject;
  session: PortableProjectSession;
  workspace: ResolvedChangesWorkspace;
}

export class ChangesDomainService {
  readonly #products: ProductDomainService;
  readonly #artifacts: ArtifactService;
  readonly #proposalRepository: ActionProposalRepository;
  readonly #proposals: ActionProposalService;
  readonly #resolveWorkspace: ChangesDomainServiceOptions['resolveWorkspace'];
  readonly #readSessionEvents: NonNullable<ChangesDomainServiceOptions['readSessionEvents']>;
  readonly #profileId?: string;
  readonly #now: () => number;
  readonly #admission: ActionAdmissionBoundary;
  readonly #commands = new Map<string, CommandReceipt>();

  constructor(options: ChangesDomainServiceOptions) {
    this.#products = options.products;
    this.#artifacts = new ArtifactService(options.artifacts);
    this.#proposalRepository = options.proposals ?? new MemoryActionProposalRepository();
    this.#proposals = new ActionProposalService(this.#proposalRepository, { now: options.now });
    this.#resolveWorkspace = options.resolveWorkspace;
    this.#readSessionEvents = options.readSessionEvents ?? (async () => []);
    this.#profileId = options.profileId;
    this.#now = options.now ?? Date.now;
    this.#admission = options.admission ?? new ActionAdmissionBoundary();
  }

  async executeQuery<T = any>(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    source: ChangesAdapterSource = 'http',
  ): Promise<T> {
    try {
      assertActor(envelope.actor.principalId, actor);
      assertCapability(actor, ACTION_CAPABILITIES.workspaceRead, 'Git and Changes reads require workspace.read capability');
      const input = recordInput(envelope.input, envelope.useCaseId);
      switch (envelope.useCaseId) {
        case 'uc.git.status': return await this.#status(envelope, actor, source) as T;
        case 'uc.git.branches': return await this.#branches(envelope, actor, source) as T;
        case 'uc.git.log': return await this.#log(envelope, actor, input, source) as T;
        case 'uc.changes.diff': return await this.#changes(envelope, actor, input, source) as T;
        case 'uc.review.summary': return await this.#review(envelope, actor, input, source) as T;
        default: throw invalid(`Unsupported Changes query: ${envelope.useCaseId}`);
      }
    } catch (error) {
      throw changesError(error);
    }
  }

  async executeCommand<T = any>(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ChangesAdapterSource = 'http',
  ): Promise<T> {
    try {
      assertActor(envelope.actor.principalId, actor);
      const descriptor = descriptorFor(envelope.useCaseId);
      const input = recordInput(envelope.input, envelope.useCaseId);
      if (envelope.useCaseId === 'uc.git.publish') {
        const scoped = await this.#workspace(envelope, actor, source);
        if (scoped.workspace.context.boundary.network.mode !== 'destination-bound') {
          throw new WorkbenchDomainError(
            'action_admission_denied',
            'Git publish is unavailable until destination-bound Git egress is configured for this workspace',
            {
              details: {
                effect: 'external.write',
                recovery: {
                  action: 'configure-destination-bound-git-egress',
                  message: 'Configure an approved Git remote destination before publishing.',
                },
              },
            },
          );
        }
      }
      if (envelope.useCaseId === 'uc.git.publish' && input.force === true && !isAuthenticatedHuman(actor)) {
        throw admissionError({ kind: 'human-only', reason: 'Force publish may only be executed by an authenticated human' });
      }
      const decision = this.#admission.admit({ actor, descriptor, command: envelope });
      if (decision.kind === 'proposal-required') {
        const proposal = await this.#propose(envelope, actor, decision);
        throw new WorkbenchDomainError('action_proposal_required', decision.reason, {
          details: { decision: decision.kind, proposal },
        });
      }
      if (decision.kind !== 'direct') throw admissionError(decision);
      return await this.#executeDirect(envelope, actor, source) as T;
    } catch (error) {
      throw changesError(error);
    }
  }

  async approveProposal(
    proposalId: string,
    expectedActionHash: string,
    actor: PortableActorEnvelope,
    source: ChangesAdapterSource = 'http',
  ): Promise<PortableActionExecutionReceipt> {
    try {
      if (!isAuthenticatedHuman(actor)) {
        throw new WorkbenchDomainError('permission_denied', 'Git Action Proposal approval requires an authenticated human');
      }
      const existing = await this.#proposalRepository.get(proposalId);
      if (!existing) throw invalid('Action Proposal does not exist');
      if (expectedActionHash !== existing.actionHash) {
        throw new WorkbenchDomainError('revision_conflict', 'Action Proposal contents changed before approval', {
          details: { proposalId, expectedActionHash, currentActionHash: existing.actionHash },
        });
      }
      const command = proposalCommand(existing);
      const projectId = scopeId(command.scopes, 'project');
      const sessionId = scopeId(command.scopes, 'session');
      const [project, session] = await Promise.all([
        this.#products.getProject(projectId, actor),
        this.#products.getSession(sessionId, actor),
      ]);
      if (session.projectId !== project.projectId || session.profileId !== project.profileId) {
        throw new WorkbenchDomainError('permission_denied', 'Action Proposal Session and Project scopes do not match');
      }
      if (this.#profileId && project.profileId !== this.#profileId) {
        throw new WorkbenchDomainError('permission_denied', 'Action Proposal is outside the current Server profile');
      }
      if (existing.state === 'executed' && existing.executionReceipt) return structuredClone(existing.executionReceipt);
      const approved = await this.#proposals.approve(proposalId, {
        actor,
        interaction: { kind: 'action-proposal-approval', proposalId },
        expectedActionHash: existing.actionHash,
      });
      const binding = bindingFromProposal(approved);
      return await this.#proposals.execute(proposalId, binding, async () => {
        const result = await this.#executeMutation(command, actor, source);
        return { data: result as unknown as PortableJsonValue, resources: result.resources };
      });
    } catch (error) {
      throw changesError(error);
    }
  }

  close(): Promise<void> {
    this.#commands.clear();
    return Promise.resolve();
  }

  async #status(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    source: ChangesAdapterSource,
  ): Promise<PortableGitStatusSummary> {
    const { workspace } = await this.#workspace(envelope, actor, source);
    const status = await workspace.capabilities.gitStatus(workspace.context);
    return {
      schemaVersion: CHANGES_SCHEMA_VERSION,
      revision: status.revision,
      branch: status.branch,
      entries: status.entries.map((entry) => ({
        path: entry.path,
        ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
        status: fileStatus(entry),
        staged: staged(entry),
        unstaged: unstaged(entry),
      })),
      workspace: boundarySummary(workspace.context.boundary),
      trust: 'untrusted',
    };
  }

  async #branches(envelope: PortableQueryEnvelope, actor: PortableActorEnvelope, source: ChangesAdapterSource) {
    const { workspace } = await this.#workspace(envelope, actor, source);
    const result = await workspace.capabilities.gitBranches(workspace.context);
    return { schemaVersion: CHANGES_SCHEMA_VERSION, branches: result.branches, trust: 'untrusted' as const };
  }

  async #log(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: ChangesAdapterSource,
  ) {
    const { workspace } = await this.#workspace(envelope, actor, source);
    const result = await workspace.capabilities.gitLog({ limit: optionalPositiveInteger(input.limit, 'limit') }, workspace.context);
    return { schemaVersion: CHANGES_SCHEMA_VERSION, commits: result.commits, trust: 'untrusted' as const };
  }

  async #changes(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: ChangesAdapterSource,
  ): Promise<PortableChangesSnapshot> {
    const scoped = await this.#workspace(envelope, actor, source);
    const changeScope = parseChangeScope(input.scope, scoped.project.projectId, scoped.session.sessionId);
    const [status, branches, commits, diff, events] = await Promise.all([
      scoped.workspace.capabilities.gitStatus(scoped.workspace.context),
      scoped.workspace.capabilities.gitBranches(scoped.workspace.context),
      scoped.workspace.capabilities.gitLog({ limit: optionalPositiveInteger(input.limit, 'limit') ?? 50 }, scoped.workspace.context),
      scoped.workspace.capabilities.gitDiff({
        path: optionalString(input.path),
        base: optionalString(input.base),
        staged: optionalBoolean(input.staged),
        contextLines: optionalPositiveInteger(input.contextLines, 'contextLines'),
      }, scoped.workspace.context),
      this.#readSessionEvents(scoped.session),
    ]);
    const sources = fileSources(events, scoped.project.projectId, scoped.session.sessionId);
    const statusByPath = new Map(status.entries.flatMap((entry) => [
      [entry.path, entry] as const,
      ...(entry.oldPath ? [[entry.oldPath, entry] as const] : []),
    ]));
    const files = diff.files.map((file, index) => changedFile(file, statusByPath.get(file.path), changeScope, status.revision, sources, index))
      .filter((file) => includedInScope(file, changeScope));
    return {
      schemaVersion: CHANGES_SCHEMA_VERSION,
      scope: changeScope,
      revision: status.revision,
      generatedAt: this.#now(),
      branch: status.branch,
      branches: branches.branches,
      commits: commits.commits,
      files,
      stats: stats(files),
      workspace: boundarySummary(scoped.workspace.context.boundary),
      trust: 'untrusted',
    };
  }

  async #review(
    envelope: PortableQueryEnvelope,
    actor: PortableActorEnvelope,
    input: Record<string, PortableJsonValue>,
    source: ChangesAdapterSource,
  ): Promise<PortableReviewSummary> {
    const scoped = await this.#workspace(envelope, actor, source);
    const changes = await this.#changes(envelope, actor, input, source);
    const events = (await this.#readSessionEvents(scoped.session)).filter(item => item.sessionId === scoped.session.sessionId);
    const artifacts = await this.#artifacts.list(scoped.session.sessionId, actor, scoped.session.profileId);
    const approvals: PortableReviewSummary['approvals'] = [];
    for (const proposal of await this.#proposalRepository.list()) {
      if (!unresolvedProposal(proposal) || scopeId(proposalCommand(proposal).scopes, 'session') !== scoped.session.sessionId) continue;
      const { proposalId, useCaseId, state, actionHash, parameters, effects, revisions, destinations, egress, proposedBy, createdAt, expiresAt, failure } = proposal;
      approvals.push({ proposalId, useCaseId, state, actionHash, parameters, effects, revisions, destinations, egress, proposedBy, createdAt, expiresAt, ...(failure ? { failure } : {}) });
    }
    const tests = testEvidence(events, scoped.project.projectId, scoped.session.sessionId);
    const warnings = warningEvidence(events, scoped.project.projectId, scoped.session.sessionId);
    const completion = completionEvidence(events, scoped.project.projectId, scoped.session.sessionId);
    const artifactResources = artifacts.map((artifact) => ({
      type: 'artifact', id: artifact.artifactId, revision: String(artifact.revision),
      attributes: { projectId: artifact.projectId, sessionId: artifact.sessionId },
    } satisfies PortableResourceReference));
    const diffResources = changes.files.map((file) => file.resource);
    const proposalResources = approvals.map((approval) => ({
      type: 'action-proposal', id: approval.proposalId, attributes: { useCaseId: approval.useCaseId, state: approval.state },
    } satisfies PortableResourceReference));
    return {
      schemaVersion: CHANGES_SCHEMA_VERSION,
      scope: changes.scope,
      revision: changes.revision,
      generatedAt: this.#now(),
      files: changes.files,
      stats: changes.stats,
      tests,
      warnings,
      approvals,
      artifacts: artifactResources,
      completion,
      evidence: [...diffResources, ...artifactResources, ...proposalResources],
      trust: 'untrusted',
    };
  }

  async #executeDirect(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ChangesAdapterSource,
  ): Promise<PortableGitMutationResult> {
    const payloadHash = createHash('sha256').update(stableJson({ useCaseId: envelope.useCaseId, scopes: envelope.scopes, input: envelope.input })).digest('hex');
    const replay = this.#commands.get(envelope.commandId);
    if (replay) {
      if (replay.useCaseId !== envelope.useCaseId || replay.payloadHash !== payloadHash) {
        throw new WorkbenchDomainError('command_conflict', 'commandId was already used with a different Git action');
      }
      return structuredClone(replay.result);
    }
    const result = await this.#executeMutation(envelope, actor, source);
    this.#commands.set(envelope.commandId, { useCaseId: envelope.useCaseId, payloadHash, result: structuredClone(result) });
    while (this.#commands.size > MAX_COMMAND_RECEIPTS) this.#commands.delete(this.#commands.keys().next().value!);
    return structuredClone(result);
  }

  async #executeMutation(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ChangesAdapterSource,
  ): Promise<PortableGitMutationResult> {
    const input = recordInput(envelope.input, envelope.useCaseId);
    const scoped = await this.#workspace(envelope, actor, source);
    const expectedRevision = requiredString(input.expectedRevision, 'expectedRevision');
    const action = actionFor(envelope.useCaseId);
    const result = await scoped.workspace.capabilities.gitMutate({
      action,
      expectedRevision,
      paths: optionalStringArray(input.paths, 'paths'),
      message: optionalString(input.message),
      target: optionalString(input.target),
      remote: optionalString(input.remote),
      refspec: optionalString(input.refspec),
      force: optionalBoolean(input.force),
    }, scoped.workspace.context);
    const resources: PortableResourceReference[] = [
      { type: 'workspace-diff', id: changeScopeResourceKey({ kind: 'session', projectId: scoped.project.projectId, sessionId: scoped.session.sessionId }), revision: result.revision },
      ...(optionalStringArray(input.paths, 'paths') ?? []).map((path) => ({ type: 'workspace-file', id: path })),
    ];
    return {
      schemaVersion: CHANGES_SCHEMA_VERSION,
      action: result.action,
      revision: result.revision,
      ...(result.head ? { head: result.head } : {}),
      resources,
      audit: {
        commandId: envelope.commandId,
        actorId: actor.actorId,
        principalId: actor.principalId,
        source,
        executedAt: this.#now(),
      },
      provenance: {
        projectId: scoped.project.projectId,
        sessionId: scoped.session.sessionId,
        producingActionId: envelope.commandId,
      },
    };
  }

  async #propose(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    decision: Extract<ActionAdmissionDecision, { kind: 'proposal-required' }>,
  ): Promise<PortableActionProposal> {
    const proposalId = `git:${envelope.commandId}`;
    const existing = await this.#proposalRepository.get(proposalId);
    if (existing) return existing;
    const expectedRevision = requiredString(recordInput(envelope.input, envelope.useCaseId).expectedRevision, 'expectedRevision');
    const projectId = scopeId(envelope.scopes, 'project');
    const sessionId = scopeId(envelope.scopes, 'session');
    const binding: ActionProposalBinding = {
      parameters: envelope as unknown as PortableJsonValue,
      effects: decision.effects,
      revisions: [{ type: 'workspace-diff', id: changeScopeResourceKey({ kind: 'session', projectId, sessionId }), revision: expectedRevision }],
      destinations: decision.egress.destinations,
      egress: decision.egress,
    };
    const proposal = await this.#proposals.propose({
      proposalId,
      useCaseId: envelope.useCaseId,
      actor,
      binding,
      expiresAt: this.#now() + PROPOSAL_TTL_MS,
    });
    return proposal;
  }

  async #workspace(
    envelope: PortableQueryEnvelope | PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ChangesAdapterSource,
  ): Promise<ScopedWorkspace> {
    const project = await this.#products.getProject(scopeId(envelope.scopes, 'project'), actor);
    const session = await this.#products.getSession(scopeId(envelope.scopes, 'session'), actor);
    if (session.projectId !== project.projectId || session.profileId !== project.profileId) {
      throw new WorkbenchDomainError('permission_denied', 'Session and Project scopes do not match');
    }
    if (this.#profileId && project.profileId !== this.#profileId) {
      throw new WorkbenchDomainError('permission_denied', 'Changes are outside the current Server profile');
    }
    const commandId = envelope.kind === 'command' ? envelope.commandId : envelope.queryId;
    return { project, session, workspace: await this.#resolveWorkspace({ project, session, actor, commandId, source }) };
  }
}

export class ChangesAgentAdapter {
  readonly #service: ChangesDomainService;
  readonly #actor: PortableActorEnvelope;

  constructor(service: ChangesDomainService, actor: PortableActorEnvelope) {
    this.#service = service;
    this.#actor = structuredClone(actor);
  }

  executeQuery<T = any>(envelope: PortableQueryEnvelope): Promise<T> {
    return this.#service.executeQuery(envelope, this.#actor, 'agent-tool');
  }

  executeCommand<T = any>(envelope: PortableCommandEnvelope): Promise<T> {
    return this.#service.executeCommand(envelope, this.#actor, 'agent-tool');
  }
}

function changedFile(
  diff: WorkspaceGitDiffFile,
  entry: WorkspaceGitEntry | undefined,
  scope: PortableChangeScope,
  revision: string,
  sourcesByPath: Map<string, PortableSourceReference[]>,
  fileIndex: number,
): PortableChangedFile {
  const sources = [...(sourcesByPath.get(diff.path) ?? sourcesByPath.get(diff.oldPath ?? '') ?? [])];
  return {
    path: diff.path,
    ...(diff.oldPath ? { oldPath: diff.oldPath } : {}),
    status: entry ? fileStatus(entry) : 'modified',
    staged: entry ? staged(entry) : false,
    unstaged: entry ? unstaged(entry) : true,
    additions: diff.additions,
    deletions: diff.deletions,
    binary: diff.binary,
    hunks: diff.hunks.map((hunk, hunkIndex) => ({
      ...hunk,
      hunkId: createHash('sha256').update(`${diff.path}:${fileIndex}:${hunkIndex}:${hunk.header}`).digest('hex').slice(0, 16),
      ...(sources[0] ? { source: sources[0] } : {}),
    })),
    sources,
    resource: {
      type: 'workspace-diff',
      id: diffFileResourceKey(scope, diff.path),
      revision,
      attributes: { path: diff.path, scope: scope.kind },
    },
    trust: 'untrusted',
  };
}

function includedInScope(file: PortableChangedFile, scope: PortableChangeScope): boolean {
  if (scope.kind === 'workspace') return true;
  if (scope.kind === 'session') return file.sources.some((source) => source.sessionId === scope.sessionId);
  return file.sources.some((source) =>
    source.sessionId === scope.sessionId && source.turnId === scope.turnId);
}

function fileSources(events: RuntimeAgentEventEnvelope[], projectId: string, sessionId: string) {
  const result = new Map<string, PortableSourceReference[]>();
  for (const envelope of events) {
    if (envelope.sessionId !== sessionId || envelope.event.type !== 'tool_result' || envelope.event.isError) continue;
    const details = asRecord(envelope.event.details);
    if (typeof details?.path !== 'string' || !['file_edit', 'file_write', 'file_delete'].includes(String(details.kind))) continue;
    const source: PortableSourceReference = {
      projectId,
      sessionId: envelope.sessionId,
      turnId: String(envelope.runId),
      producingActionId: envelope.event.toolCallId,
    };
    result.set(details.path, [...(result.get(details.path) ?? []), source]);
  }
  return result;
}

function testEvidence(events: RuntimeAgentEventEnvelope[], projectId: string, sessionId: string): PortableReviewSummary['tests'] {
  const tests: PortableReviewSummary['tests'] = [];
  for (const envelope of events) {
    if (envelope.event.type !== 'tool_result') continue;
    const details = asRecord(envelope.event.details);
    if (details?.kind !== 'test' || typeof details.name !== 'string') continue;
    const state = details.state === 'passed' || details.state === 'failed' ? details.state : 'unknown';
    tests.push({
      id: `test:${envelope.sessionId}:${envelope.sequence}`,
      name: details.name,
      state,
      source: eventSource(envelope, projectId, sessionId, envelope.event.toolCallId),
    });
  }
  return tests;
}

function warningEvidence(events: RuntimeAgentEventEnvelope[], projectId: string, sessionId: string): PortableReviewSummary['warnings'] {
  const warnings: PortableReviewSummary['warnings'] = [];
  for (const envelope of events) {
    if (envelope.event.type === 'tool_result' && envelope.event.isError) {
      warnings.push({
        id: `warning:${envelope.sessionId}:${envelope.sequence}`,
        message: safeText(envelope.event.result),
        source: eventSource(envelope, projectId, sessionId, envelope.event.toolCallId),
      });
    } else if (envelope.event.type === 'error') {
      warnings.push({
        id: `warning:${envelope.sessionId}:${envelope.sequence}`,
        message: envelope.event.error.message,
        source: eventSource(envelope, projectId, sessionId),
      });
    }
  }
  return warnings;
}

function completionEvidence(
  events: RuntimeAgentEventEnvelope[],
  projectId: string,
  sessionId: string,
): PortableReviewSummary['completion'] {
  const latestText = [...events].reverse().find((envelope) => envelope.event.type === 'text');
  const failed = events.some((envelope) => envelope.event.type === 'error');
  const done = events.some((envelope) => envelope.event.type === 'done');
  return {
    state: failed ? 'failed' : done ? 'complete' : 'incomplete',
    summary: latestText?.event.type === 'text' ? latestText.event.content : failed ? 'Session ended with an error' : 'No completion report yet',
    ...(latestText ? { source: eventSource(latestText, projectId, sessionId) } : {}),
  };
}

function eventSource(
  envelope: RuntimeAgentEventEnvelope,
  projectId: string,
  sessionId: string,
  producingActionId?: string,
): PortableSourceReference {
  return {
    projectId,
    sessionId: envelope.sessionId,
    turnId: String(envelope.runId),
    ...(producingActionId ? { producingActionId } : {}),
  };
}

function stats(files: PortableChangedFile[]) {
  return files.reduce((result, file) => ({
    files: result.files + 1,
    additions: result.additions + file.additions,
    deletions: result.deletions + file.deletions,
    staged: result.staged + (file.staged ? 1 : 0),
    unstaged: result.unstaged + (file.unstaged ? 1 : 0),
  }), { files: 0, additions: 0, deletions: 0, staged: 0, unstaged: 0 });
}

function boundarySummary(boundary: WorkspaceProviderBoundary) {
  return {
    effectiveWorkspace: boundary.realRoot,
    deniedPaths: boundary.deniedPaths.map((path) => relative(boundary.realRoot, path) || '.'),
    permissionBoundary: 'workspace-only' as const,
    gitIsolation: 'restricted-worker' as const,
  };
}

function parseChangeScope(value: PortableJsonValue | undefined, projectId: string, sessionId: string): PortableChangeScope {
  const record = asRecord(value) ?? {};
  if (record.kind === undefined || record.kind === 'workspace') return { kind: 'workspace', projectId };
  if (record.kind === 'session') return { kind: 'session', projectId, sessionId };
  if (record.kind === 'turn') {
    const turnId = requiredString(record.turnId as PortableJsonValue, 'turnId');
    return { kind: 'turn', projectId, sessionId, turnId };
  }
  throw invalid('Changes scope kind must be workspace, session or turn');
}

function fileStatus(entry: WorkspaceGitEntry): PortableChangeFileStatus {
  if (entry.conflicted || entry.index === 'U' || entry.workingTree === 'U') return 'conflicted';
  if (entry.index === '?' || entry.workingTree === '?') return 'untracked';
  const state = entry.workingTree !== '.' && entry.workingTree !== ' ' ? entry.workingTree : entry.index;
  if (state === 'A') return 'added';
  if (state === 'D') return 'deleted';
  if (state === 'R') return 'renamed';
  if (state === 'C') return 'copied';
  return 'modified';
}

function staged(entry: WorkspaceGitEntry): boolean {
  return !['.', ' ', '?'].includes(entry.index);
}

function unstaged(entry: WorkspaceGitEntry): boolean {
  return !['.', ' '].includes(entry.workingTree);
}

function descriptorFor(useCaseId: string) {
  const descriptor = CHANGES_COMMAND_DESCRIPTORS[useCaseId as ChangesCommandUseCaseId];
  if (!descriptor) throw invalid(`Unsupported Changes command: ${useCaseId}`);
  return descriptor;
}

function actionFor(useCaseId: string): WorkspaceGitMutationAction {
  const action = ({
    'uc.git.stage': 'stage',
    'uc.git.commit': 'commit',
    'uc.git.publish': 'publish',
    'uc.git.discard': 'discard',
    'uc.git.reset': 'reset',
  } as const)[useCaseId as ChangesCommandUseCaseId];
  if (!action) throw invalid(`Unsupported Changes command: ${useCaseId}`);
  return action;
}

function admissionError(decision: Exclude<ActionAdmissionDecision, { kind: 'direct' | 'proposal-required' }>): WorkbenchDomainError {
  return new WorkbenchDomainError('action_admission_denied', decision.reason, {
    details: {
      decision: decision.kind,
      ...(decision.kind === 'denied' ? { admissionCode: decision.code } : {}),
    },
  });
}

function proposalCommand(proposal: PortableActionProposal): PortableCommandEnvelope {
  const value = proposal.parameters as unknown;
  if (!value || typeof value !== 'object' || (value as PortableCommandEnvelope).kind !== 'command') {
    throw invalid('Action Proposal command payload is invalid');
  }
  return structuredClone(value as PortableCommandEnvelope);
}

function unresolvedProposal(proposal: PortableActionProposal): boolean {
  return ['proposed', 'approved', 'executing', 'execution-failed'].includes(proposal.state);
}

function bindingFromProposal(proposal: PortableActionProposal): ActionProposalBinding {
  return {
    parameters: structuredClone(proposal.parameters),
    effects: structuredClone(proposal.effects),
    revisions: structuredClone(proposal.revisions),
    destinations: structuredClone(proposal.destinations),
    egress: structuredClone(proposal.egress),
  };
}

function changesError(error: unknown): Error {
  if (error instanceof WorkbenchDomainError) return error;
  if (error instanceof ActionProposalError) {
    return new WorkbenchDomainError(
      error.code === 'proposal_invalidated' ? 'revision_conflict' : 'invalid_request',
      error.message,
      { retryable: error.code === 'proposal_invalidated', details: { proposalId: error.proposalId, proposalCode: error.code } },
    );
  }
  const candidate = error as { code?: string; retryable?: boolean; details?: Record<string, unknown>; message?: string };
  if (candidate?.code === 'revision_conflict') {
    return new WorkbenchDomainError('revision_conflict', candidate.message ?? 'Workspace Git state changed; refresh and retry', {
      retryable: candidate.retryable ?? true,
      details: candidate.details,
    });
  }
  if (candidate?.code === 'not_git_repository' || candidate?.code === 'git_failed' || candidate?.code === 'invalid_request') {
    return new WorkbenchDomainError('invalid_request', candidate.message ?? 'Invalid Git request', {
      retryable: candidate.code === 'git_failed' ? candidate.retryable ?? true : false,
      details: candidate.details,
    });
  }
  return error instanceof Error ? error : new Error(String(error));
}

function assertActor(principalId: string, actor: PortableActorEnvelope): void {
  if (!actor.authenticated || actor.principalId !== principalId) {
    throw new WorkbenchDomainError('permission_denied', 'Authenticated actor does not match the Changes request principal');
  }
}

function assertCapability(actor: PortableActorEnvelope, capability: string, message: string): void {
  if (!actorHasCapabilities(actor, [capability])) {
    throw new WorkbenchDomainError('permission_denied', message, { details: { capability } });
  }
}

function scopeId(scopes: PortableResourceReference[], type: string): string {
  const scope = scopes.find((candidate) => candidate.type === type);
  if (!scope?.id) throw invalid(`${type} scope is required`);
  return scope.id;
}

function recordInput(input: PortableJsonValue, useCaseId: string): Record<string, PortableJsonValue> {
  const record = asRecord(input);
  if (!record) throw invalid(`${useCaseId} requires an object input`);
  return record as Record<string, PortableJsonValue>;
}

function asRecord(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined;
}

function requiredString(value: PortableJsonValue | undefined, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${field} must be non-empty`);
  return value.trim();
}

function optionalString(value: PortableJsonValue | undefined): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optionalBoolean(value: PortableJsonValue | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw invalid('Expected a boolean value');
  return value;
}

function optionalPositiveInteger(value: PortableJsonValue | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid(`${field} must be a positive integer`);
  return value;
}

function optionalStringArray(value: PortableJsonValue | undefined, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) throw invalid(`${field} must contain non-empty strings`);
  return value.map((item) => String(item).trim());
}

function safeText(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, 2_000);
  try { return JSON.stringify(value).slice(0, 2_000); } catch { return String(value).slice(0, 2_000); }
}

function invalid(message: string): WorkbenchDomainError {
  return new WorkbenchDomainError('invalid_request', message);
}
