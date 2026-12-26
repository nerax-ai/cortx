# @cortx-ai/tui

Interactive terminal for local and remote Cortx agents.

Install Bun 1.3.14 or newer and run from an interactive terminal in the project directory.

```sh
bun --version  # 1.3.14 or newer, on PATH
npm install -g @cortx-ai/tui
cortx --help
cortx
```

### First conversation

Local mode starts an agent, not a model. Without a provider and group the terminal shows **Not configured**. Slash commands such as `/exit` still work; no chat request is made.

Create `~/.config/cortx/cortx.json` (or `$XDG_CONFIG_HOME/cortx/cortx.json`). For an OpenAI-compatible HTTPS service:

```json
{
  "model": "default",
  "plugins": ["@synax-ai/provider-openai-chat@0.2.0"],
  "providers": [{
    "id": "chat",
    "use": "@synax-ai/provider-openai-chat/openai-chat",
    "options": {
      "baseURL": "https://api.openai.com/v1",
      "apiKey": { "backend": "env", "name": "CORTX_MODEL_KEY", "revision": "v1" }
    }
  }],
  "groups": [{ "id": "default", "members": [{ "provider": "chat", "model": "gpt-4o" }] }]
}
```

Set `CORTX_MODEL_KEY` in your environment, select a model available to your account and restart `cortx`. For a Synax gateway use its HTTPS OpenAI base URL (including `/v1`) and set the member model to its group ID. The top-level model selects the local group. The default terminal does not grant filesystem or shell tools.

For a remote session set `CORTX_TUI_MODE=remote`, `CORTX_SERVER_URL` and `CORTX_API_KEY` in your environment. Do not store credentials in the project.

[Project guide](https://github.com/nerax-ai/cortx#readme) · MIT
