export interface PluginSourceConfig {
  workspaceToolsPlugin?: string | false;
  plugins?: string[];
}

export interface PluginSourceDefaults {
  environmentWorkspaceToolsPlugin?: string;
  defaultWorkspaceToolsPlugin?: string;
}

/** Resolve the official workspace-tools source before additional product plugins. */
export function configuredPluginSources(
  config: PluginSourceConfig,
  defaults: PluginSourceDefaults = {},
): string[] {
  if (config.workspaceToolsPlugin === false) {
    throw new Error('workspace-tools is version-locked first-party infrastructure and cannot be disabled');
  }
  const workspaceTools =
    nonEmpty(config.workspaceToolsPlugin) ??
    nonEmpty(defaults.environmentWorkspaceToolsPlugin) ??
    nonEmpty(defaults.defaultWorkspaceToolsPlugin);
  return [...new Set([...(workspaceTools ? [workspaceTools] : []), ...(config.plugins ?? []).filter(nonEmpty)])];
}

function nonEmpty(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}
