import type {
  PortableCommandEnvelope,
  PortableErrorEnvelope,
  PortableJsonValue,
  PortableQueryEnvelope,
  PortableResourceReference,
} from '@cortx-ai/sdk/envelopes';

export const CLIENT_TRANSPORT_PROTOCOL_VERSION = 1 as const;

export type PortableTransportResult<TValue> = { ok: true; value: TValue } | { ok: false; error: PortableErrorEnvelope };

export interface PortableTransportSubscription {
  subscriptionId: string;
  useCaseId: string;
  scopes: PortableResourceReference[];
  cursor?: string;
}

export interface PortableStreamHandlers<TEvent extends PortableJsonValue = PortableJsonValue> {
  onEvent(event: TEvent): void;
  onError?(error: PortableErrorEnvelope): void;
  onReset?(cursor?: string): void;
}

export interface PortableStreamSubscription {
  close(): void;
  done: Promise<void>;
}

export interface PortableTransport {
  command<TOutput>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<TOutput>>;
  query<TOutput>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<TOutput>>;
  subscribe<TEvent extends PortableJsonValue = PortableJsonValue>(
    request: PortableTransportSubscription,
    handlers: PortableStreamHandlers<TEvent>,
  ): PortableStreamSubscription;
}
