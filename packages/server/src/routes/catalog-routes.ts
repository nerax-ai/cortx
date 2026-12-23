import type { Context, Hono } from 'hono';
import type { ServerConfig } from '../types.js';
import type { ServerAdminCatalogModel } from '../admin-catalog-projection.js';
import { readOptionalJson, respondJson } from '../http.js';

export interface CatalogRouteHandlers {
  listModels(c: Context): unknown | Promise<unknown>;
  launchAgent(c: Context, body: Record<string, unknown>): unknown | Promise<unknown>;
  listAgents(c: Context): unknown | Promise<unknown>;
  listToolProfiles(c: Context): unknown | Promise<unknown>;
  listAgentPlugins(c: Context): unknown | Promise<unknown>;
  installAgentPlugin(c: Context, body: Record<string, unknown>): unknown | Promise<unknown>;
  manageAgentPlugin(c: Context, body: Record<string, unknown>): unknown | Promise<unknown>;
  updateAgentPlugin(c: Context, body: Record<string, unknown>): unknown | Promise<unknown>;
  uninstallAgentPlugin(c: Context): unknown | Promise<unknown>;
  listWorkspaceDirectories(c: Context): unknown | Promise<unknown>;
}

export const CATALOG_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/models', access: 'authenticated' },
  { method: 'POST', path: '/agents/launch', access: 'authenticated' },
  { method: 'GET', path: '/agents', access: 'authenticated' },
  { method: 'GET', path: '/tool-profiles', access: 'authenticated' },
  { method: 'GET', path: '/agent-plugins', access: 'authenticated' },
  { method: 'POST', path: '/agent-plugins/install', access: 'authenticated' },
  { method: 'PATCH', path: '/agent-plugins/:id', access: 'authenticated' },
  { method: 'POST', path: '/agent-plugins/:id/update', access: 'authenticated' },
  { method: 'DELETE', path: '/agent-plugins/:id', access: 'authenticated' },
  { method: 'GET', path: '/workspaces/directories', access: 'authenticated' },
] as const;

export function mountCatalogRoutes(app: Hono, handlers: CatalogRouteHandlers): void {
  app.get('/models', async (c) => respondJson(c, () => handlers.listModels(c)));
  app.post('/agents/launch', async (c) =>
    respondJson(c, async () => handlers.launchAgent(c, await readOptionalJson(c)), 201));
  app.get('/agents', async (c) => respondJson(c, () => handlers.listAgents(c)));
  app.get('/tool-profiles', async (c) => respondJson(c, () => handlers.listToolProfiles(c)));
  app.get('/agent-plugins', async (c) => respondJson(c, () => handlers.listAgentPlugins(c)));
  app.post('/agent-plugins/install', async (c) =>
    respondJson(c, async () => handlers.installAgentPlugin(c, await readOptionalJson(c)), 201));
  app.patch('/agent-plugins/:id', async (c) => respondJson(c, async () => handlers.manageAgentPlugin(c, await readOptionalJson(c))));
  app.post('/agent-plugins/:id/update', async (c) => respondJson(c, async () => handlers.updateAgentPlugin(c, await readOptionalJson(c))));
  app.delete('/agent-plugins/:id', async (c) => respondJson(c, () => handlers.uninstallAgentPlugin(c)));
  app.get('/workspaces/directories', async (c) => respondJson(c, () => handlers.listWorkspaceDirectories(c)));
}

type WebReasoningEffortOption = NonNullable<ServerAdminCatalogModel['reasoningEfforts']>[number];

const REASONING_EFFORT_LABELS: Record<string, string> = {
  none: 'Off',
  minimal: 'Minimal',
  low: 'Light',
  light: 'Light',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  'extra-high': 'Extra High',
};

