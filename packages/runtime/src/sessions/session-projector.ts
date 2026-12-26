import type {
  AgentDoneUsage,
  AgentEvent,
  ContextUsageBreakdownEntry,
  ContextUsageFacts,
} from '@cortx-ai/sdk';
import {
  RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
  type RuntimeEventEnvelopeSnapshot,
  type RuntimeSessionSnapshot,
} from '../durable/types.js';
import { estimateMessageTokens } from '../host/runtime-host-factory.js';
import type { ManagedRuntimeSession, RuntimeSessionInfo } from '../session.js';

export function projectRuntimeSession(
  session: ManagedRuntimeSession,
  runtimeIncarnation: string,
): RuntimeSessionInfo {
  return {
    id: session.id,
    creatorPrincipalId: session.creatorPrincipalId,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    workingDirectory: session.workingDirectory,
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    system: session.system,
    maxIterations: session.maxIterations,
    contextWindowTokens: session.contextWindowTokens,
    contextWindowSource: session.contextWindowSource,
    toolMode: session.toolMode,
    toolProfile: session.toolProfile,
    pluginGeneration: session.pluginGeneration,
    approvalMode: session.approvalMode,
    capabilities: session.approvalMode === 'full-access'
      ? { ...session.requestedCapabilities, approval: false }
      : session.requestedCapabilities,
    skillPaths: session.skillPaths,
    plugins: session.plugins?.slice(),
    pluginResources: session.pluginResources?.slice(),
    responseFormat: structuredClone(session.responseFormat),
    agent: session.agentBinding?.resourceId,
    promptHistory: session.promptHistory,
    usage: session.usage,
    contextUsage: session.contextUsage,
    runtimeIncarnation,
    projectionAsOfSequence: session.nextEventSequence,
    eventRetention: { ...session.eventRetention },
    runPhase: session.runPhase,
    runStartedAt: currentRunStartedAt(session),
    sessionHealth: session.sessionHealth,
    resumable: session.resumable,
    recoveryReview: session.recoveryReview?.map(item => ({ ...item })),
    acceptsPrompt: !session.recoveryReview &&
      (session.runPhase === 'idle' || session.runPhase === 'interrupted') &&
      session.sessionHealth !== 'durability_failed',
    pendingInteraction: session.pendingInteraction ? structuredClone(session.pendingInteraction) : null,
    pendingRequests: session.cortx.controller.getPendingInteractions(),
    runId: session.runId,
    inputReceipts: session.inputSource.values().filter((item, i, all) => item.state === 'queued' || i >= all.length - 32),
    queuedInputs: session.inputSource.visible(),
    isRunning: session.isRunning,
    eventCount: session.events.length,
    metadata: session.metadata,
  };
}

function currentRunStartedAt(session: ManagedRuntimeSession): number | undefined {
  if (!session.isRunning) return undefined;
  for (let index = session.eventEnvelopes.length - 1; index >= 0; index -= 1) {
    const envelope = session.eventEnvelopes[index];
    if (envelope?.runId === session.runId && envelope.event.type === 'turn_start') return envelope.timestamp;
  }
  return undefined;
}

export function snapshotRuntimeSession(
  session: ManagedRuntimeSession,
  runtimeIncarnation: string,
): RuntimeSessionSnapshot {
  return {
    schemaVersion: RUNTIME_SESSION_SNAPSHOT_SCHEMA_VERSION,
    id: session.id,
    creatorPrincipalId: session.creatorPrincipalId,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    workingDirectory: session.workingDirectory,
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    system: session.system,
    maxIterations: session.maxIterations,
    contextWindowTokens: session.contextWindowTokens,
    contextWindowSource: session.contextWindowSource,
    toolMode: session.toolMode,
    toolProfile: session.toolProfile,
    approvalMode: session.approvalMode,
    capabilities: session.requestedCapabilities,
    skillPaths: session.skillPaths,
    legacySkillPackReferences: session.legacySkillPackReferences?.slice(),
    plugins: session.plugins?.slice(),
    pluginResources: session.pluginResources?.slice(),
    responseFormat: structuredClone(session.responseFormat),
    pluginPrompts: structuredClone(session.pluginPrompts ?? []),
    agentBinding: structuredClone(session.agentBinding),
    promptHistory: session.promptHistory,
    requestTools: session.requestTools,
    contributions: session.contributions.map((entry) => ({
      use: entry.use,
      ...(entry.options === undefined ? {} : { options: structuredClone(entry.options) }),
    })),
    usage: session.usage,
    runId: session.runId,
    nextEventSequence: session.nextEventSequence,
    runtimeIncarnation,
    runPhase: session.runPhase,
    sessionHealth: session.sessionHealth,
    resumable: session.resumable,
    pendingInteraction: session.pendingInteraction ? structuredClone(session.pendingInteraction) : undefined,
    queuedInputs: session.inputSource.values(),
    commandReceipts: session.commandLedger.values(),
    pendingSummaryCommits: structuredClone(session.pendingSummaryCommits),
    eventRetention: { ...session.eventRetention },
    metadata: session.metadata,
  };
}

