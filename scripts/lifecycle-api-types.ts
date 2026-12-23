import type * as Events from '../packages/server/src/routes/event-contract.js';
import type { PortableErrorEnvelope } from '../packages/sdk/src/envelopes/error.js';
import type { ResourceHttpSchemas } from './resource-api-types.js';

/** Actual route DTOs; Event discriminants and payloads derive from the SDK union. */
export interface LifecycleHttpSchemas {
  SessionRead: ResourceHttpSchemas['SessionRead'];
  SessionCommand: ResourceHttpSchemas['SessionCommand'];
  FollowUpAccepted: ResourceHttpSchemas['FollowUpAccepted'];
  MessageInput: ResourceHttpSchemas['MessageInput'];
  FollowUpInput: ResourceHttpSchemas['FollowUpInput'];
  AnswerInput: ResourceHttpSchemas['AnswerInput'];
  CommandInput: ResourceHttpSchemas['CommandInput'];
  SessionBaseline: Events.SessionFeedBaseline;
  FeedPacket: Events.SessionFeedStreamPacket;
  History: Events.EventHistoryResponse;
  LegacyHistory: Events.LegacyEventHistoryResponse;
  StreamPacket: Events.SessionEventStreamPacket;
  Error: { error: PortableErrorEnvelope };
}
