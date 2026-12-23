/** Public resource catalog. Executable declarations, prompt bodies and credentials stay on the host. */
export interface AgentPluginCatalogEntry {
  id: string;
  name: string;
  version?: string;
  description?: string;
  source?: { kind: 'local' | 'git'; url?: string; revision?: string; commit?: string };
  fingerprint?: string;
  enabled?: boolean;
  selection?: string[];
  trusted?: boolean;
  installedAt: number;
  creatorPrincipalId?: string;
  status: 'available' | 'unavailable';
  format?: 'portable' | 'codex' | 'claude';
  resources: Array<{ id: string; kind: 'skill' | 'command' | 'agent' | 'hook' | 'mcp'; name: string; description?: string }>;
  diagnostics: Array<{ code: string; message: string; path?: string; field?: string }>;
}

export interface AgentCatalogEntry {
  plugin: string;
  id: string;
  name: string;
  description?: string;
  model?: string;
}

export interface AgentPluginChange {
  enabled?: boolean;
  /** null selects all resources; [] selects none. */
  selection?: string[] | null;
  trust?: { fingerprint: string; granted: boolean };
}
export type AgentPluginSourceRequest =
  | { path: string; git?: never }
  | { git: { url: string; revision?: string }; path?: never };
export type AgentPluginInstallRequest = AgentPluginSourceRequest & { id?: string };
/** Empty body refreshes the authorized current source. */
export type AgentPluginUpdateRequest = AgentPluginSourceRequest | { path?: never; git?: never };
