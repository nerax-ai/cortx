import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  CORTX_DEFAULT_MAX_REQUEST_BODY_BYTES,
  CORTX_PRODUCT_VERSION,
  CORTX_PROTOCOL_HANDSHAKE_SCHEMA_VERSION,
  CORTX_SUPPORTED_PROTOCOL_VERSIONS,
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorEnvelope,
  type PortableActorReference,
  type PortableCommandEnvelope,
  type PortableErrorEnvelope,
  type PortableExpectedVersion,
  type PortableJsonValue,
  type PortableProtocolHandshake,
  type PortableProtocolStreamLimits,
  type PortableQueryEnvelope,
  type PortableResourceReference,
} from '@cortx-ai/sdk';
import { RuntimeError } from '@cortx-ai/runtime';
import { actorFromAuthPrincipal } from '../authorization.js';
import { getAuthPrincipal } from '../auth.js';

const DEFAULT_STREAM_LIMITS: PortableProtocolStreamLimits = {
  maxConnectionsGlobal: 128,
  maxConnectionsPerPrincipal: 8,
  maxConnectionsPerScope: 4,
  maxBufferedFramesPerConnection: 256,
};

export interface ProtocolBoundaryOptions {
  serverProfileId: string;
  canonicalOrigin: string;
  runtimeIncarnation: string;
  maxRequestBodyBytes?: number;
  sessionStreams?: {
    maxConnectionsGlobal?: number;
    maxConnectionsPerPrincipal?: number;
    maxConnectionsPerSession?: number;
    maxBufferedFramesPerConnection?: number;
  };
  projectionStreams?: {
    maxConnectionsGlobal?: number;
    maxConnectionsPerPrincipal?: number;
    maxConnectionsPerSession?: number;
    maxBufferedFramesPerConnection?: number;
  };
}

export const PROTOCOL_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/protocol/handshake', access: 'authenticated' },
] as const;

export function mountProtocolBoundary(app: Hono, options: ProtocolBoundaryOptions): void {
  app.get('/protocol/handshake', (c) => {
    const requested = optionalPositiveInteger(c.req.header('x-cortx-protocol-version'));
    if (requested !== undefined && !CORTX_SUPPORTED_PROTOCOL_VERSIONS.includes(requested as 1)) {
      return c.json({
        error: portableError('incompatible_protocol', 'Client and Server protocol versions are incompatible', false, {
          requestedProtocolVersion: requested,
          supportedProtocolVersions: [...CORTX_SUPPORTED_PROTOCOL_VERSIONS],
          clientVersion: c.req.header('x-cortx-client-version') ?? 'unknown',
          serverVersion: CORTX_PRODUCT_VERSION,
        }),
      }, 426 as ContentfulStatusCode);
    }
    return c.json(protocolHandshake(options));
  });
}

export function createProtocolRequestLimitMiddleware(
  maxBodyBytes: number = CORTX_DEFAULT_MAX_REQUEST_BODY_BYTES,
): MiddlewareHandler {
  positiveInteger(maxBodyBytes, 'maxRequestBodyBytes');
  return async (c, next) => {
    const contentLength = c.req.header('content-length');
    if (contentLength !== undefined) {
      const bytes = Number(contentLength);
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        return c.json({ error: portableError('invalid_request', 'Content-Length must be a non-negative integer', false) }, 400);
      }
      if (bytes > maxBodyBytes) {
        return requestTooLarge(c, maxBodyBytes);
      }
    }
    if (c.req.raw.body !== null) {
      if (await requestBodyExceedsLimit(c.req.raw, maxBodyBytes)) return requestTooLarge(c, maxBodyBytes);
    }
    await next();
  };
}

export function protocolHandshake(options: ProtocolBoundaryOptions): PortableProtocolHandshake {
  return {
    schemaVersion: CORTX_PROTOCOL_HANDSHAKE_SCHEMA_VERSION,
    protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
    compatible: true,
    server: {
      profileId: required(options.serverProfileId, 'serverProfileId'),
      canonicalOrigin: canonicalOrigin(options.canonicalOrigin),
      version: CORTX_PRODUCT_VERSION,
    },
    runtime: { incarnation: required(options.runtimeIncarnation, 'runtimeIncarnation') },
    request: { maxBodyBytes: options.maxRequestBodyBytes ?? CORTX_DEFAULT_MAX_REQUEST_BODY_BYTES },
    streams: {
      session: streamLimits(options.sessionStreams, 'maxConnectionsPerSession'),
      projection: streamLimits(options.projectionStreams, 'maxConnectionsPerSession'),
    },
    capabilities: {
      typedErrors: true,
      commandReceipts: true,
      generationFences: true,
      globalCommitCursor: true,
      boundedStreams: true,
    },
  };
}