export function applyRuntimeSessionEventProjection(
  session: ManagedRuntimeSession,
  event: AgentEvent,
  runtimeIncarnation: string,
): void {
  if (event.type === 'user_request') {
    if (event.request.kind === 'interaction') { session.runPhase = 'waiting_user'; return; }
    session.pendingInteraction = {
      requestId: event.request.requestId,
      kind: event.request.kind === 'tool_approval' ? 'approval' : 'question',
      prompt: event.request.prompt,
      context: event.request.context,
      allowedResponses: event.request.allowedResponses,
      runId: session.runId,
      runtimeIncarnation,
      createdAt: session.lastActivityAt,
    };
    session.runPhase = event.request.kind === 'tool_approval' ? 'waiting_approval' : 'waiting_user';
    return;
  }
  if (event.type === 'user_question') {
    const existing = session.pendingInteraction;
    if (existing?.requestId !== event.toolCallId) {
      session.pendingInteraction = {
        requestId: event.toolCallId,
        kind: 'question',
        prompt: event.question,
        runId: session.runId,
        runtimeIncarnation,
        createdAt: session.lastActivityAt,
      };
      session.runPhase = 'waiting_user';
    }
    return;
  }
  if (event.type === 'interaction_result') {
    if (!session.cortx.controller.getPendingInteractions().length && session.isRunning && !session.pendingInteraction) session.runPhase = 'running';
    return;
  }
  if (event.type === 'user_answer') {
    if (session.pendingInteraction?.requestId === event.toolCallId) session.pendingInteraction = undefined;
    if (session.isRunning) session.runPhase = 'running';
    return;
  }
  if (event.type === 'input_rejected') {
    session.inputSource.acknowledge(event.inputId, true);
    return;
  }
  if (event.type === 'input_included') {
    session.inputSource.included(event.inputIds, event.iteration);
    return;
  }
  if (event.type === 'input_submitted' && event.source !== 'prompt') {
    if (event.inputId) session.inputSource.acknowledge(event.inputId);
    return;
  }
  if (event.type === 'error') {
    session.sessionHealth = event.code === 'user_abort' ? 'healthy' : 'run_failed';
    session.pendingInteraction = undefined;
    return;
  }
  if (event.type === 'done') session.pendingInteraction = undefined;
}

export function enrichRuntimeSessionEvent(session: ManagedRuntimeSession, event: AgentEvent): AgentEvent {
  if (event.type !== 'done') return event;
  if (!event.usage) return { ...event, context: createContextUsageFacts(session, undefined, event.context) };
  return {
    ...event,
    usage: {
      ...event.usage,
      context: createContextUsageFacts(session, event.usage.lastRequest ?? event.usage, event.usage.context),
    },
  };
}

export function restoreRuntimeSessionUsage(
  session: ManagedRuntimeSession,
  snapshots: RuntimeEventEnvelopeSnapshot[],
  fallback?: AgentDoneUsage,
): RuntimeEventEnvelopeSnapshot[] {
  let usage: AgentDoneUsage | undefined;
  let latest = -1;
  for (const [index, { event }] of snapshots.entries()) {
    if (event.type !== 'done') continue;
    latest = index;
    if (event.usage) usage = addRuntimeSessionUsage(usage, event.usage);
  }
  session.usage = usage ?? fallback;
  if (latest < 0) return snapshots;

  // Only the latest completion can use the restored transcript. Project a
  // copy so historical events and the durable journal stay unchanged.
  const done = enrichRuntimeSessionEvent(session, snapshots[latest].event);
  if (done.type !== 'done') return snapshots;
  if (session.usage) session.usage = { ...session.usage, context: done.usage?.context };
  session.contextUsage = done.context;
  const history = snapshots.slice();
  history[latest] = { ...snapshots[latest], event: done };
  return history;
}

export function addRuntimeSessionUsage(
  current: AgentDoneUsage | undefined,
  next: AgentDoneUsage,
): AgentDoneUsage {
  const usage: AgentDoneUsage = {
    inputTokens: usageToken(current?.inputTokens) + usageToken(next.inputTokens),
    outputTokens: usageToken(current?.outputTokens) + usageToken(next.outputTokens),
  };
  const noCacheInputTokens = addOptionalUsageToken(current?.noCacheInputTokens, next.noCacheInputTokens);
  const cacheReadTokens = addOptionalUsageToken(current?.cacheReadTokens, next.cacheReadTokens);
  const cacheCreationTokens = addOptionalUsageToken(current?.cacheCreationTokens, next.cacheCreationTokens);
  const reasoningTokens = addOptionalUsageToken(current?.reasoningTokens, next.reasoningTokens);
  if (noCacheInputTokens !== undefined) usage.noCacheInputTokens = noCacheInputTokens;
  if (cacheReadTokens !== undefined) usage.cacheReadTokens = cacheReadTokens;
  if (cacheCreationTokens !== undefined) usage.cacheCreationTokens = cacheCreationTokens;
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens;
  if (next.context) usage.context = next.context;
  else if (current?.context) usage.context = current.context;
  return usage;
}

