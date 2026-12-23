import type { PORTABLE_ENVELOPE_PROTOCOL_VERSION, PortableJsonValue, PortableResourceReference } from './common.js';

export interface PortableErrorEnvelope {
  kind: 'error';
  protocolVersion: typeof PORTABLE_ENVELOPE_PROTOCOL_VERSION;
  code: string;
  message: string;
  retryable: boolean;
  resource?: PortableResourceReference;
  details?: Record<string, PortableJsonValue>;
}
