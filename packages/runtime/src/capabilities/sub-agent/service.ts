import { createHash } from 'node:crypto';
import {
  CHILD_AGENT_DOMAIN_SCHEMA_VERSION,
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorEnvelope,
  type PortableAgentActionCatalog,
  type PortableChildDelegation,
  type PortableChildSessionBudget,
  type PortableChildSessionCreationResult,
  type PortableChildSessionMessage,
  type PortableChildSessionStopReason,
  type PortableCommandEnvelope,
  type PortableJsonValue,
  type PortableSafeToolResult,
  type PortableProjectSession,
  type PortableSessionContextInventoryItem,
  type PortableSessionContextSnapshot,
} from '@cortx-ai/sdk';
import { ACTION_CAPABILITIES, delegateActor } from '../../actors/index.js';
import { ActionAdmissionBoundary } from '../../policy/admission.js';
import { ProductDomainError } from '../../product-sessions/errors.js';
import type { ProductDomainService } from '../../product-sessions/service.js';
import { stableJson } from '../../serialization/stable-json.js';
import { CHILD_AGENT_ACTION_DESCRIPTORS, type ChildAgentCommandUseCaseId } from './descriptors.js';
import { ChildAgentDomainError } from './errors.js';

export type ChildAgentInvocationSource = 'web' | 'http' | 'agent-tool' | 'automation';

export interface ChildSessionProjection {
  id: string;
  model: string;
  workingDirectory: string;
  toolMode?: string;
  plugins?: string[];
  runPhase: string;
  resumable: boolean;
}

export interface ChildSessionPort {
  ensureSession(input: {
    id: string;
    creatorPrincipalId: string;
    workingDirectory: string;
    model: string;
    toolMode?: string;
    approvalMode: 'deny' | 'interactive' | 'full-access';
    capabilities: { skills: boolean; subAgents: boolean; approval: boolean };
    plugins?: string[];
    metadata: Record<string, unknown>;
  }): Promise<ChildSessionProjection>;
  message(sessionId: string, message: string, commandId: string): Promise<void>;
  interrupt(sessionId: string, reason: string, commandId: string): Promise<void>;
  read?(sessionId: string): Promise<ChildSessionProjection> | ChildSessionProjection;
}

export interface ChildAgentContextContribution {
  branch?: string;
  goal?: Record<string, PortableJsonValue>;
  plan?: Record<string, PortableJsonValue>;
  tools?: PortableSessionContextInventoryItem[];
  skills?: PortableSessionContextInventoryItem[];
  agents?: PortableSessionContextInventoryItem[];
  files?: PortableSessionContextInventoryItem[];
  commands?: PortableSessionContextInventoryItem[];
  prompts?: PortableSessionContextInventoryItem[];
  plugins?: PortableSessionContextInventoryItem[];
  mcp?: PortableSessionContextInventoryItem[];
  policy?: { approval?: 'authenticated-human-only' };
  recovery?: { resumable?: boolean; reason?: string };
  [untrustedOrSecretKey: string]: unknown;
}

export interface ChildAgentDomainLimits {
  maxDepth: number;
  maxChildren: number;
  maxConcurrentChildren: number;
  maxTokens: number;
  maxTimeMs: number;
}

export interface ChildAgentDomainServiceOptions {
  products: ProductDomainService;
  sessions: ChildSessionPort;
  profileId: string;
  limits?: Partial<ChildAgentDomainLimits>;
  now?: () => number;
  loadContext?(input: { projectId: string; sessionId: string; actor: PortableActorEnvelope }): Promise<ChildAgentContextContribution>;
}

export interface MessageChildInput {
  actor: PortableActorEnvelope;
  commandId: string;
  parentSessionId: string;
  childSessionId: string;
  expectedRevision: number;
  message: string;
}

export interface InterruptChildInput {
  actor: PortableActorEnvelope;
  commandId: string;
  parentSessionId: string;
  childSessionId: string;
  expectedRevision: number;
  reason?: string;
}

const DEFAULT_LIMITS: ChildAgentDomainLimits = {
  maxDepth: 4,
  maxChildren: 8,
  maxConcurrentChildren: 4,
  maxTokens: 100_000,
  maxTimeMs: 3_600_000,
};

const NEVER_DELEGATED = new Set<string>([
  ACTION_CAPABILITIES.serverAdmin,
  ACTION_CAPABILITIES.secretSubmit,
  ACTION_CAPABILITIES.secretUse,
  ACTION_CAPABILITIES.permissionManage,
  ACTION_CAPABILITIES.trustManage,
  ACTION_CAPABILITIES.pluginManage,
  ACTION_CAPABILITIES.humanApprove,
]);

