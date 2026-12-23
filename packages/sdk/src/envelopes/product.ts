import type { PortableJsonValue } from './common.js';
import type { PortableChildSessionWork } from '../agents.js';
import type { AgentCatalogEntry } from '../agent-plugins.js';

export const PRODUCT_DOMAIN_SCHEMA_VERSION = 2 as const;

export type PortableProductState = 'active' | 'archived' | 'trashed';

export interface PortableProjectWorkspace {
  canonicalPath: string;
  trusted: true;
}

export interface PortableProject {
  schemaVersion: typeof PRODUCT_DOMAIN_SCHEMA_VERSION;
  projectId: string;
  profileId: string;
  runtimeDomainId: string;
  ownerPrincipalId: string;
  title: string;
  workspace: PortableProjectWorkspace;
  defaults: Record<string, PortableJsonValue>;
  pinned: boolean;
  state: PortableProductState;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface PortableSessionLineage {
  parentSessionId?: string;
  duplicatedFromSessionId?: string;
  forkedFromSessionId?: string;
}

export interface PortableAgentPresetSelection {
  presetId: string;
  /** Installed Plugin source identity and its Agent resource; not executable declarations or a trust grant. */
  agent: Pick<AgentCatalogEntry, 'plugin' | 'id'>;
  overrides: Record<string, PortableJsonValue>;
}

/** Read-only historical data. Never an execution or authorization input. */
export interface PortableUnavailableAgentPreset {
  reason: 'legacy-agent-spec';
  original: Record<string, PortableJsonValue>;
}

export interface PortableSessionEffectiveConfiguration {
  projectDefaults?: Record<string, PortableJsonValue>;
  sessionOverrides?: Record<string, PortableJsonValue>;
  agentPreset?: PortableAgentPresetSelection;
  unavailableAgentPreset?: PortableUnavailableAgentPreset;
}

/**
 * Product-owned metadata for one Runtime Session.
 *
 * `sessionId` is the only identity. This record is an index entry under a
 * Project, not a second conversation aggregate and never owns child Sessions.
 */
export interface PortableProjectSession {
  schemaVersion: typeof PRODUCT_DOMAIN_SCHEMA_VERSION;
  sessionId: string;
  projectId: string;
  profileId: string;
  ownerPrincipalId: string;
  title: string;
  state: PortableProductState;
  pinned: boolean;
  revision: number;
  createdAt: number;
  updatedAt: number;
  lineage: PortableSessionLineage;
  effectiveConfiguration: PortableSessionEffectiveConfiguration;
  childWork?: PortableChildSessionWork;
}