const DEFAULT_REASONING_EFFORTS: WebReasoningEffortOption[] = [
  { value: 'low', label: 'Light' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra High' },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function readModelContextWindow(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const limits = value.limits;
  if (isRecord(limits)) {
    const context = readPositiveInteger(limits.context);
    if (context !== undefined) return context;
  }
  const nestedModel = value.model;
  if (isRecord(nestedModel)) {
    const context = readModelContextWindow(nestedModel);
    if (context !== undefined) return context;
  }
  const metadata = value.metadata;
  if (isRecord(metadata)) {
    const context = readModelContextWindow({ limits: metadata.limits });
    if (context !== undefined) return context;
  }
  return undefined;
}

function normalizeReasoningEffortOption(value: unknown): WebReasoningEffortOption | undefined {
  if (typeof value === 'string' && value.trim()) {
    const effort = value.trim();
    return { value: effort, label: REASONING_EFFORT_LABELS[effort] ?? effort };
  }
  if (!isRecord(value)) return undefined;
  const rawValue = value.value ?? value.id ?? value.effort ?? value.name;
  if (typeof rawValue !== 'string' || !rawValue.trim()) return undefined;
  const effort = rawValue.trim();
  const rawLabel = value.label ?? value.name ?? value.title;
  return {
    value: effort,
    label: typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : REASONING_EFFORT_LABELS[effort] ?? effort,
  };
}

function normalizeReasoningEffortOptions(value: unknown): WebReasoningEffortOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const options = value
    .map(normalizeReasoningEffortOption)
    .filter((option): option is WebReasoningEffortOption => option !== undefined);
  const seen = new Set<string>();
  const deduped = options.filter((option) => {
    if (seen.has(option.value)) return false;
    seen.add(option.value);
    return true;
  });
  return deduped.length ? deduped : undefined;
}

function readReasoningEffortOptionsFromRecord(record: Record<string, unknown>): WebReasoningEffortOption[] | undefined {
  const direct =
    normalizeReasoningEffortOptions(record.reasoningEfforts) ??
    normalizeReasoningEffortOptions(record.reasoningEffortOptions) ??
    normalizeReasoningEffortOptions(record.thinkingEfforts) ??
    normalizeReasoningEffortOptions(record.thinkingEffortOptions);
  if (direct) return direct;

  for (const key of ['reasoning', 'thinking']) {
    const nested = record[key];
    if (!isRecord(nested)) continue;
    const nestedOptions =
      normalizeReasoningEffortOptions(nested.efforts) ??
      normalizeReasoningEffortOptions(nested.options) ??
      normalizeReasoningEffortOptions(nested.levels);
    if (nestedOptions) return nestedOptions;
  }

  for (const key of ['metadata', 'options', 'model']) {
    const nested = record[key];
    if (!isRecord(nested)) continue;
    const nestedOptions = readReasoningEffortOptionsFromRecord(nested);
    if (nestedOptions) return nestedOptions;
  }

  return undefined;
}

function modelSupportsReasoning(record: Record<string, unknown>): boolean {
  const capabilities = isRecord(record.capabilities) ? record.capabilities : undefined;
  if (capabilities?.reasoning === true) return true;
  const model = isRecord(record.model) ? record.model : undefined;
  const modelCapabilities = model && isRecord(model.capabilities) ? model.capabilities : undefined;
  if (modelCapabilities?.reasoning === true) return true;
  const metadata = isRecord(record.metadata) ? record.metadata : undefined;
  if (metadata?.reasoning === true || metadata?.thinking === true) return true;
  return Boolean(readReasoningEffortOptionsFromRecord(record));
}

function serializeModelInfo(value: unknown): ServerAdminCatalogModel | undefined {
  if (!isRecord(value)) return undefined;
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : undefined;
  if (!id) return undefined;
  const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim() : id;
  const explicitReasoningEfforts = readReasoningEffortOptionsFromRecord(value);
  const reasoningEfforts = explicitReasoningEfforts ?? (modelSupportsReasoning(value) ? DEFAULT_REASONING_EFFORTS : undefined);
  return {
    id,
    name,
    contextWindowTokens: readModelContextWindow(value),
    reasoningEfforts,
  };
}

function mergeModelInfo(current: ServerAdminCatalogModel | undefined, next: ServerAdminCatalogModel): ServerAdminCatalogModel {
  if (!current) return next;
  return {
    id: current.id,
    name: current.name || next.name,
    contextWindowTokens: current.contextWindowTokens ?? next.contextWindowTokens,
    reasoningEfforts: current.reasoningEfforts ?? next.reasoningEfforts,
  };
}

export function listServerModels(config: Pick<ServerConfig, 'model' | 'contextWindowTokens' | 'models' | 'modelCatalog' | 'getModelCatalog'>): ServerAdminCatalogModel[] {
  const byId = new Map<string, ServerAdminCatalogModel>();
  const candidates = config.getModelCatalog ? config.getModelCatalog() : [...(config.modelCatalog ?? []), ...(config.models ?? [])];
  for (const candidate of candidates) {
    if (isRecord(candidate) && candidate.available === false) continue;
    const info = serializeModelInfo(candidate);
    if (!info) continue;
    byId.set(info.id, mergeModelInfo(byId.get(info.id), info));
  }
  if (!config.getModelCatalog && !byId.has(config.model)) {
    byId.set(config.model, {
      id: config.model,
      name: config.model,
      contextWindowTokens: config.contextWindowTokens,
    });
  }
  return [...byId.values()];
}
