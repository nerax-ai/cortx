import type { RuntimeEventEnvelopeSnapshot } from '../durable/types.js';
import type { AgentEvent, RuntimeAgentEventEnvelope } from '@cortx-ai/sdk';
import type { ManagedRuntimeSession } from '../session.js';
export function appendPromptHistory(history: string[], message: string): string[] {
  const prompt = message.trim();
  if (!prompt) return history;
  return [...history, prompt].slice(-100);
}

export function backfillUserMessageEnvelopes(
  session: ManagedRuntimeSession,
  envelopes: RuntimeAgentEventEnvelope[],
): RuntimeAgentEventEnvelope[] {
  // Prompt history is not a second event journal. Once retention discarded a
  // prefix, never synthesize those messages back into the replay window.
  if ((session.eventRetention.oldestAvailableSequence ?? 1) > 1) return envelopes;
  const prompts = session.promptHistory.map((message) => message.trim()).filter(Boolean);
  if (prompts.length === 0) return envelopes;

  const remainingUserMessages = new Map<string, number>();
  for (const envelope of envelopes) {
    if (envelope.event.type !== 'user_message') continue;
    remainingUserMessages.set(envelope.event.message, (remainingUserMessages.get(envelope.event.message) ?? 0) + 1);
  }

  const missing: string[] = [];
  for (const prompt of prompts) {
    const remaining = remainingUserMessages.get(prompt) ?? 0;
    if (remaining > 0) {
      remainingUserMessages.set(prompt, remaining - 1);
    } else {
      missing.push(prompt);
    }
  }
  if (missing.length === 0) return envelopes;

  const first = envelopes[0];
  const firstSequence = first?.sequence ?? 1;
  const firstTimestamp = first?.timestamp ?? session.createdAt;
  const synthetic = missing.map(
    (message, index) =>
      ({
        sequence: firstSequence - missing.length + index,
        timestamp: Math.max(session.createdAt, firstTimestamp - missing.length + index),
        sessionId: session.id,
        runId: first?.runId ?? Math.max(1, session.runId),
        event: {
          type: 'user_message',
          message,
          source: index === 0 ? 'prompt' : 'follow_up',
        },
      }) satisfies RuntimeAgentEventEnvelope,
  );

  return [...synthetic, ...envelopes].sort((a, b) => a.sequence - b.sequence);
}

export interface RuntimeEventEnvelopeHistoryPageOptions {
  afterSequence?: number;
  beforeSequence?: number;
  limit?: number;
}

export interface RuntimeEventEnvelopeHistoryPage {
  events: RuntimeAgentEventEnvelope[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
}

function normalizeHistoryLimit(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value)) return undefined;
  return Math.max(1, Math.floor(value));
}

function isTerminalEvent(event: AgentEvent | undefined): boolean {
  return event?.type === 'done' || event?.type === 'error';
}

export function parentAttributionFor(
  session: ManagedRuntimeSession,
  event: AgentEvent,
): RuntimeAgentEventEnvelope['parent'] {
  switch (event.type) {
    case 'agent_started':
    case 'agent_progress':
    case 'agent_completed':
      return { sessionId: session.id, runId: session.runId, toolCallId: event.toolCallId };
    default:
      return undefined;
  }
}

export function pageEventHistory(
  all: RuntimeAgentEventEnvelope[],
  options: RuntimeEventEnvelopeHistoryPageOptions,
): RuntimeEventEnvelopeHistoryPage {
  const filtered = all.filter((event) => {
    if (options.afterSequence !== undefined && event.sequence <= options.afterSequence) return false;
    if (options.beforeSequence !== undefined && event.sequence >= options.beforeSequence) return false;
    return true;
  });
  const limit = normalizeHistoryLimit(options.limit);
  const events = limit === undefined ? filtered : filtered.slice(-limit);
  const firstSequence = events[0]?.sequence;
  const lastSequence = events.at(-1)?.sequence;
  return {
    events,
    hasMoreBefore: firstSequence !== undefined && all.some((event) => event.sequence < firstSequence),
    hasMoreAfter: lastSequence !== undefined && all.some((event) => event.sequence > lastSequence),
  };
}

export function restoreSessionEventHistory(
  session: ManagedRuntimeSession,
  snapshots: RuntimeEventEnvelopeSnapshot[],
  interrupted: boolean,
  resumable: boolean,
  maxEventsPerSession: number,
): void {
  const bounded = snapshots.slice(-maxEventsPerSession);
  session.eventEnvelopes = backfillUserMessageEnvelopes(
    session,
    bounded.map((snapshot) => ({
      sequence: snapshot.sequence,
      timestamp: snapshot.timestamp,
      sessionId: snapshot.sessionId,
      runId: snapshot.runId,
      event: snapshot.event,
      parent: parentAttributionFor(session, snapshot.event) ?? snapshot.parent,
    })),
  );
  if (interrupted && !isTerminalEvent(session.eventEnvelopes.at(-1)?.event)) {
    const sequence = Math.max(session.nextEventSequence, session.eventEnvelopes.at(-1)?.sequence ?? 0) + 1;
    session.eventEnvelopes.push({
      sequence,
      timestamp: Date.now(),
      sessionId: session.id,
      runId: session.runId,
      event: {
        type: 'error',
        code: 'client_error',
        error: new Error(
          resumable
            ? 'Previous run was interrupted. Use resume to continue from the last checkpoint, or send a new prompt to start a new turn.'
            : 'Previous run was interrupted and cannot be resumed. Send a new prompt to start a new turn.',
        ),
      },
    });
  }
  if (session.eventEnvelopes.length > maxEventsPerSession) {
    session.eventEnvelopes.splice(0, session.eventEnvelopes.length - maxEventsPerSession);
  }
  session.events = session.eventEnvelopes.map((envelope) => envelope.event);
  const lastSequence = session.eventEnvelopes.at(-1)?.sequence ?? 0;
  session.nextEventSequence = Math.max(session.nextEventSequence, lastSequence);
  session.eventRetention = {
    oldestAvailableSequence: snapshots[0]?.sequence ?? session.eventRetention.oldestAvailableSequence,
    lastAvailableSequence: lastSequence,
  };
}
