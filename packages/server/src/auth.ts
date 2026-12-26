import type { Context, Next } from 'hono';
import { createMiddleware } from 'hono/factory';
import { randomBytes } from 'node:crypto';
import {
  parseCortxContributionReference,
  type CortxContributionConfig,
  type PortableActorKind,
  type PortableDelegationHop,
  type PortableExecutionProfile,
} from '@cortx-ai/sdk';
import type { PluginAdminGrant } from '@synax-ai/sdk';
import type {
  RuntimeApprovalMode,
  RuntimeDefaultCapabilities,
} from '@cortx-ai/runtime';

export interface ServerAuthKey {
  id?: string;
  key: string;
  admin?: boolean;
  allowedWorkspaceRoots?: string[];
  allowedContributions?: string[];
  allowedToolProfiles?: string[];
  capabilities?: RuntimeDefaultCapabilities;
  approvalMode?: RuntimeApprovalMode;
  pluginGrants?: PluginAdminGrant[];
  /** Trusted actor identity bound to this credential; never accepted from request headers. */
  actorId?: string;
  actorKind?: PortableActorKind;
  /** Trusted delegation provenance bound to this credential. */
  delegationChain?: PortableDelegationHop[];
  actionCapabilities?: string[];
  executionProfile?: PortableExecutionProfile;
}

export interface ServerAuthConfig {
  apiKey: string;
  apiKeys?: ServerAuthKey[];
}

export interface AuthMiddlewareOptions {
  errorResponse?(c: Context, error: unknown, status: 400 | 401): Response | Promise<Response>;
  allowUnauthenticated?(c: Context): boolean;
}

export interface AuthPrincipal {
  id: string;
  isAdmin: boolean;
  allowedWorkspaceRoots?: string[];
  allowedContributions?: string[];
  allowedToolProfiles?: string[];
  capabilities?: RuntimeDefaultCapabilities;
  approvalMode?: RuntimeApprovalMode;
  pluginGrants: PluginAdminGrant[];
  actorId?: string;
  actorKind?: PortableActorKind;
  delegationChain?: PortableDelegationHop[];
  actionCapabilities?: string[];
  executionProfile?: PortableExecutionProfile;
}

const AUTH_PRINCIPAL_KEY = 'cortxAuthPrincipal';
const BUNDLED_DEVELOPMENT_KEY = 'cortx-dev-key';
const ALL_PLUGIN_GRANTS: PluginAdminGrant[] = ['plugins.inspect', 'plugins.observe', 'plugins.manage'];
const CREDENTIAL_QUERY_FIELDS = new Set([
  'token',
  'credential',
  'authorization',
  'key',
  'api-key',
  'api_key',
  'apikey',
  'access-token',
  'access_token',
]);

export function resolveStartupApiKey(options: {
  host: string;
  configuredApiKey?: string;
  hasAdditionalKeys?: boolean;
  generate?: () => string;
}): string {
  const configured = options.configuredApiKey?.trim();
  if (configured && configured !== BUNDLED_DEVELOPMENT_KEY) return configured;
  if (!isLoopbackHost(options.host) && !options.hasAdditionalKeys) {
    throw new Error('Non-loopback Cortx startup requires an explicit API key');
  }
  return (options.generate ?? (() => randomBytes(32).toString('base64url')))();
}

function normalizeAuthConfig(config: string | ServerAuthConfig): Array<ServerAuthKey & { id: string; admin: boolean }> {
  const base = typeof config === 'string' ? { apiKey: config } : config;
  const entries: ServerAuthKey[] = [
    { id: 'default', key: base.apiKey, admin: true, pluginGrants: ALL_PLUGIN_GRANTS },
    ...(base.apiKeys ?? []),
  ];
  const keys = new Map<string, ServerAuthKey & { id: string; admin: boolean }>();

  for (const [index, entry] of entries.entries()) {
    const key = entry.key.trim();
    if (!key) continue;
    if (key === BUNDLED_DEVELOPMENT_KEY) {
      throw new Error('The bundled Cortx development key is not allowed');
    }
    validateCanonicalList(entry.allowedContributions, 'allowedContributions');
    validateCanonicalList(entry.allowedToolProfiles, 'allowedToolProfiles');
    validateActorIdentity(entry);
    keys.set(key, {
      ...entry,
      key,
      id: entry.id ?? `key-${index}`,
      admin: entry.admin === true,
    });
  }
  return [...keys.values()];
}

