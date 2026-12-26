import { dirname } from 'node:path';
import type { SkillInfo } from '@cortx-ai/sdk';
import type { AgentPlugin, PluginPromptResource } from './agent-plugin.js';

/** Hooks, MCP credentials and Agent roles do not belong in a prompt mount. */
export function pluginPromptResources(plugins: AgentPlugin[], selection?: readonly string[]): PluginPromptResource[] {
  return structuredClone(
    plugins.flatMap((plugin) =>
      plugin.resources.filter(
        (resource): resource is PluginPromptResource => (resource.kind === 'skill' || resource.kind === 'command') &&
          (selection === undefined || selection.includes(resource.id)),
      ),
    ),
  );
}

export function pluginPromptSkills(resources: PluginPromptResource[]): SkillInfo[] {
  return resources.map((resource) => ({
    name: resource.id,
    description: resource.description ?? resource.name,
    content: resource.body,
    dirPath: dirname(resource.path),
    modelInvocable: resource.modelInvocable,
    userInvocable: resource.userInvocable,
    requestedTools: resource.requestedTools?.slice(),
  }));
}
