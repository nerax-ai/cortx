import type { AgentEvent, RuntimeAgentEventEnvelope, RuntimeAgentStreamFrameEnvelope } from '@cortx-ai/sdk';
import type { RuntimeSessionInfo, SessionSummaryChange } from '@cortx-ai/runtime';
import type { JSONValue } from '@synax-ai/sdk';
import type { publicSessionSummary } from './session-summary-serialization.js';

export interface SessionFeedBaseline {
  runtimeIncarnation: string;
  cursor: string;
  sessions: ReturnType<typeof publicSessionSummary>[];
}
export type SessionFeedChange =
  | { cursor: string; changeType: 'removed'; sessionId: string }
  | { cursor: string; changeType: Exclude<SessionSummaryChange['type'], 'removed'>; sessionId: string; summary: ReturnType<typeof publicSessionSummary> };
export type SessionFeedStreamPacket =
  | ({ type: 'session-change' } & SessionFeedChange)
  | { type: 'replay-complete'; runtimeIncarnation: string; cursor: string }
  | { type: 'heartbeat'; runtimeIncarnation: string; timestamp: number }
  | { type: 'reset-required'; reason: 'cursor-expired'; runtimeIncarnation: string; currentCursor?: string }
  | { type: 'reset-required'; reason: 'buffer-overflow'; runtimeIncarnation: string };

/** Actual JSON.stringify wire forms; native URL and byte views are not JSON objects of their TS class. */
type Serialized<T> = T extends Error
  ? { name: string; message: string }
  : T extends URL
    ? string
    : T extends Uint8Array
      ? Record<string, number>
      : T extends JSONValue
        ? T
        : T extends readonly (infer Item)[]
          ? Serialized<Item>[]
          : T extends object
            ? { [Key in keyof T]: Serialized<T[Key]> }
            : T;
export type WireAgentEvent = Serialized<AgentEvent>;
export type WireAgentEventEnvelope = Omit<RuntimeAgentEventEnvelope, 'event'> & { event: WireAgentEvent };
type Retention = RuntimeSessionInfo['eventRetention'];

export interface EventHistoryResponse {
  events: WireAgentEventEnvelope[];
  runtimeIncarnation: string;
  retention: Retention;
  resetRequired: boolean;
  replayComplete: boolean;
  page: { hasMoreBefore: boolean; hasMoreAfter: boolean; firstSequence?: number; lastSequence?: number };
}
export interface LegacyEventHistoryResponse extends Omit<EventHistoryResponse, 'events' | 'page'> {
  events: WireAgentEvent[];
}

/** JSON payload of the existing format=envelope&protocol=frames SSE transport. */
export type SessionEventStreamPacket =
  | { type: 'durable-event'; envelope: WireAgentEventEnvelope }
  | { type: 'stream-frame'; frame: RuntimeAgentStreamFrameEnvelope }
  | { type: 'replay-complete'; runtimeIncarnation: string; lastSequence: number; retention: Retention }
  | { type: 'heartbeat'; timestamp: number; lastSequence: number }
  | { type: 'reset-required'; reason: 'history-truncated'; runtimeIncarnation: string; retention: Retention }
  | { type: 'reset-required'; reason: 'buffer-overflow'; runtimeIncarnation: string; lastSequence: number };