function principalFor(entry: ServerAuthKey & { id: string; admin: boolean }): AuthPrincipal {
  return {
    id: entry.id,
    isAdmin: entry.admin,
    allowedWorkspaceRoots: clone(entry.allowedWorkspaceRoots),
    allowedContributions: clone(entry.allowedContributions),
    allowedToolProfiles: clone(entry.allowedToolProfiles),
    capabilities: entry.capabilities ? { ...entry.capabilities } : undefined,
    approvalMode: entry.approvalMode,
    pluginGrants: entry.admin ? [...ALL_PLUGIN_GRANTS] : [...(entry.pluginGrants ?? [])],
    actorId: entry.actorId?.trim(),
    actorKind: entry.actorKind,
    delegationChain: cloneDelegationChain(entry.delegationChain),
    actionCapabilities: clone(entry.actionCapabilities),
    executionProfile: entry.executionProfile,
  };
}

function setAuthPrincipal(c: Context, principal: AuthPrincipal): void {
  c.set(AUTH_PRINCIPAL_KEY, principal);
}

export function getAuthPrincipal(c: Context): AuthPrincipal | undefined {
  return c.get(AUTH_PRINCIPAL_KEY) as AuthPrincipal | undefined;
}

export function extractApiKey(c: Context): string | null {
  const match = c.req.header('Authorization')?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function rejectCredentialQuery(rawUrl: string): void {
  const url = new URL(rawUrl);
  for (const key of url.searchParams.keys()) {
    if (CREDENTIAL_QUERY_FIELDS.has(key.toLowerCase())) {
      throw Object.assign(new Error('Credentials are forbidden in URLs'), { code: 'invalid_request' });
    }
  }
}

export function configuredAuthPrincipals(config: ServerAuthConfig): AuthPrincipal[] {
  return normalizeAuthConfig(config).map(principalFor);
}

export function createAuthMiddleware(config: string | ServerAuthConfig, options: AuthMiddlewareOptions = {}) {
  const apiKeys = normalizeAuthConfig(config);
  return createMiddleware(async (c: Context, next: Next) => {
    try {
      rejectCredentialQuery(c.req.url);
    } catch (error) {
      if (options.errorResponse) return options.errorResponse(c, error, 400);
      return c.json(
        { error: error instanceof Error ? error.message : String(error) },
        400 as import('hono/utils/http-status').ContentfulStatusCode,
      );
    }
    if (c.req.path === '/health') return next();
    if (options.allowUnauthenticated?.(c)) return next();

    const providedKey = extractApiKey(c);
    const matched = providedKey
      ? apiKeys.find((entry) => constantTimeEqual(entry.key, providedKey))
      : undefined;
    if (!matched) {
      const error = Object.assign(new Error('Unauthorized'), { code: 'transport_security' });
      if (options.errorResponse) return options.errorResponse(c, error, 401);
      return c.json({ error: 'Unauthorized' }, 401 as import('hono/utils/http-status').ContentfulStatusCode);
    }
    setAuthPrincipal(c, principalFor(matched));
    return next();
  });
}

export function principalContributionConfigs(
  contributions: readonly CortxContributionConfig[],
  principal: AuthPrincipal | undefined,
): CortxContributionConfig[] {
  if (!principal?.allowedContributions) return contributions.map((entry) => ({ ...entry }));
  const allowed = new Set(principal.allowedContributions);
  return contributions.filter((entry) => allowed.has(entry.use)).map((entry) => ({ ...entry }));
}

function validateCanonicalList(values: string[] | undefined, field: string): void {
  for (const value of values ?? []) {
    try {
      parseCortxContributionReference(value);
    } catch {
      throw new Error(`${field} must contain canonical contribution references: ${value}`);
    }
  }
}

function validateActorIdentity(entry: ServerAuthKey): void {
  if (entry.actorId !== undefined && !entry.actorId.trim()) throw new Error('actorId must be non-empty');
  for (const [index, hop] of (entry.delegationChain ?? []).entries()) {
    if (!hop || typeof hop !== 'object' || typeof hop.actorId !== 'string' || !hop.actorId.trim()) {
      throw new Error(`delegationChain[${index}].actorId must be non-empty`);
    }
    if (!Array.isArray(hop.capabilities) || hop.capabilities.some((capability) => typeof capability !== 'string')) {
      throw new Error(`delegationChain[${index}].capabilities must be strings`);
    }
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  const max = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let index = 0; index < max; index++) {
    diff |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return diff === 0;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '::1' || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

function clone(values: string[] | undefined): string[] | undefined {
  return values ? [...values] : undefined;
}

function cloneDelegationChain(value: PortableDelegationHop[] | undefined): PortableDelegationHop[] | undefined {
  return value?.map((hop) => ({
    actorId: hop.actorId.trim(),
    kind: hop.kind,
    capabilities: [...hop.capabilities],
  }));
}
