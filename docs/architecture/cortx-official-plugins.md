# Cortx Official Plugin Architecture

This document records the current official plugin split: Cortx core packages do not embed specific product capabilities; official capabilities are supplied by the `cortx-plugins` project.

## Layering

| Layer | Responsibility |
| --- | --- |
| `@cortx-ai/core` | Single-agent loop, tool pipeline, events, checkpoint, extension hooks |
| `@cortx-ai/runtime` | Multiple sessions, workspace validation, plugin tool profile mounting, approval/sub-agent/skill host capabilities |
| `@cortx-ai/server` | Load plugin sources, expose REST/SSE, control sessions by config/API key |
| `@cortx-ai/tui` | Load plugin sources in local mode or connect to server in remote mode |
| `@cortx-ai/web` | Remote-only; consumes server API without loading local tool plugins |
| `cortx-plugins` | Official tools, policies, observers, and optional capability implementations |

## Current official plugin

`../cortx-plugins/workspace-tools` provides `@cortx-ai/workspace-tools`:

- One executable `runtime.workspaceProvider`, providing files, Git, terminal, browser preview, and Artifact capabilities together;
- `@cortx-ai/workspace-tools/read`
- `@cortx-ai/workspace-tools/write`
- `@cortx-ai/workspace-tools/edit`
- `@cortx-ai/workspace-tools/bash`
- `@cortx-ai/workspace-tools/grep`
- `@cortx-ai/workspace-tools/find`
- `@cortx-ai/workspace-tools/ls`

The plugin also declares tool sets through `runtime.toolProfile`. `toolMode` retains its field name in runtime/session APIs, but now means “which plugin-contributed tool profile to select”:

| `toolMode` / profile id | Mounted contributions |
| --- | --- |
| `none` | No workspace tools |
| `read-only` | `read`, `grep`, `find`, `ls` |
| `coding` | `read`, `bash`, `edit`, `write` |
| `all` | All workspace tools |

These profiles only control Agent tool visibility; they do not disable the underlying workspace provider. The provider is version-locked first-party infrastructure and cannot be disabled or uninstalled by ordinary plugin management.

These values are not built-in runtime enums. A newly installed plugin can declare a new profile, such as `ops`:

```json
{
  "contributes": {
    "runtime.toolProfile": [
      {
        "id": "ops",
        "name": "Ops",
        "tools": [
          "@cortx-ai/ops-tools/read-logs",
          "@cortx-ai/ops-tools/kubectl",
          "@cortx-ai/ops-tools/metrics"
        ]
      }
    ]
  }
}
```

## Server loading

At startup, server chooses the workspace tools plugin source in this order:

1. `workspaceToolsPlugin` in `cortx.json`.
2. The `CORTX_WORKSPACE_TOOLS_PLUGIN` environment variable.
3. The default sibling directory `../cortx-plugins/workspace-tools`.

`workspaceToolsPlugin: false` is rejected. Server starts in strict mode by default: when the provider is missing, its version is incompatible, a foundational capability is missing, or health checks fail, Session creation returns `503 capability_unavailable` with deterministic repair actions.

Example:

```json
{
  "model": "default",
  "toolMode": "coding",
  "workspaceToolsPlugin": "../cortx-plugins/workspace-tools",
  "plugins": ["../my-cortx-plugin"]
}
```

Normally `agentPlugins` need not be written manually to mount workspace tools; runtime finds the corresponding tool profile from each session's `workingDirectory` and `toolMode` and generates the configuration automatically.

## Provider handshake and platform availability

Runtime resolves `runtime.workspaceProvider` in the Session HostScope, establishes a normalized realpath boundary, and handshakes on provider protocol, capability version, platform support, and health. The same `WorkspaceCapabilityRuntime` serves Runtime/Web use cases and Agent tool contributions. Runtime alone releases the provider on Session close, Host replacement, or Server shutdown.

The foundational Workbench capabilities are `files`, `browser-preview`, and `artifact`. Git and terminal both depend on a restricted command runner and declare availability separately:

- macOS uses Seatbelt;
- Linux is available only when an audited Bubblewrap + namespaces + seccomp adapter is complete;
- Windows is available only when a restricted token/AppContainer + Job Object adapter is complete.

When the isolation foundation is unavailable, foundational capabilities such as Files may still handshake successfully, but Git/Terminal calls return typed `capability_unavailable` and `repair-platform`, never falling back to a raw shell.

All file actions undergo lexical, realpath, denied-path, and actor capability checks before dispatch. Opening files uses parent-directory handles and no-follow semantics against ancestor symlink swaps. Restricted workers receive only explicit workspace mounts, a sanitized environment, restricted network, and resource budgets, and reject `.cortx`, other workspaces, and environment credentials.

### Mixed-version release contract

`cortx` releases the host protocol and compatibility diagnostics first; `cortx-plugins` then releases the version-locked provider. The provider must declare package version, protocol version, `compatibleSince`, per-capability versions, platform isolation, and repair actions. The host allows only `healthy` or explicitly `older-compatible` rollout states onto a repairable path; missing or incompatible providers are not downgraded to raw filesystem/shell access.

`cortx-plugins/workspace-tools/test/handshake.test.ts` verifies the pinned current `0.2.0` advertisement, old-host rollout, current-host healthy handshake, and future-protocol rejection. `test:pack` additionally installs from a tarball and verifies manifest, declarations, and actual activation agree, avoiding a pass only under monorepo source links.

## Future official plugin candidates

- `repo-policy`: repository-level system prompts, commit conventions, and review policy.
- `browser-tools`: browser navigation, screenshots, and interaction verification tools.
- `git-tools`: more granular Git tools such as diff/status/commit/branch.
- `diagnostics`: event observer, trace exporter, and usage exporter.

New official capabilities should preferentially go into `cortx-plugins`. Consider `@cortx-ai/core` only when a capability is unavoidable single-agent execution semantics for every agent.
