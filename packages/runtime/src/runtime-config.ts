import type { LanguageClient } from '@synax-ai/core';
import { parseCortxContributionReference, type CortxContributionConfig } from '@cortx-ai/sdk';
import { RuntimeError } from './errors.js';
import type { RuntimeApprovalMode } from './session.js';

export function normalizeResponseFormat(value: unknown): import('@synax-ai/sdk').LanguageResponseFormat | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RuntimeError('invalid_request', 'Invalid responseFormat');
  const format = value as Record<string, unknown>;
  if (!['text', 'json-object', 'json-schema'].includes(format.type as string) ||
      (format.type === 'json-schema' && (!format.schema || typeof format.schema !== 'object' || Array.isArray(format.schema))) ||
      (format.name !== undefined && typeof format.name !== 'string') ||
      (format.description !== undefined && typeof format.description !== 'string') ||
      (format.strict !== undefined && typeof format.strict !== 'boolean')) {
    throw new RuntimeError('invalid_request', 'Invalid responseFormat');
  }
  try { return structuredClone(format) as unknown as import('@synax-ai/sdk').LanguageResponseFormat; }
  catch { throw new RuntimeError('invalid_request', 'responseFormat must contain serializable data'); }
}

export function normalizeCommandId(commandId: string | undefined): string | undefined {
  if (commandId === undefined) return undefined;
  if (!commandId.trim() || commandId.length > 256) {
    throw new RuntimeError('invalid_request', 'commandId must be a non-empty string of at most 256 characters');
  }
  return commandId;
}

export function parseApprovalMode(value: unknown, fallback: RuntimeApprovalMode): RuntimeApprovalMode {
  if (value === undefined) return fallback;
  if (value === 'deny' || value === 'interactive' || value === 'full-access') return value;
  throw new RuntimeError('invalid_request', 'approvalMode must be one of: deny, interactive, full-access', {
    approvalMode: value,
  });
}

export function parseOptionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value;
  throw new RuntimeError('invalid_request', `${field} must be an array of strings`, { [field]: value });
}

export function parseOptionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  throw new RuntimeError('invalid_request', `${field} must be a positive number`, { [field]: value });
}

export function normalizeContributionConfigs(value: readonly CortxContributionConfig[]): CortxContributionConfig[] {
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || typeof entry.use !== 'string') {
      throw new RuntimeError('invalid_request', `contributions[${index}].use must be canonical`);
    }
    const use = parseCortxContributionReference(entry.use).canonicalId;
    if (
      entry.options !== undefined &&
      (!entry.options || typeof entry.options !== 'object' || Array.isArray(entry.options))
    ) {
      throw new RuntimeError('invalid_request', `contributions[${index}].options must be an object`);
    }
    return { use, ...(entry.options === undefined ? {} : { options: structuredClone(entry.options) }) };
  });
}

export function normalizeModelId(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value === 'string' && value.trim()) return value.trim();
  throw new RuntimeError('invalid_request', 'model must be a non-empty string', { model: value });
}

export function normalizeReasoningEffort(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function readModelLimit(value: unknown): number | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const limits = record.limits;
  if (limits && typeof limits === 'object') {
    const context = readPositiveNumber((limits as Record<string, unknown>).context);
    if (context !== undefined) return context;
  }
  const metadata = record.metadata;
  if (metadata && typeof metadata === 'object') {
    const limitsFromMetadata = readModelLimit({ limits: (metadata as Record<string, unknown>).limits });
    if (limitsFromMetadata !== undefined) return limitsFromMetadata;
  }
  const nestedModel = record.model;
  if (nestedModel && typeof nestedModel === 'object') {
    const nestedLimit = readModelLimit(nestedModel);
    if (nestedLimit !== undefined) return nestedLimit;
  }
  return undefined;
}

export function resolveLanguageModelContextWindow(
  language: LanguageClient,
  model: string,
  extraCandidates: unknown[] = [],
): number | undefined {
  const source = language as unknown as {
    listModels?: () => unknown[];
    listModelCatalog?: () => unknown[];
    getModel?: (model: string) => unknown;
    models?: unknown[];
    modelCatalog?: unknown[];
  };
  let direct: unknown;
  try {
    direct = source.getModel?.(model);
  } catch {
    direct = undefined;
  }
  const directLimit = readModelLimit(direct);
  if (directLimit !== undefined) return directLimit;
  const list = (fn: (() => unknown[]) | undefined): unknown[] => {
    if (typeof fn !== 'function') return [];
    try {
      return fn();
    } catch {
      return [];
    }
  };
  const candidates = [
    ...extraCandidates,
    ...list(source.listModels?.bind(source)),
    ...list(source.listModelCatalog?.bind(source)),
    ...(Array.isArray(source.models) ? source.models : []),
    ...(Array.isArray(source.modelCatalog) ? source.modelCatalog : []),
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const record = candidate as Record<string, unknown>;
    if (record.id !== model && record.name !== model) continue;
    const limit = readModelLimit(record);
    if (limit !== undefined) return limit;
  }
  return undefined;
}