export class ChildAgentDomainService {
  readonly #products: ProductDomainService;
  readonly #sessions: ChildSessionPort;
  readonly #profileId: string;
  readonly #limits: ChildAgentDomainLimits;
  readonly #now: () => number;
  readonly #loadContext?: ChildAgentDomainServiceOptions['loadContext'];
  readonly #admission = new ActionAdmissionBoundary();

  constructor(options: ChildAgentDomainServiceOptions) {
    this.#products = options.products;
    this.#sessions = options.sessions;
    this.#profileId = required(options.profileId, 'profileId');
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.#now = options.now ?? Date.now;
    this.#loadContext = options.loadContext;
  }

  actionCatalog(): PortableAgentActionCatalog {
    return {
      revision: createHash('sha256').update(stableJson(CHILD_AGENT_ACTION_DESCRIPTORS)).digest('hex'),
      actions: Object.values(CHILD_AGENT_ACTION_DESCRIPTORS).map((descriptor) => structuredClone(descriptor)),
    };
  }

  async executeCommand(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ChildAgentInvocationSource,
  ): Promise<PortableChildSessionCreationResult | PortableProjectSession | PortableSafeToolResult> {
    this.#assertEnvelope(envelope, actor);
    const descriptor = CHILD_AGENT_ACTION_DESCRIPTORS[envelope.useCaseId as ChildAgentCommandUseCaseId];
    if (!descriptor) throw new ChildAgentDomainError('invalid_request', `Unsupported Child Agent action: ${envelope.useCaseId}`);
    const decision = this.#admission.admit({ actor, descriptor, command: envelope, unattended: source === 'automation' });
    if (decision.kind !== 'direct') {
      throw new ChildAgentDomainError(
        decision.kind === 'denied' ? decision.code === 'revision_mismatch' ? 'revision_conflict' : 'forbidden' : 'forbidden',
        decision.reason,
      );
    }
    if (envelope.useCaseId !== 'uc.child-session.create') {
      throw new ChildAgentDomainError('invalid_request', `Use the typed ${envelope.useCaseId} method`);
    }
    return this.#createChild(envelope, actor, source);
  }

  async listChildren(parentSessionId: string, actor: PortableActorEnvelope): Promise<PortableProjectSession[]> {
    const parent = await this.#products.getSession(parentSessionId, actor).catch(mapProductError);
    this.#assertProfile(parent);
    return (await this.#products.listSessions(parent.projectId, actor))
      .filter((session) => session.lineage.parentSessionId === parent.sessionId)
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async readChild(parentSessionId: string, childSessionId: string, actor: PortableActorEnvelope): Promise<PortableProjectSession> {
    const child = await this.#products.getSession(childSessionId, actor).catch(mapProductError);
    this.#assertChild(parentSessionId, child);
    this.#assertProfile(child);
    return child;
  }

  async readSessionContext(sessionId: string, actor: PortableActorEnvelope): Promise<PortableSessionContextSnapshot> {
    const productSession = await this.#products.getSession(sessionId, actor).catch(mapProductError);
    this.#assertProfile(productSession);
    if (!productSession.childWork) {
      throw new ChildAgentDomainError('invalid_request', 'Session does not have Child Agent context');
    }
    const project = await this.#products.getProject(productSession.projectId, actor).catch(mapProductError);
    const runtimeSession = await this.#readSession(productSession.sessionId, productSession);
    return this.#contextSnapshot(project, productSession, runtimeSession, actor);
  }

  async messageChild(input: MessageChildInput): Promise<PortableProjectSession> {
    const message = required(input.message, 'message');
    const current = await this.readChild(input.parentSessionId, input.childSessionId, input.actor);
    this.#assertParentControl(input.actor, current, ACTION_CAPABILITIES.childMessage);
    const entry: PortableChildSessionMessage = {
      messageId: `child-message_${digest(input.commandId)}`,
      senderActorId: input.actor.actorId,
      senderKind: input.actor.kind,
      text: message,
      createdAt: this.#now(),
    };
    const productSession = await this.#products.appendChildSessionMessage({
      actor: input.actor,
      commandId: input.commandId,
      sessionId: input.childSessionId,
      parentSessionId: input.parentSessionId,
      expectedRevision: input.expectedRevision,
      message: entry,
    }).catch(mapProductError);
    await this.#sessions.message(productSession.sessionId, message, input.commandId);
    return productSession;
  }

