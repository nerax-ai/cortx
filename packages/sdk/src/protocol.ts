import type { PortableJsonValue } from './envelopes/common.js';

export const CORTX_PROTOCOL_HANDSHAKE_SCHEMA_VERSION = 1 as const;
export const CORTX_PRODUCT_VERSION = '0.2.0' as const;
export const CORTX_SUPPORTED_PROTOCOL_VERSIONS = [1] as const;
export const CORTX_DEFAULT_MAX_REQUEST_BODY_BYTES = 1_048_576 as const;

export interface PortableProtocolStreamLimits {
  maxConnectionsGlobal: number;
  maxConnectionsPerPrincipal: number;
  maxConnectionsPerScope: number;
  maxBufferedFramesPerConnection: number;
}

export interface PortableProtocolHandshake {
  schemaVersion: typeof CORTX_PROTOCOL_HANDSHAKE_SCHEMA_VERSION;
  protocolVersion: 1;
  compatible: true;
  server: {
    profileId: string;
    canonicalOrigin: string;
    version: typeof CORTX_PRODUCT_VERSION;
  };
  runtime: {
    incarnation: string;
  };
  request: {
    maxBodyBytes: number;
  };
  streams: {
    session: PortableProtocolStreamLimits;
    projection: PortableProtocolStreamLimits;
  };
  capabilities?: Record<string, PortableJsonValue>;
}