export function authenticatedActor(c: Context): PortableActorEnvelope {
  const principal = getAuthPrincipal(c);
  if (!principal) throw new RuntimeError('permission_denied', 'Authenticated principal is required');
  return actorFromAuthPrincipal(principal);
}

export function actorReference(actor: PortableActorEnvelope): PortableActorReference {
  return {
    principalId: actor.principalId,
    delegationChain: actor.delegationChain.map((hop) => hop.actorId),
  };
}

export function queryEnvelope(
  useCaseId: string,
  actor: PortableActorEnvelope,
  scopes: PortableResourceReference[],
  input: Record<string, PortableJsonValue>,
  queryId = crypto.randomUUID(),
): PortableQueryEnvelope {
  return {
    kind: 'query',
    protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
    queryId,
    useCaseId,
    actor: actorReference(actor),
    scopes,
    input,
  };
}

export function commandEnvelope(
  useCaseId: string,
  actor: PortableActorEnvelope,
  commandId: string,
  scopes: PortableResourceReference[],
  expected: PortableExpectedVersion,
  input: Record<string, PortableJsonValue>,
): PortableCommandEnvelope {
  return {
    kind: 'command',
    protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
    commandId: required(commandId, 'commandId'),
    useCaseId,
    actor: actorReference(actor),
    scopes,
    expected,
    input,
  };
}

export function readCommandId(c: Context, body: Record<string, unknown>): string {
  return requiredString(body.commandId ?? c.req.header('Idempotency-Key'), 'commandId');
}

export function commandInput(
  body: Record<string, unknown>,
  omitted: readonly string[] = ['commandId'],
): Record<string, PortableJsonValue> {
  const ignored = new Set(omitted);
  return Object.fromEntries(Object.entries(body).filter(([key]) => !ignored.has(key))) as Record<string, PortableJsonValue>;
}

export function resource(type: string, id: string, revision?: string | number): PortableResourceReference {
  return {
    type: required(type, 'resource type'),
    id: required(id, `${type} id`),
    ...(revision === undefined ? {} : { revision: String(revision) }),
  };
}

export function portableError(
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, PortableJsonValue>,
): PortableErrorEnvelope {
  return {
    kind: 'error',
    protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
    code,
    message,
    retryable,
    ...(details ? { details } : {}),
  };
}

function streamLimits(
  configured: Record<string, number | undefined> | undefined,
  scopeKey: 'maxConnectionsPerSession',
): PortableProtocolStreamLimits {
  return {
    maxConnectionsGlobal: configured?.maxConnectionsGlobal ?? DEFAULT_STREAM_LIMITS.maxConnectionsGlobal,
    maxConnectionsPerPrincipal: configured?.maxConnectionsPerPrincipal ?? DEFAULT_STREAM_LIMITS.maxConnectionsPerPrincipal,
    maxConnectionsPerScope: configured?.[scopeKey] ?? DEFAULT_STREAM_LIMITS.maxConnectionsPerScope,
    maxBufferedFramesPerConnection: configured?.maxBufferedFramesPerConnection ?? DEFAULT_STREAM_LIMITS.maxBufferedFramesPerConnection,
  };
}

function optionalPositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new RuntimeError('invalid_request', `${field} must be a non-empty string`);
  return required(value, field);
}

function required(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new RuntimeError('invalid_request', `${field} must be non-empty`);
  return normalized;
}

function canonicalOrigin(value: string): string {
  const url = new URL(value);
  if (url.origin === 'null' || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('canonicalOrigin must be an absolute URL origin');
  }
  return url.origin;
}

function positiveInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${field} must be a positive integer`);
}

function requestTooLarge(c: Context, maxBodyBytes: number): Response {
  return c.json({
    error: portableError('request_too_large', `Request body exceeds the ${maxBodyBytes} byte limit`, false, {
      maxBodyBytes,
    }),
  }, 413);
}

async function requestBodyExceedsLimit(request: Request, maxBodyBytes: number): Promise<boolean> {
  const body = request.clone().body;
  if (!body) return false;
  const reader = body.getReader();
  let bytes = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) return false;
    bytes += chunk.value.byteLength;
    if (bytes <= maxBodyBytes) continue;
    void reader.cancel(new Error('Cortx request body limit exceeded')).catch(() => undefined);
    return true;
  }
}
