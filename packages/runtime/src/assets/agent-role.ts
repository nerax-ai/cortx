import type { Tool } from '@cortx-ai/sdk';
import { RuntimeError } from '../errors.js';
import type { AgentPlugin, PluginAgentResource, PluginPromptResource } from './agent-plugin.js';

export function parseAgentResourceReference(value: unknown): Pick<import('@cortx-ai/sdk').AgentCatalogEntry, 'plugin' | 'id'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RuntimeError('invalid_request', 'agent must be an object');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== 'plugin' && key !== 'id')) throw new RuntimeError('invalid_request', 'agent accepts only plugin and id');
  for (const key of ['plugin', 'id'] as const) {
    if (typeof record[key] !== 'string' || !record[key].trim()) throw new RuntimeError('invalid_request', `agent.${key} must be a non-empty string`);
  }
  return { plugin: (record.plugin as string).trim(), id: (record.id as string).trim() };
}

/** Session binding only; the role prompt/model/limits use existing session fields. */
export interface RuntimeAgentBinding {
  resourceId: string;
  requestedTools?: string[];
  disallowedTools?: string[];
}

export function selectPluginAgent(plugin: AgentPlugin, reference: string): PluginAgentResource {
  const agents = plugin.resources.filter((resource) => resource.kind === 'agent');
  const agent = agents.find((resource) => resource.id === reference)
    ?? agents.find((resource) => resource.name === reference);
  if (!agent) throw new RuntimeError('invalid_request', `Plugin Agent not found: ${reference}`);
  return agent;
}

export function bindPluginAgent(agent: PluginAgentResource): RuntimeAgentBinding {
  const binding = parseRuntimeAgentBinding({ resourceId: agent.id, requestedTools: agent.requestedTools, disallowedTools: agent.disallowedTools });
  if (!binding) throw new RuntimeError('invalid_request', 'Agent tool name must be a plain tool identifier; permission expressions are not supported');
  return binding;
}

export function parseRuntimeAgentBinding(value: unknown): RuntimeAgentBinding | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const binding = value as Record<string, unknown>;
  if (typeof binding.resourceId !== 'string' || !binding.resourceId.trim()) return undefined;
  for (const key of ['requestedTools', 'disallowedTools']) {
    const names = binding[key];
    if (names !== undefined && (!Array.isArray(names) || !names.every((name) => typeof name === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(name)))) return undefined;
  }
  return {
    resourceId: binding.resourceId,
    requestedTools: (binding.requestedTools as string[] | undefined)?.slice(),
    disallowedTools: (binding.disallowedTools as string[] | undefined)?.slice(),
  };
}

/** Intersect names with actual host tools. Declarations never manufacture a Tool. */
export function selectAgentTools(tools: Tool[], binding: RuntimeAgentBinding | undefined): Tool[] {
  if (!binding) return tools;
  const requested = binding.requestedTools?.map((name) => name.toLowerCase());
  const denied = new Set(binding.disallowedTools?.map((name) => name.toLowerCase()));
  return tools.filter((tool) => {
    const name = tool.name.toLowerCase();
    return (requested === undefined || requested.includes(name)) && !denied.has(name);
  });
}

export function agentRoleSystem(plugin: AgentPlugin, agent: PluginAgentResource, hostSystem?: string): string {
  const sections = [hostSystem, agent.systemPrompt];
  const skills = plugin.resources.filter((resource): resource is PluginPromptResource => resource.kind === 'skill');
  for (const reference of new Set(agent.skills ?? [])) {
    const skill = skills.find((resource) => resource.id === reference)
      ?? skills.find((resource) => resource.name === reference);
    if (!skill) throw new RuntimeError('invalid_request', `Agent Skill not found in Plugin: ${reference}`);
    if (!skill.modelInvocable) throw new RuntimeError('invalid_request', `Agent Skill is not model-invocable: ${reference}`);
    sections.push(`## ${skill.id}\n\n${skill.body}`);
  }
  return sections.filter((section) => section !== undefined && section !== '').join('\n\n');
}
