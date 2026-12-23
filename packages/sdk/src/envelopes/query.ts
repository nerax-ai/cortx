import type {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  PortableActorReference,
  PortableJsonValue,
  PortableResourceReference,
} from './common.js';

export interface PortableQueryEnvelope<TInput extends PortableJsonValue = PortableJsonValue> {
  kind: 'query';
  protocolVersion: typeof PORTABLE_ENVELOPE_PROTOCOL_VERSION;
  queryId: string;
  useCaseId: string;
  actor: PortableActorReference;
  scopes: PortableResourceReference[];
  input: TInput;
}
