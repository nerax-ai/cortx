import { isAbsolute } from 'node:path';
import type {
  PortableActionDescriptor,
  PortableActorEnvelope,
  PortableCommandEnvelope,
  PortableEffectFact,
  PortableEgressPolicy,
  PortableJsonValue,
} from '@cortx-ai/sdk';
import {
  ACTION_CAPABILITIES,
  ActionAdmissionBoundary,
  createActor,
  isRuntimeError,
  listInstalledAgentPlugins,
  RuntimeError,
  type InstalledAgentPlugin,
  type ActionAdmissionDecision,
} from '@cortx-ai/runtime';
import type { AuthPrincipal } from './auth.js';

export interface ServerAuthorizationRequest<TInput extends PortableJsonValue = PortableJsonValue> {
  descriptor: PortableActionDescriptor;
  command: PortableCommandEnvelope<TInput>;
  requestedEffects?: PortableEffectFact[];
  requestedEgress?: PortableEgressPolicy;
  unattended?: boolean;
}

export interface ServerAuthorizationResult {
  actor: PortableActorEnvelope;
  decision: ActionAdmissionDecision;
}

export interface ServerAuthorizationMiddleware {
  authorize<TInput extends PortableJsonValue>(
    principal: AuthPrincipal,
    request: ServerAuthorizationRequest<TInput>,
  ): ServerAuthorizationResult;
}

export class SharedServerAuthorizationMiddleware implements ServerAuthorizationMiddleware {
  readonly #admission: ActionAdmissionBoundary;

  constructor(admission = new ActionAdmissionBoundary()) {
    this.#admission = admission;
  }

  authorize<TInput extends PortableJsonValue>(
    principal: AuthPrincipal,
    request: ServerAuthorizationRequest<TInput>,
  ): ServerAuthorizationResult {
    const actor = actorFromAuthPrincipal(principal);
    return {
      actor,
      decision: this.#admission.admit({
        actor,
        descriptor: request.descriptor,
        command: request.command,
        requestedEffects: request.requestedEffects,
        requestedEgress: request.requestedEgress,
        unattended: request.unattended,
      }),
    };
  }
}

export function actorFromAuthPrincipal(principal: AuthPrincipal): PortableActorEnvelope {
  const capabilities = new Set(principal.actionCapabilities ?? []);
  if (principal.isAdmin) {
    capabilities.add(ACTION_CAPABILITIES.serverAdmin);
    capabilities.add(ACTION_CAPABILITIES.workspaceRead);
    capabilities.add(ACTION_CAPABILITIES.workspaceWrite);
    capabilities.add(ACTION_CAPABILITIES.secretSubmit);
    capabilities.add(ACTION_CAPABILITIES.secretUse);
    capabilities.add(ACTION_CAPABILITIES.permissionManage);
    capabilities.add(ACTION_CAPABILITIES.trustManage);
    capabilities.add(ACTION_CAPABILITIES.humanApprove);
  }
  if (principal.pluginGrants.includes('plugins.manage')) capabilities.add(ACTION_CAPABILITIES.pluginManage);
  const actor = createActor({
    actorId: principal.actorId ?? `auth:${principal.id}`,
    kind: principal.actorKind ?? 'human',
    principalId: principal.id,
    authenticated: true,
    capabilities: [...capabilities],
    executionProfile: principal.executionProfile,
  });
  return {
    ...actor,
    delegationChain: principal.delegationChain?.map((hop) => ({
      ...hop,
      capabilities: [...hop.capabilities],
    })) ?? [],
  };
}

function isPathLikeReference(reference: string): boolean {
  return isAbsolute(reference) || reference.startsWith('.') || reference.includes('/') || reference.includes('\\');
}

export function assertAgentPluginOwner(principal: AuthPrincipal | undefined, plugin: InstalledAgentPlugin): void {
  if (principal?.isAdmin) return;
  if (plugin.creatorPrincipalId && plugin.creatorPrincipalId === principal?.id) return;
  throw new RuntimeError('permission_denied', 'Plugin is outside the current principal ownership scope', {
    pluginId: plugin.id,
    principal: principal?.id,
  });
}

export async function listAuthorizedAgentPlugins(
  registryPath: string,
  principal: AuthPrincipal | undefined,
): Promise<InstalledAgentPlugin[]> {
  const visible: InstalledAgentPlugin[] = [];
  for (const plugin of await listInstalledAgentPlugins(registryPath)) {
    try {
      assertAgentPluginOwner(principal, plugin);
      visible.push(plugin);
    } catch (error) {
      if (isRuntimeError(error) && (error.kind === 'permission_denied' || error.kind === 'invalid_workspace')) continue;
      throw error;
    }
  }
  return visible;
}

export async function authorizeAgentPluginReferences(
  registryPath: string,
  principal: AuthPrincipal | undefined,
  plugins: string[] | undefined,
): Promise<string[]> {
  const installed = plugins?.length ? await listInstalledAgentPlugins(registryPath) : [];
  const normalizedPlugins: string[] = [];
  for (const reference of plugins ?? []) {
    if (isPathLikeReference(reference)) {
      throw new RuntimeError('invalid_request', 'Managed sessions require an installed Plugin ID, not a source path');
    }
    const exact = installed.find((candidate) => candidate.id === reference);
    const matches = exact ? [exact] : installed.filter((candidate) => candidate.name === reference);
    if (matches.length !== 1) throw new RuntimeError('invalid_request', 'Plugin reference is missing or ambiguous; use an installation ID');
    const plugin = matches[0];
    assertAgentPluginOwner(principal, plugin);
    if (plugin.status !== 'available') throw new RuntimeError('invalid_request', 'Installed Plugin source is unavailable');
    if (plugin.enabled === false) throw new RuntimeError('invalid_request', 'Installed Plugin is disabled');
    normalizedPlugins.push(plugin.id);
  }
  return normalizedPlugins;
}
