import type { PortableActionProposal } from './envelopes/proposal.js';
import type { PortableJsonValue, PortableResourceReference } from './envelopes/common.js';
import type { PortableOperationEnvelope, PortableOperationKindDescriptor } from './envelopes/operation.js';

export const ADMIN_SCHEMA_VERSION = 1 as const;

export const ADMIN_CAPABILITY_KINDS = [
  'provider',
  'model',
  'permission',
  'plugin',
  'skill',
  'agent-plugin',
  'agent',
  'command',
  'hook',
  'agent-preset',
  'mcp',
  'connector',
  'server-profile',
] as const;

export type PortableAdminCapabilityKind = (typeof ADMIN_CAPABILITY_KINDS)[number];
export type PortableAdminHealthStatus = 'unknown' | 'healthy' | 'degraded' | 'unhealthy' | 'disabled';
export type PortableAdminValidationStatus = 'unknown' | 'valid' | 'invalid' | 'attention-required';

export type PortableAdminScope =
  | { type: 'global' }
  | { type: 'project'; projectId: string }
  | { type: 'session'; projectId: string; sessionId: string };

export interface PortableAdminHealth {
  status: PortableAdminHealthStatus;
  checkedAt?: number;
  message?: string;
  recovery?: { action: string; label: string };
}

export interface PortableAdminValidation {
  status: PortableAdminValidationStatus;
  checkedAt?: number;
  issues: Array<{ code: string; message: string; field?: string }>;
}

export interface PortableAdminSecretState {
  configured: boolean;
  redacted: true;
  version?: number;
  updatedAt?: number;
  destination?: string;
}

export interface PortableAdminInventoryItem {
  schemaVersion: typeof ADMIN_SCHEMA_VERSION;
  kind: PortableAdminCapabilityKind;
  id: string;
  name: string;
  profileId: string;
  scope: PortableAdminScope;
  revision: number;
  source: 'built-in' | 'catalog' | 'provider' | 'project' | 'user' | 'server';
  enabled: boolean;
  configured: boolean;
  effectiveConfiguration: Record<string, PortableJsonValue>;
  inheritedFrom?: PortableAdminScope;
  validation: PortableAdminValidation;
  health: PortableAdminHealth;
  operation?: PortableOperationEnvelope;
  secret?: PortableAdminSecretState;
  authority?: { requested: string[]; effective: string[]; expansionRequiresApproval: boolean };
  integrity?: { digest?: string; pinned: boolean; auditedBuiltIn: boolean; execution: 'in-process' | 'restricted-worker' | 'not-executable' };
}

export const ADMIN_SETTINGS_SECTIONS = [
  'general',
  'appearance',
  'language',
  'providers',
  'models',
  'permissions',
  'plugins',
  'skills',
  'agents',
  'projects',
  'shortcuts',
  'usage',
  'diagnostics',
] as const;

export type PortableAdminSettingsSection = (typeof ADMIN_SETTINGS_SECTIONS)[number];

export interface PortableAdminEffectiveSetting {
  section: PortableAdminSettingsSection;
  key: string;
  scope: PortableAdminScope;
  value: PortableJsonValue;
  inherited: boolean;
  inheritedFrom?: PortableAdminScope;
  revision: number;
}

export interface PortableAdminInventory {
  schemaVersion: typeof ADMIN_SCHEMA_VERSION;
  profileId: string;
  canonicalOrigin: string;
  revision: number;
  effectiveScope: PortableAdminScope;
  items: PortableAdminInventoryItem[];
  settings: PortableAdminEffectiveSetting[];
  operations: PortableOperationEnvelope[];
}

export interface PortableAdminServerProfile {
  schemaVersion: typeof ADMIN_SCHEMA_VERSION;
  profileId: string;
  canonicalOrigin: string;
}

export interface PortableAdminDiagnostic {
  id: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  boundedDetails?: Record<string, PortableJsonValue>;
  recovery?: { action: string; label: string };
}

export interface PortableAdminDiagnostics {
  schemaVersion: typeof ADMIN_SCHEMA_VERSION;
  profileId: string;
  generatedAt: number;
  compatibility: { protocolVersion: number; supported: boolean; message: string };
  diagnostics: PortableAdminDiagnostic[];
}

export type PortableAdminCommandAction =
  | 'provider.configure'
  | 'provider.validate'
  | 'provider.secret.rotate'
  | 'provider.secret.revoke'
  | 'capability.upsert'
  | 'capability.enable'
  | 'capability.disable'
  | 'capability.delete'
  | 'plugin.lifecycle'
  | 'setting.set'
  | 'setting.reset';

export interface PortableAdminCommand {
  commandId: string;
  expectedRevision: number;
  action: PortableAdminCommandAction;
  input: Record<string, PortableJsonValue>;
}

export type PortableAdminCommandResult =
  | {
      kind: 'completed';
      inventory: PortableAdminInventory;
      operation: PortableOperationEnvelope;
      resources: PortableResourceReference[];
    }
  | {
      kind: 'proposal';
      inventory: PortableAdminInventory;
      proposal: PortableActionProposal;
    };

export interface PortableAdminActionCatalog {
  schemaVersion: typeof ADMIN_SCHEMA_VERSION;
  actions: Array<{
    useCaseId: string;
    action: PortableAdminCommandAction | 'profile.read' | 'profile.delete' | 'inventory.read' | 'diagnostics.read' | 'operation.read';
    agentClass: 'direct' | 'proposal' | 'human-only';
    approval: 'none' | 'authenticated-human';
    effect: 'read' | 'write' | 'destructive' | 'external';
    egress: 'none' | 'provider' | 'network' | 'plugin-source';
    scopes: Array<'server-profile' | 'project' | 'session'>;
  }>;
  operationKinds: PortableOperationKindDescriptor[];
}
