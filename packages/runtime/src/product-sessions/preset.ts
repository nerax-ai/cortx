import type { PortableAgentPresetSelection, PortableJsonValue, PortableProjectSession } from '@cortx-ai/sdk';
import { ProductDomainError } from './errors.js';

/** One current write shape, shared by Product, Template and HTTP inputs. No resource resolution or trust inference. */
export function parseAgentPresetSelection(value: unknown): PortableAgentPresetSelection {
  const record = requireRecord(value);
  if (Object.keys(record).some(key => !['presetId', 'agent', 'overrides'].includes(key))) {
    throw invalid('agentPreset accepts only presetId, agent and overrides; legacy AgentSpec fields are read-only');
  }
  const agent = requireRecord(record.agent);
  if (Object.keys(agent).some(key => !['plugin', 'id'].includes(key))) throw invalid('agentPreset.agent accepts only plugin and id');
  const overrides = record.overrides === undefined ? {} : requireRecord(record.overrides);
  return {
    presetId: requiredText(record.presetId, 'presetId'),
    agent: { plugin: requiredText(agent.plugin, 'agent.plugin'), id: requiredText(agent.id, 'agent.id') },
    overrides: structuredClone(overrides) as Record<string, PortableJsonValue>,
  };
}

/** Recover only a known Product configuration / Template body, never recurse through user metadata or history. */
export function recoverAgentPresetContainer<T>(value: T): T {
  const container = requireRecord(value);
  const { agentPreset, unavailableAgentPreset } = container;
  if (agentPreset !== undefined && unavailableAgentPreset !== undefined) throw invalid('Conflicting persisted Agent presets');
  if (unavailableAgentPreset !== undefined) {
    const unavailable = requireRecord(unavailableAgentPreset);
    if (unavailable.reason !== 'legacy-agent-spec') throw invalid('Unsupported persisted Agent preset diagnostic');
    validateLegacyPreset(unavailable.original);
    return value;
  }
  if (agentPreset === undefined) return value;
  const preset = requireRecord(agentPreset);
  if ('agentSpecId' in preset || 'agentSpecRevision' in preset) {
    validateLegacyPreset(preset);
    const { agentPreset: _legacy, ...rest } = container;
    return { ...rest, unavailableAgentPreset: { reason: 'legacy-agent-spec', original: structuredClone(preset) } } as T;
  }
  parseAgentPresetSelection(preset);
  return value;
}

/** Read projection for persisted Product records and their immutable aggregate-log payloads. */
export function projectSessionPreset(session: PortableProjectSession): PortableProjectSession {
  return { ...session, effectiveConfiguration: recoverAgentPresetContainer(session.effectiveConfiguration) };
}

function validateLegacyPreset(value: unknown): void {
  const preset = requireRecord(value);
  requiredText(preset.presetId, 'legacy presetId');
  requiredText(preset.agentSpecId, 'legacy agentSpecId');
  if ('agent' in preset || !Number.isSafeInteger(preset.agentSpecRevision) || Number(preset.agentSpecRevision) < 1) {
    throw invalid('Invalid persisted legacy Agent preset');
  }
  requireRecord(preset.overrides);
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Agent preset must contain JSON objects');
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`agentPreset.${field} must be a non-empty string`);
  return value.trim();
}

function invalid(message: string): ProductDomainError { return new ProductDomainError('invalid_request', message); }
