import {
  ADMIN_SCHEMA_VERSION,
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorEnvelope,
  type PortableAgentPresetSelection,
  type PortableUnavailableAgentPreset,
  type PortableAdminInventoryItem,
  type PortableAdminScope,
  type PortableJsonValue,
} from '@cortx-ai/sdk';
import type {
  AdminCatalogProjection,
  InstalledAgentPlugin,
  RuntimeApprovalMode,
  PluginConnectionInfo,
} from '@cortx-ai/runtime';
import { isSensitiveAdminFieldName, projectAgentPlugin } from '@cortx-ai/runtime';
import type { PluginAdminGrant } from '@synax-ai/sdk';

export interface ServerAdminCatalogModel {
  id: string;
  name: string;
  contextWindowTokens?: number;
  reasoningEfforts?: Array<{ value: string; label: string }>;
}

export interface ServerAdminCatalogAgentPreset {
  templateId: string;
  name: string;
  description: string;
  revision: number;
  scope: { kind: 'global' } | { kind: 'project'; projectId: string };
  agentPreset?: PortableAgentPresetSelection;
  unavailableAgentPreset?: PortableUnavailableAgentPreset;
}

export interface ServerAdminPermissionProjection {
  principalId: string;
  actorKind: PortableActorEnvelope['kind'];
  executionProfile: PortableActorEnvelope['executionProfile'];
  capabilities: string[];
  allowedWorkspaceRoots?: string[];
  allowedContributions?: string[];
  allowedToolProfiles?: string[];
  pluginGrants?: PluginAdminGrant[];
  approvalMode?: RuntimeApprovalMode;
}

export interface ServerAdminCatalogProjectionOptions {
  profileId: string;
  canonicalOrigin: string;
  listModels(): ServerAdminCatalogModel[] | Promise<ServerAdminCatalogModel[]>;
  listAgentPlugins(actor: PortableActorEnvelope): Promise<InstalledAgentPlugin[]>;
  listAgentPresets(scope: PortableAdminScope, actor: PortableActorEnvelope): Promise<ServerAdminCatalogAgentPreset[]>;
  permissionFor(actor: PortableActorEnvelope): ServerAdminPermissionProjection;
  listPluginConnections?(actor: PortableActorEnvelope): Promise<PluginConnectionInfo[]>;
}

export function createServerAdminCatalogProjection(
  options: ServerAdminCatalogProjectionOptions,
): AdminCatalogProjection {
  return {
    async list(scope, actor) {
      const [models, plugins, agentPresets, connections] = await Promise.all([
        options.listModels(),
        options.listAgentPlugins(actor),
        options.listAgentPresets(scope, actor),
        options.listPluginConnections?.(actor) ?? Promise.resolve([]),
      ]);
      return [
        ...models.map((model) => modelItem(options.profileId, model)),
        ...plugins.flatMap((plugin) => pluginItems(options.profileId, plugin, connections)),
        ...agentPresets.map((preset) => agentPresetItem(options.profileId, preset)),
        permissionItem(options.profileId, options.permissionFor(actor)),
        serverProfileItem(options.profileId, options.canonicalOrigin),
      ];
    },
  };
}

function modelItem(profileId: string, model: ServerAdminCatalogModel): PortableAdminInventoryItem {
  return catalogItem(profileId, {
    kind: 'model',
    id: model.id,
    name: model.name,
    effectiveConfiguration: compact({
      modelId: model.id,
      contextWindowTokens: model.contextWindowTokens,
      reasoningEfforts: model.reasoningEfforts,
      management: 'authoritative-catalog',
    }),
  });
}

function pluginItems(profileId: string, entry: InstalledAgentPlugin, connections: PluginConnectionInfo[]): PortableAdminInventoryItem[] {
  const plugin = projectAgentPlugin(entry);
  const installed = catalogItem(profileId, {
    kind: 'agent-plugin',
    id: plugin.id,
    name: plugin.name,
    effectiveConfiguration: compact({
      version: plugin.version,
      description: plugin.description,
      source: plugin.source,
      fingerprint: plugin.fingerprint,
      enabled: plugin.enabled,
      selection: plugin.selection,
      trusted: plugin.trusted,
      installedAt: plugin.installedAt,
      status: plugin.status,
      format: plugin.format,
      resources: plugin.resources,
      diagnostics: plugin.diagnostics,
      management: 'authoritative-catalog',
    }),
  });
  installed.enabled = plugin.enabled !== false;
  if (plugin.status === 'unavailable') {
    installed.enabled = false;
    installed.health = { status: 'unhealthy', message: 'Plugin source is unavailable' };
    installed.validation = { status: 'invalid', issues: plugin.diagnostics };
  }
  return [installed, ...plugin.resources.map((resource) => {
    const item = catalogItem(profileId, {
    kind: resource.kind,
    id: `${plugin.id}/${resource.id}`,
    name: resource.name,
    effectiveConfiguration: compact({
      plugin: plugin.id,
      resourceId: resource.id,
      description: resource.description,
      management: 'authoritative-catalog',
    }),
    });
    if (resource.kind === 'mcp') {
      const current = connections.filter(connection => connection.installId === plugin.id && connection.resourceId === resource.id);
      item.health = { status: current.some(connection => connection.status === 'ready') ? 'healthy' : current.some(connection => connection.status === 'failed') ? 'unhealthy' : 'unknown' };
      item.effectiveConfiguration = { ...item.effectiveConfiguration, activeConnections: current.filter(connection => connection.status === 'ready').length };
    }
    return item;
  })];
}

