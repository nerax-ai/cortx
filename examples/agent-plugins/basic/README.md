# Basic Agent Plugin

This file-only Plugin contains one Skill and one Markdown Agent. It does not load JavaScript, run Hooks, or start MCP services.

The root `plugin.json` uses Cortx's convenient local entry point. The loader also accepts `.codex-plugin/plugin.json` and `.claude-plugin/plugin.json`; see the [supported format boundaries](../../../docs/architecture/agent-plugin-resources.md).

Launch the role with a separate user task and host-selected permissions:

```ts
const session = await runtime.launchAgent(
  {
    plugin: 'basic-installed',
    agent: 'basic:agent:reviewer',
    prompt: 'Review the current changes and report correctness risks.',
  },
  { workingDirectory: '/workspace', toolMode: 'read-only', approvalMode: 'deny' },
);
```

The host must provide the `read-only` tool profile and authorize the workspace. The role's prose is not an authorization boundary. Model, tools, credentials, working directory, and approval ceilings remain controlled by the host.

First install the local source through the Server: send `POST /agent-plugins/install` with `{"path":"/absolute/path/to/basic","id":"basic-installed"}`. Then select `plugins: ["basic-installed"]` on a Session, or launch `POST /agents/launch` with that install ID, the Agent ID, a `prompt`, and host `session` options. Installation copies a verified fixed snapshot; later source edits require an explicit update. See [installation and management](../../../docs/architecture/agent-plugin-installation.md). Standalone hosts may explicitly enable `allowUninstalledPluginPaths` for development; managed HTTP sessions accept only installed IDs.

The Skill is also callable as `/basic:skill:review current changes`. There is no SkillPack manifest, AgentSpec JSON, embedded user task, or separate runner.