function createContextUsageFacts(
  session: ManagedRuntimeSession,
  usage: AgentDoneUsage | undefined,
  existing?: ContextUsageFacts,
): ContextUsageFacts {
  const metadata = session.contextMetadata;
  const baseBreakdown: ContextUsageBreakdownEntry[] = existing?.breakdown?.length ? existing.breakdown : [
    {
      key: 'messages',
      label: 'Messages',
      tokens: estimateMessageTokens(session.cortx.messages),
      source: 'runtime_estimate',
      count: session.cortx.messages.length,
    },
    {
      key: 'tools',
      label: 'Tools',
      tokens: metadata.toolDefinitionTokens,
      source: 'runtime_estimate',
      count: metadata.toolCount,
    },
    {
      key: 'skills',
      label: 'Skills',
      tokens: metadata.skillSummaryTokens,
      source: 'runtime_estimate',
      count: metadata.skillCount,
    },
    {
      key: 'system_prompt',
      label: 'System Prompt',
      tokens: metadata.systemPromptTokens,
      source: 'runtime_estimate',
    },
  ];
  const knownTokens = baseBreakdown
    .filter((row) => row.key !== 'other')
    .reduce((total, row) => total + row.tokens, 0);
  const providerUsedTokens = usage ? contextInputTokens(usage) : existing?.requestInputTokens;
  // The breakdown is approximate and includes the assistant reply, unlike request input.
  const usedTokens = providerUsedTokens ?? (knownTokens || undefined);
  const otherTokens = Math.max(0, (usedTokens ?? 0) - knownTokens);
  const existingOther = baseBreakdown.find((row) => row.key === 'other');
  const breakdown: ContextUsageBreakdownEntry[] = [
    ...baseBreakdown.filter((row) => row.key !== 'other'),
    {
      key: 'other',
      label: existingOther?.label ?? 'Other',
      tokens: otherTokens,
      source: providerUsedTokens === undefined ? 'unknown' : 'provider',
      description:
        existingOther?.description ??
        'Provider-reported input tokens not attributed to runtime-known messages, tools, skills, or system prompt.',
    },
  ];
  return {
    usedTokens,
    usedSource: providerUsedTokens !== undefined ? 'provider' : usedTokens === undefined ? 'unknown' : 'runtime_estimate',
    requestInputTokens: usage ? optionalUsageToken(usage.inputTokens) : existing?.requestInputTokens,
    requestOutputTokens: usage ? optionalUsageToken(usage.outputTokens) : existing?.requestOutputTokens,
    requestNoCacheInputTokens: usage ? optionalUsageToken(usage.noCacheInputTokens) : existing?.requestNoCacheInputTokens,
    requestCacheReadTokens: usage ? optionalUsageToken(usage.cacheReadTokens) : existing?.requestCacheReadTokens,
    requestCacheCreationTokens: usage ? optionalUsageToken(usage.cacheCreationTokens) : existing?.requestCacheCreationTokens,
    windowTokens: metadata.contextWindowTokens,
    windowSource: metadata.contextWindowSource,
    model: session.model,
    percentUsed: percent(usedTokens, metadata.contextWindowTokens),
    cacheHitRate: percent(usage?.cacheReadTokens ?? existing?.requestCacheReadTokens, providerUsedTokens),
    breakdown,
  };
}

function addOptionalUsageToken(current: number | undefined, next: number | undefined): number | undefined {
  if (next === undefined) return current;
  return (current ?? 0) + usageToken(next);
}

function contextInputTokens(usage: AgentDoneUsage): number | undefined {
  const inputTokens = usageToken(usage.inputTokens);
  const cacheReadTokens = usageToken(usage.cacheReadTokens);
  const cacheCreationTokens = usageToken(usage.cacheCreationTokens);
  const noCacheInputTokens =
    usage.noCacheInputTokens === undefined ? undefined : usageToken(usage.noCacheInputTokens);
  const total =
    noCacheInputTokens === undefined
      ? inputTokens + cacheReadTokens + cacheCreationTokens
      : Math.max(inputTokens, noCacheInputTokens + cacheReadTokens + cacheCreationTokens);
  return total;
}

function percent(numerator: number | undefined, denominator: number | undefined): number | undefined {
  if (numerator === undefined || denominator === undefined || denominator <= 0) return undefined;
  return Math.max(0, Math.min(100, (numerator / denominator) * 100));
}

function usageToken(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function optionalUsageToken(value: number | undefined): number | undefined {
  return value === undefined ? undefined : usageToken(value);
}
