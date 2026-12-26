# Cortx documentation index

This is the entry point to the current Cortx documentation. Start here, then consult the architecture, API, plans or historical material.

## Current authoritative documents

| Document | Purpose |
| --- | --- |
| [../README.md](../README.md) | Project introduction, package structure, startup commands and current roadmap |
| release-change-summary.md | Comparison before and after changes to the pinned 0.2.0 source, 33 dispositions, R evidence, support and migration, and outstanding gates; not a production release announcement |
| [architecture/cortx-core-runtime-blueprint.md](architecture/cortx-core-runtime-blueprint.md) | Current top-level architecture blueprint: `core + runtime + server + thin frontends + plugins` |
| [architecture/sdk-and-core-extension-guide.md](architecture/sdk-and-core-extension-guide.md) | SDK, core extension points, runtime-mounted capabilities, policy and checkpoint semantics |
| [architecture/cortx-official-plugins.md](architecture/cortx-official-plugins.md) | Official plugin boundaries, especially workspace-tools and `runtime.toolProfile` |
| [server-api.md](server-api.md) | Server HTTP/SSE API, authentication, sessions, event history, Markdown Agents and Agent Plugins |
| [migration-and-operator-recovery.md](migration-and-operator-recovery.md) | Copy-on-write persistence migration, atomic activation, rollback and operational diagnostics |
| [product/capability-parity-matrix.md](product/capability-parity-matrix.md) | U2 frozen capability parity baseline, pinned reference versions, action-row contracts and machine verification entry point |
| plans/2026-08-21-1047-refactor-cortx-web-complete-product-workbench-plan.md | Current implementation plan for the breaking complete-workbench refactor: Codex-first, covering applicable Codex, Zcode and DSH features; this is a target design, not evidence of implementation |

## Current project facts

The current package boundaries are:

- `packages/core`
- `packages/client`
- `packages/runtime`
- `packages/sdk`
- `packages/server`
- `packages/tui`
- `packages/web`

The target product architecture has seven packages: `core`, `client`, `runtime`, `sdk`, `server`, `tui` and `web`. `@cortx-ai/client` is solely responsible for remote projection and shared frontend types; browser-side Runtime store authority is no longer retained.

`packages/code` has been deleted. The concrete workspace tools have moved to the sibling project `../cortx-plugins/workspace-tools`. Plugins provide tools and `runtime.toolProfile`; runtime only mounts them according to session configuration.

Current layers:

- `core`: single-agent execution kernel without concrete product capabilities.
- `runtime`: host layer for multiple sessions and directories, capabilities, approvals, skills, sub-agents, Markdown Agents, Agent Plugins, durable resume and event replay.
- `server`: HTTP/SSE adapter for runtime.
- `tui`: terminal frontend for local runtime or remote server.
- `web`: remote-only React workbench.
- `client`: React-free remote transport and projection authority; owns the HTTP/SSE adapter, Session event reducer, per-Server profile cache, generation fence and stable command receipt identity.
- `sdk`: stable contracts for plugin and tool authors.
- `cortx-plugins`: official tools, policies, observers and optional capability implementations.

## Recommended reading order

1. Read [../README.md](../README.md) to learn what the project is and how to start it.
2. Read [architecture/cortx-core-runtime-blueprint.md](architecture/cortx-core-runtime-blueprint.md) to understand why core stays minimal and runtime is the sole host.
3. For client integration, read [server-api.md](server-api.md).
4. To write plugins or tools, read [architecture/sdk-and-core-extension-guide.md](architecture/sdk-and-core-extension-guide.md) and [architecture/cortx-official-plugins.md](architecture/cortx-official-plugins.md).
5. See the 0.2.0 change summary for current changes, support boundaries and delivery gaps; subsequent requirements follow the current Docspace task contract. The workbench plan is a design target, not evidence of completion.

## Documentation maintenance rules

- When adding a current design, update this index first and identify the authoritative document.
- Historical brainstorms and plans may remain, but add a historical notice at the top if they could mislead readers.
- Do not describe `@cortx/code` or `packages/code` as current packages.
- Put new tools, toolsets, policies and optional capabilities in `cortx-plugins` first; do not describe them as product capabilities built into core/runtime.
- Root documentation uses English. The former allowance for Chinese under `docs/` supported internal planning and review; the current contribution rules require English maintained documentation.
