# Cortx

Cortx is a TypeScript agent foundation for building small prompt-driven agents and larger coding-agent products on the same core.

The current architecture is intentionally split:

- `@cortx-ai/core` is the single-agent execution kernel.
- `@cortx-ai/runtime` is the multi-session host for workspaces, capabilities, approvals, durable state, and event history.
- `@cortx-ai/server` exposes runtime sessions through HTTP and SSE.
- `@cortx-ai/client` is the React-free owner of remote transports, projections, session event state, profile caches, generation fences, and command receipt identity.
- `@cortx-ai/tui` is an Ink frontend that can run local runtime sessions or connect to a remote server.
- `@cortx-ai/web` is a React remote frontend backed by the server API.
- `@cortx-ai/sdk` defines stable tool, event, policy, and extension contracts.

The product architecture has seven packages: `core`, `client`, `runtime`, `sdk`, `server`, `tui`, and `web`. `@cortx-ai/client` is the only remote projection and shared frontend-state type boundary; the former `@cortx/store` compatibility package has been removed.

Concrete coding tools are not built into core or runtime. Official workspace tools live in the sibling `cortx-plugins` repository and are mounted by runtime through plugin-provided tool profiles.

## Build from GitHub

Use Bun 1.3.14. Start in an empty directory. Keep the repositories next to each other: local workspace references use these directory names. This builds from source without installing private registry packages.

~~~sh
git clone https://github.com/nerax-ai/nerax.git
git clone https://github.com/nerax-ai/synax.git
git clone https://github.com/nerax-ai/cortx.git
git clone https://github.com/nerax-ai/cortx-plugins.git
git clone https://github.com/nerax-ai/synax-plugins.git
(cd nerax && bun install --frozen-lockfile && bun run build)
(cd synax && bun install --frozen-lockfile && bun run build)
(cd cortx && bun install --frozen-lockfile && bun run build)
(cd synax-plugins && bun install --frozen-lockfile && bun run build)
(cd cortx-plugins && bun install --frozen-lockfile && bun run build)
cd cortx
bun run test
~~~

## Repository Layout

```text
packages/
  client/    React-free HTTP/SSE transports, remote projections, session state
  core/      single-agent loop, tool pipeline, checkpoints, control signals
  runtime/   multi-session host, workspace validation, capabilities, durable state
  server/    REST/SSE adapter for runtime
  sdk/       public contracts and plugin authoring helpers
  tui/       local/remote terminal frontend
  web/       remote-only React workbench
examples/
  agent-plugins/basic/
docs/
  architecture/
  progress/
  plans/
  brainstorms/
  ideation/
```

There is no `packages/code` package. Workspace tools moved to `../cortx-plugins/workspace-tools`.

## Quick Start

Install dependencies:

```sh
bun install
```

Run tests:

```sh
bun test
```

Start the local Web workbench and Server together:

```sh
bun run start:web
```

The unified launcher creates one ephemeral loopback credential, keeps it out of the browser bundle and logs, and injects it through the local Vite proxy. To run the Server separately, provide an explicit key:

```sh
CORTX_API_KEY=<strong-random-key> bun run --cwd packages/server start
```

Start the TUI:

```sh
bun run --cwd packages/tui start
```

Use remote TUI mode:

```sh
CORTX_TUI_MODE=remote CORTX_SERVER_URL=http://localhost:3000 CORTX_API_KEY=<same-explicit-key> bun run --cwd packages/tui start
```

The server reads `cortx.json` from the Cortx config directory managed by `@nerax-ai/storage`. If no config exists, start the TUI first or create the config with provider settings.

Useful server environment variables:

- `PORT`: server port, default `3000`
- `CORTX_API_KEY`: explicit Server API key; the bundled development key is rejected
- `CORTX_WORKSPACE_ROOTS`: path-list of allowed workspace roots
- `CORTX_WORKSPACE_TOOLS_PLUGIN`: override the official workspace tools plugin path
- `CORTX_MAX_RUNNING_SESSIONS` or `CORTX_MAX_SESSIONS`: running session capacity
- `CORTX_CONTEXT_WINDOW_TOKENS`: configured context window when provider metadata is unavailable
- `CORTX_DURABLE_DIR`: durable runtime state directory

## Official Plugins

Official tool implementations live outside this repository:

- `../cortx-plugins/workspace-tools`

That plugin contributes workspace-scoped tools such as `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls`, plus tool profiles such as `none`, `read-only`, `coding`, and `all`.

Runtime resolves a session `toolMode` to a plugin-provided `runtime.toolProfile`. New plugins can add new profiles, such as an `ops` profile, without changing core.

## Current Documentation

Start here:

- [Docs index](docs/README.md)
- [Core + Runtime blueprint](docs/architecture/cortx-core-runtime-blueprint.md)
- [SDK and core extension guide](docs/architecture/sdk-and-core-extension-guide.md)
- [Official plugin architecture](docs/architecture/cortx-official-plugins.md)
- [Server API](docs/server-api.md)
- [Remaining work](docs/progress/2026-07-05-cortx-remaining-work.md)

Older brainstorm, ideation, and plan documents are kept as historical design artifacts. Some of them describe pre-runtime-host architecture and may mention the removed `@cortx/code` package. Use the docs index to identify the current authority before relying on an older document.

## Roadmap Shape

Cortx is past the main architecture-alignment phase. The next work is productization:

- Real-provider dogfood across TUI local, TUI remote, and Web remote.
- Web and TUI polish for long sessions, tools, sub-agents, approvals, history, and recovery.
- More Runtime Extension and declarative Agent Plugin examples.
- Expand end-to-end coverage of [session command hooks](docs/architecture/command-hooks.md) and MCP. The runtime already activates selected resources when a plugin registry is configured and the plugin/resource passes the host's trust and permission checks. Installation alone does not execute hooks or start MCP servers.
- Operational hardening such as profiling, database-backed durable storage, archive policies, and SaaS-grade authorization.

The core rule for future work is simple: only single-agent execution semantics belong in `@cortx-ai/core`. Product capabilities should be added through runtime capabilities, plugins, server adapters, or frontends.

## Contributing

See the [contribution guide](CONTRIBUTING.md) for language, commit, and release conventions.

## License and reporting

[MIT](LICENSE) for original code. See [third-party notices](THIRD_PARTY.md), [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md).
