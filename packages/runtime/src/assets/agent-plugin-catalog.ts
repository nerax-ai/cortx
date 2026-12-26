import type { AgentCatalogEntry, AgentPluginCatalogEntry } from '@cortx-ai/sdk';
import type { InstalledAgentPlugin } from './agent-plugin-registry.js';

export function projectAgentPlugin(entry: InstalledAgentPlugin): AgentPluginCatalogEntry {
  return {
    id: entry.id, name: entry.name, version: entry.version, description: entry.description,
    source: entry.source?.kind === 'git' ? { ...entry.source } : { kind: 'local' },
    installedAt: entry.installedAt, creatorPrincipalId: entry.creatorPrincipalId,
    fingerprint: entry.fingerprint, enabled: entry.enabled !== false, selection: entry.selection,
    trusted: entry.status === 'available' && !!entry.trust && entry.trust.fingerprint === entry.fingerprint,
    status: entry.status,
    format: entry.status === 'available' ? entry.plugin.format : undefined,
    resources: entry.status === 'available' ? entry.plugin.resources.map((resource) => ({
      id: resource.id, kind: resource.kind, name: resource.name,
      ...('description' in resource ? { description: resource.description } : {}),
    })) : [],
    diagnostics: entry.status === 'available' ? structuredClone(entry.plugin.diagnostics) : [{ ...entry.diagnostic }],
  };
}

export function listPluginAgents(entries: InstalledAgentPlugin[]): AgentCatalogEntry[] {
  return entries.flatMap((entry) => entry.status === 'available' && entry.enabled !== false
    ? entry.plugin.resources.filter((resource) => resource.kind === 'agent').filter((resource) => !entry.selection || entry.selection.includes(resource.id)).map((agent) => ({
        plugin: entry.id, id: agent.id, name: agent.name, description: agent.description, model: agent.model,
      }))
    : []);
}
