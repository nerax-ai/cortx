import type {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  PortableActorReference,
  PortableExpectedVersion,
  PortableJsonValue,
  PortableResourceReference,
} from './common.js';

export interface PortableCommandEnvelope<TInput extends PortableJsonValue = PortableJsonValue> {
  kind: 'command';
  protocolVersion: typeof PORTABLE_ENVELOPE_PROTOCOL_VERSION;
  commandId: string;
  useCaseId: string;
  actor: PortableActorReference;
  scopes: PortableResourceReference[];
  expected: PortableExpectedVersion;
  input: TInput;
}