  async interruptChild(input: InterruptChildInput): Promise<PortableProjectSession> {
    const current = await this.readChild(input.parentSessionId, input.childSessionId, input.actor);
    this.#assertParentControl(input.actor, current, ACTION_CAPABILITIES.childInterrupt);
    const reason = input.reason?.trim() || 'Parent interrupted Child Session';
    const stopReason: PortableChildSessionStopReason = {
      code: 'parent_interrupted',
      message: reason,
      retryable: true,
    };
    const productSession = await this.#products.updateChildSessionWork({
      actor: input.actor,
      commandId: input.commandId,
      sessionId: input.childSessionId,
      parentSessionId: input.parentSessionId,
      expectedRevision: input.expectedRevision,
      status: 'interrupted',
      attention: true,
      stopReason,
    }).catch(mapProductError);
    await this.#sessions.interrupt(productSession.sessionId, reason, input.commandId);
    return productSession;
  }

  async #createChild(
    envelope: PortableCommandEnvelope,
    actor: PortableActorEnvelope,
    source: ChildAgentInvocationSource,
  ): Promise<PortableChildSessionCreationResult> {
    const input = record(envelope.input, 'input');
    const parentScope = scope(envelope, 'session');
    const projectScope = scope(envelope, 'project');
    const parent = await this.#products.getSession(parentScope.id, actor).catch(mapProductError);
    this.#assertProfile(parent);
    if (parent.projectId !== projectScope.id) throw new ChildAgentDomainError('forbidden', 'Parent Session is outside the scoped Project');
    if (String(parent.revision) !== parentScope.revision || envelope.expected.value !== String(parent.revision)) {
      throw new ChildAgentDomainError('revision_conflict', 'Parent Session revision changed', {
        sessionId: parent.sessionId,
        expected: envelope.expected.value,
        actual: parent.revision,
      });
    }
    if (actor.kind !== 'human' && !actor.capabilities.includes(ACTION_CAPABILITIES.childDelegate)) {
      throw new ChildAgentDomainError('forbidden', 'Delegated actor lacks child.delegate capability');
    }
    const project = await this.#products.getProject(parent.projectId, actor).catch(mapProductError);
    const children = await this.listChildren(parent.sessionId, actor);
    const parentWork = parent.childWork;
    const depth = (parentWork?.depth ?? 0) + 1;
    const requestedBudget = optionalRecord(input.budget);
    const budget = this.#budget(requestedBudget, parentWork?.budget);
    if (depth > budget.maxDepth) throw limitError('recursion_limit', 'Child Agent recursion limit reached', parent.sessionId, budget.maxDepth);
    if (children.length >= budget.maxChildren) throw limitError('child_count_limit', 'Child Session count limit reached', parent.sessionId, budget.maxChildren);
    const running = children.filter((child) => child.childWork && ['queued', 'running'].includes(child.childWork.status)).length;
    if (running >= budget.maxConcurrentChildren) throw limitError('concurrency_limit', 'Concurrent Child Session limit reached', parent.sessionId, budget.maxConcurrentChildren);
    if (parentWork && parentWork.budget.consumedTokens >= parentWork.budget.maxTokens) {
      throw limitError('token_budget', 'Parent token budget is exhausted', parent.sessionId, parentWork.budget.maxTokens);
    }
    if (parentWork && parentWork.budget.elapsedMs >= parentWork.budget.maxTimeMs) {
      throw limitError('time_budget', 'Parent time budget is exhausted', parent.sessionId, parentWork.budget.maxTimeMs);
    }

    const delegation = this.#delegation(optionalRecord(input.delegation), parent, project.workspace.canonicalPath, actor);
    const childActor = delegateActor(actor, {
      actorId: `child-agent_${digest(envelope.commandId)}`,
      kind: 'child-agent',
      capabilities: delegation.capabilities,
      executionProfile: delegation.permissionProfile,
    });
    const childWork = {
      schemaVersion: CHILD_AGENT_DOMAIN_SCHEMA_VERSION,
      parentSessionId: parent.sessionId,
      rootSessionId: parentWork?.rootSessionId ?? parent.sessionId,
      depth,
      actorId: childActor.actorId,
      delegatedByActorId: actor.actorId,
      delegationChain: childActor.delegationChain.map((hop) => hop.actorId),
      prompt: required(input.prompt, 'prompt'),
      status: 'queued' as const,
      attention: false,
      progress: { completed: 0 },
      budget,
      delegation,
      messages: [],
    };
    const sessionId = `child-session_${digest(`${parent.sessionId}:${envelope.commandId}`)}`;
    const parentSession = await this.#sessions.read?.(parent.sessionId);
    let session: ChildSessionProjection;
    try {
      session = await this.#sessions.ensureSession({
        id: sessionId,
        creatorPrincipalId: actor.principalId,
        workingDirectory: project.workspace.canonicalPath,
        model: delegation.models[0]!,
        toolMode: parentSession?.toolMode ?? stringFromSession(parent, 'toolMode'),
        approvalMode: delegation.permissionProfile === 'full-access' ? 'full-access' : 'deny',
        capabilities: {
          skills: delegation.skills.length > 0,
          subAgents: delegation.capabilities.includes(ACTION_CAPABILITIES.childDelegate),
          approval: false,
        },
        plugins: parentSession?.plugins ?? stringArrayFromSession(parent, 'plugins') ?? [],
        metadata: {
          serverProfileId: parent.profileId,
          projectId: parent.projectId,
          parentSessionId: parent.sessionId,
          childActor,
          source,
        },
      });
    } catch (error) {
      const stopReason: PortableChildSessionStopReason = {
        code: 'session_allocation_failed',
        message: 'Child Session allocation failed',
        retryable: true,
      };
      throw new ChildAgentDomainError('session_allocation_failed', stopReason.message, {
        sessionId,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    const productSession = await this.#products.registerSession({
      actor,
      commandId: envelope.commandId,
      projectId: parent.projectId,
      expectedProjectRevision: project.revision,
      session: {
        sessionId: session.id,
        ownerPrincipalId: actor.principalId,
        profileId: parent.profileId,
        workingDirectory: project.workspace.canonicalPath,
      },
      title: required(input.title, 'title'),
      lineage: { parentSessionId: parent.sessionId },
      childWork,
    }).catch(mapProductError);
    const context = await this.#contextSnapshot(project, productSession, session, actor);
    return {
      productSession,
      runtimeSession: session,
      context,
      toolResult: {
        ok: true,
        kind: 'child-session-created',
        message: `Created Child Session ${productSession.title}`,
        refs: { parentSessionId: parent.sessionId, childSessionId: productSession.sessionId },
        data: { status: productSession.childWork?.status ?? 'queued', source },
      },
    };
  }

  async #contextSnapshot(
    project: Awaited<ReturnType<ProductDomainService['getProject']>>,
    productSession: PortableProjectSession,
    runtimeSession: ChildSessionProjection,
    actor: PortableActorEnvelope,
  ): Promise<PortableSessionContextSnapshot> {
    const work = productSession.childWork!;
    const contribution = await this.#loadContext?.({ projectId: project.projectId, sessionId: productSession.sessionId, actor }) ?? {};
    const inventory = (key: keyof ChildAgentContextContribution) => boundedInventory(contribution[key]);
    return {
      schemaVersion: CHILD_AGENT_DOMAIN_SCHEMA_VERSION,
      project: {
        projectId: project.projectId,
        profileId: project.profileId,
        runtimeDomainId: project.runtimeDomainId,
        workspaceRoot: project.workspace.canonicalPath,
      },
      productSession: {
        sessionId: productSession.sessionId,
        parentSessionId: productSession.lineage.parentSessionId,
        rootSessionId: work.rootSessionId,
        title: productSession.title,
        revision: productSession.revision,
      },
      session: { sessionId: runtimeSession.id, model: runtimeSession.model, runPhase: runtimeSession.runPhase },
      ...(typeof contribution.branch === 'string' ? { branch: contribution.branch } : {}),
      ...(jsonRecord(contribution.goal) ? { goal: jsonRecord(contribution.goal)! } : {}),
      ...(jsonRecord(contribution.plan) ? { plan: jsonRecord(contribution.plan)! } : {}),
      tools: inventory('tools').filter((item) => work.delegation.tools.includes(item.id)),
      skills: inventory('skills').filter((item) => work.delegation.skills.includes(item.id)),
      agents: inventory('agents'),
      files: inventory('files'),
      commands: inventory('commands'),
      prompts: inventory('prompts'),
      plugins: inventory('plugins'),
      mcp: inventory('mcp'),
      policy: {
        approval: 'authenticated-human-only',
        permissionProfile: work.delegation.permissionProfile,
        capabilities: [...work.delegation.capabilities],
        egressDestinations: [...work.delegation.egressDestinations],
      },
      budget: structuredClone(work.budget),
      recovery: {
        resumable: contribution.recovery?.resumable === true || runtimeSession.resumable,
        ...(typeof contribution.recovery?.reason === 'string' ? { reason: contribution.recovery.reason } : {}),
      },
      provenance: {
        source: 'runtime-server',
        trust: 'trusted',
        untrustedContextPresent: [...inventory('skills'), ...inventory('files'), ...inventory('prompts')]
          .some((item) => item.trust === 'untrusted'),
      },
    };
  }

  #delegation(
    requested: Record<string, unknown>,
    parent: PortableProjectSession,
    workspaceRoot: string,
    actor: PortableActorEnvelope,
  ): PortableChildDelegation {
    const inherited = parent.childWork?.delegation;
    const requestedCapabilities = stringArray(requested.capabilities);
    const childActor = delegateActor(actor, {
      actorId: 'delegation-preview',
      kind: 'child-agent',
      capabilities: requestedCapabilities.filter((capability) => !NEVER_DELEGATED.has(capability)),
      executionProfile: requested.permissionProfile === 'full-access' ? 'full-access' : 'standard',
    });
    const capabilities = intersect(childActor.capabilities, inherited?.capabilities);
    const rootModels = sessionStringArray(parent, 'allowedModels');
    const rootTools = sessionStringArray(parent, 'tools');
    const rootSkills = sessionStringArray(parent, 'skills');
    const rootModelBound = rootModels.length > 0
      ? rootModels
      : actor.kind === 'human' && actor.authenticated
        ? undefined
        : [];
    const rootEgressDestinations = sessionStringArray(parent, 'allowedEgressDestinations');
    const models = intersect(stringArray(requested.models), inherited?.models ?? rootModelBound);
    const tools = intersect(stringArray(requested.tools), inherited?.tools ?? rootTools);
    const skills = intersect(stringArray(requested.skills), inherited?.skills ?? rootSkills);
    const egressDestinations = intersect(
      stringArray(requested.egressDestinations),
      inherited?.egressDestinations ?? rootEgressDestinations,
    );
    if (!models.length) throw new ChildAgentDomainError('delegation_denied', 'Delegation has no permitted model');
    const permissionProfile = requested.permissionProfile === 'full-access' && (!inherited || inherited.permissionProfile === 'full-access')
      ? 'full-access'
      : 'standard';
    return {
      workspaceRoot,
      capabilities,
      models,
      tools,
      skills,
      egressDestinations,
      permissionProfile,
    };
  }

  #budget(requested: Record<string, unknown>, inherited?: PortableChildSessionBudget): PortableChildSessionBudget {
    return {
      maxDepth: boundedInteger(requested.maxDepth, inherited?.maxDepth, this.#limits.maxDepth),
      maxChildren: boundedInteger(requested.maxChildren, inherited?.maxChildren, this.#limits.maxChildren),
      maxConcurrentChildren: boundedInteger(requested.maxConcurrentChildren, inherited?.maxConcurrentChildren, this.#limits.maxConcurrentChildren),
      maxTokens: boundedInteger(requested.maxTokens, inherited ? Math.max(1, inherited.maxTokens - inherited.consumedTokens) : undefined, this.#limits.maxTokens),
      maxTimeMs: boundedInteger(requested.maxTimeMs, inherited ? Math.max(1, inherited.maxTimeMs - inherited.elapsedMs) : undefined, this.#limits.maxTimeMs),
      consumedTokens: 0,
      elapsedMs: 0,
    };
  }

  #assertEnvelope(envelope: PortableCommandEnvelope, actor: PortableActorEnvelope): void {
    if (envelope.protocolVersion !== PORTABLE_ENVELOPE_PROTOCOL_VERSION) throw new ChildAgentDomainError('invalid_request', 'Unsupported command protocol');
    if (envelope.actor.principalId !== actor.principalId) throw new ChildAgentDomainError('forbidden', 'Envelope actor does not match authenticated actor');
    const expectedChain = actor.delegationChain.map((hop) => hop.actorId);
    if (stableJson(envelope.actor.delegationChain) !== stableJson(expectedChain)) {
      throw new ChildAgentDomainError('forbidden', 'Envelope delegation chain does not match authenticated actor');
    }
  }

  #assertProfile(session: PortableProjectSession): void {
    if (session.profileId !== this.#profileId) throw new ChildAgentDomainError('profile_mismatch', 'Session is outside the current Server profile');
  }

  #assertChild(parentSessionId: string, child: PortableProjectSession): void {
    if (child.lineage.parentSessionId !== parentSessionId || child.childWork?.parentSessionId !== parentSessionId) {
      throw new ChildAgentDomainError('not_found', 'Child Session does not belong to the parent');
    }
  }

  #assertParentControl(actor: PortableActorEnvelope, child: PortableProjectSession, capability: string): void {
    if (actor.kind === 'human' && actor.authenticated) return;
    if (child.childWork?.delegatedByActorId === actor.actorId && actor.capabilities.includes(capability)) return;
    throw new ChildAgentDomainError('forbidden', 'Actor cannot control this Child Session');
  }

  async #readSession(sessionId: string, productSession: PortableProjectSession): Promise<ChildSessionProjection> {
    const runtimeSession = await this.#sessions.read?.(sessionId);
    if (runtimeSession) return runtimeSession;
    return {
      id: sessionId,
      model: productSession.childWork?.delegation.models[0] ?? 'unknown',
      workingDirectory: productSession.childWork?.delegation.workspaceRoot ?? '',
      runPhase: productSession.childWork?.status ?? 'queued',
      resumable: productSession.childWork?.status === 'interrupted',
    };
  }
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ChildAgentDomainError('invalid_request', `${field} must be an object`);
  return value as Record<string, unknown>;
}

function optionalRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ChildAgentDomainError('invalid_request', `${field} must be a non-empty string`);
  return value.trim();
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean))].sort();
}

function sessionStringArray(session: PortableProjectSession, key: string): string[] {
  const value = session.effectiveConfiguration.sessionOverrides?.[key] ?? session.effectiveConfiguration.projectDefaults?.[key];
  return stringArray(value);
}

function stringArrayFromSession(session: PortableProjectSession, key: string): string[] | undefined {
  const values = sessionStringArray(session, key);
  return values.length ? values : undefined;
}

function stringFromSession(session: PortableProjectSession, key: string): string | undefined {
  const value = session.effectiveConfiguration.sessionOverrides?.[key] ?? session.effectiveConfiguration.projectDefaults?.[key];
  return typeof value === 'string' ? value : undefined;
}

function intersect(requested: string[], allowed?: string[]): string[] {
  if (!allowed) return requested;
  const set = new Set(allowed);
  return requested.filter((item) => set.has(item));
}

function boundedInteger(value: unknown, inherited: number | undefined, limit: number): number {
  const requested = Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : limit;
  return Math.min(requested, inherited ?? limit, limit);
}

function scope(envelope: PortableCommandEnvelope, type: string) {
  const matches = envelope.scopes.filter((candidate) => candidate.type === type);
  if (matches.length !== 1) throw new ChildAgentDomainError('invalid_request', `Exactly one ${type} scope is required`);
  return matches[0]!;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function limitError(code: 'recursion_limit' | 'child_count_limit' | 'concurrency_limit' | 'token_budget' | 'time_budget', message: string, parentSessionId: string, limit: number) {
  return new ChildAgentDomainError(code, message, { parentSessionId, limit });
}

function mapProductError(error: unknown): never {
  if (error instanceof ProductDomainError) {
    const code = error.code === 'session_not_found' || error.code === 'project_not_found'
      ? 'not_found'
      : error.code === 'command_conflict' || error.code === 'revision_conflict' || error.code === 'profile_mismatch' || error.code === 'forbidden' || error.code === 'invalid_request'
        ? error.code
        : 'invalid_request';
    throw new ChildAgentDomainError(code, error.message, error.details);
  }
  throw error;
}

function boundedInventory(value: unknown): PortableSessionContextInventoryItem[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 200).flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.id !== 'string') return [];
    const source = ['runtime', 'server', 'project', 'workspace', 'plugin', 'mcp'].includes(String(candidate.source))
      ? candidate.source as PortableSessionContextInventoryItem['source']
      : 'server';
    return [{
      id: candidate.id,
      source,
      trust: candidate.trust === 'untrusted' ? 'untrusted' : 'trusted',
      ...(typeof candidate.label === 'string' ? { label: candidate.label } : {}),
      ...(typeof candidate.reference === 'string' ? { reference: candidate.reference } : {}),
    }];
  });
}

function jsonRecord(value: unknown): Record<string, PortableJsonValue> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as Record<string, PortableJsonValue>;
  } catch {
    return undefined;
  }
}
