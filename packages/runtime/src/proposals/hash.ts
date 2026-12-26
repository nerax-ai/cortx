import { createHash } from 'node:crypto';
import type { PortableJsonValue } from '@cortx-ai/sdk';
import type { ActionProposalBinding } from './types.js';
import { normalizeEgressPolicy, normalizeDestination } from '../policy/egress.js';

export function hashActionProposal(useCaseId: string, binding: ActionProposalBinding): string {
  const normalized: PortableJsonValue = {
    useCaseId,
    parameters: normalizeJson(binding.parameters),
    effects: [...binding.effects]
      .map(normalizeJson)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    revisions: [...binding.revisions]
      .map(normalizeJson)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    destinations: [...binding.destinations]
      .map(normalizeDestination)
      .sort((left, right) => `${left.kind}:${left.value}`.localeCompare(`${right.kind}:${right.value}`))
      .map(normalizeJson),
    egress: normalizeJson(normalizeEgressPolicy(binding.egress)),
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(normalized)).digest('hex')}`;
}

function normalizeJson(value: unknown): PortableJsonValue {
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, normalizeJson(entry)]),
    );
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Error('Action Proposal values must be finite portable JSON');
}