function agentPresetItem(profileId: string, preset: ServerAdminCatalogAgentPreset): PortableAdminInventoryItem {
  const item = catalogItem(profileId, {
    kind: 'agent-preset',
    id: preset.templateId,
    name: preset.name,
    revision: preset.revision,
    scope: preset.scope.kind === 'global'
      ? { type: 'global' }
      : { type: 'project', projectId: preset.scope.projectId },
    source: preset.scope.kind === 'project' ? 'project' : 'server',
    effectiveConfiguration: compact({
      templateId: preset.templateId,
      description: preset.description,
      presetId: preset.agentPreset?.presetId,
      agent: preset.agentPreset?.agent,
      overrides: preset.agentPreset ? redactSecretFields(preset.agentPreset.overrides) : undefined,
      unavailableAgentPreset: preset.unavailableAgentPreset ? {
        reason: preset.unavailableAgentPreset.reason,
        original: redactSecretFields(preset.unavailableAgentPreset.original),
      } : undefined,
      management: 'authoritative-catalog',
    }),
  });
  if (preset.unavailableAgentPreset) {
    item.enabled = false;
    item.health = { status: 'unhealthy', message: 'Legacy Agent preset is unavailable; select a Plugin Agent explicitly' };
    item.validation = { status: 'invalid', issues: [{ code: 'legacy-agent-spec', message: item.health.message! }] };
  }
  return item;
}

function permissionItem(profileId: string, permission: ServerAdminPermissionProjection): PortableAdminInventoryItem {
  const capabilities = [...new Set(permission.capabilities)].sort();
  return catalogItem(profileId, {
    kind: 'permission',
    id: permission.principalId,
    name: permission.principalId,
    effectiveConfiguration: compact({
      actorKind: permission.actorKind,
      executionProfile: permission.executionProfile,
      allowedWorkspaceRoots: permission.allowedWorkspaceRoots,
      allowedContributions: permission.allowedContributions,
      allowedToolProfiles: permission.allowedToolProfiles,
      pluginGrants: permission.pluginGrants,
      approvalMode: permission.approvalMode,
      management: 'authoritative-catalog',
    }),
    authority: { requested: capabilities, effective: capabilities, expansionRequiresApproval: false },
  });
}

function serverProfileItem(profileId: string, canonicalOrigin: string): PortableAdminInventoryItem {
  return catalogItem(profileId, {
    kind: 'server-profile',
    id: profileId,
    name: profileId,
    effectiveConfiguration: {
      canonicalOrigin,
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      diagnosticsEndpoint: '/admin/diagnostics',
      management: 'authoritative-catalog',
    },
  });
}

function catalogItem(
  profileId: string,
  input: Pick<PortableAdminInventoryItem, 'kind' | 'id' | 'name' | 'effectiveConfiguration'> &
    Partial<Pick<PortableAdminInventoryItem, 'revision' | 'scope' | 'source' | 'authority'>>,
): PortableAdminInventoryItem {
  return {
    schemaVersion: ADMIN_SCHEMA_VERSION,
    kind: input.kind,
    id: input.id,
    name: input.name,
    profileId,
    scope: input.scope ?? { type: 'global' },
    revision: input.revision ?? 1,
    source: input.source ?? 'server',
    enabled: true,
    configured: true,
    effectiveConfiguration: input.effectiveConfiguration,
    validation: { status: 'valid', issues: [] },
    health: { status: 'healthy' },
    authority: input.authority,
    integrity: { pinned: false, auditedBuiltIn: false, execution: 'not-executable' },
  };
}

function compact(value: Record<string, unknown>): Record<string, PortableJsonValue> {
  const result: Record<string, PortableJsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    const portable = toPortable(entry);
    if (portable !== undefined) result[key] = portable;
  }
  return result;
}

function toPortable(value: unknown): PortableJsonValue | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const items = value.map(toPortable).filter((entry): entry is PortableJsonValue => entry !== undefined);
    return items;
  }
  if (!value || typeof value !== 'object') return undefined;
  return compact(value as Record<string, unknown>);
}

function redactSecretFields(value: Record<string, PortableJsonValue>): Record<string, PortableJsonValue> {
  const result: Record<string, PortableJsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isSensitiveAdminFieldName(key)) {
      continue;
    } else if (Array.isArray(entry)) {
      result[key] = entry.map((item) => item && typeof item === 'object' && !Array.isArray(item)
        ? redactSecretFields(item)
        : item);
    } else if (entry && typeof entry === 'object') {
      result[key] = redactSecretFields(entry);
    } else {
      result[key] = entry;
    }
  }
  return result;
}
