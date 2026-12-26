# Cortx Runtime Host Architecture

> Reading note (2026-07-26): The current top-level architecture entry point is `docs/architecture/cortx-core-runtime-blueprint.md`. This document remains a focused runtime host contract, supplementing session/action/event/workspace boundaries.

This document defines Cortx’s subsequent core layering: `core + runtime + thin frontends`.
The goal is a stable, concise, reusable single-agent execution kernel in `@cortx-ai/core`; a multi-session, multi-directory, multi-agent host in `@cortx-ai/runtime`; and TUI, Web, and future Desktop frontends controlling the same runtime contract.

## Goals

Cortx should serve two kinds of scenarios:

- Very small agents with only one prompt, a few tools or policies can reuse the same core directly.
- Large agent products with TUI, Web, Server, Desktop, multiple workspaces and background agents, approval, recovery, and event replay need not put product host logic back into core.

The architectural goal is for core to support only fundamental semantics every agent requires, composing other capabilities through runtime, official capabilities, plugins, and frontend hosts.

## Overall Layering

```mermaid
flowchart TB
  Core["@cortx-ai/core\nsingle-agent execution kernel"]
  Runtime["@cortx-ai/runtime\nmulti-session execution host"]
  Server["@cortx-ai/server\nHTTP/SSE adapter"]
  Tui["@cortx-ai/tui\nlocal runtime or remote server"]
  Web["@cortx-ai/web\nremote frontend"]
  Desktop["future desktop\nembedded runtime or server client"]
  WorkspaceTools["cortx-plugins/workspace-tools\nofficial tool plugin"]
  Plugins["official/user plugins\nskills/tools/policies/sub-agents"]

  Runtime --> Core
  Runtime --> WorkspaceTools
  Runtime --> Plugins
  Server --> Runtime
  Tui --> Runtime
  Tui --> Server
  Web --> Server
  Desktop --> Runtime
  Desktop --> Server
```

Core principles:

- `core` is a kernel, not a product host.
- `runtime` is the agent host, running core in real projects, sessions, and permission boundaries.
- `server` is the runtime network adapter and does not separately own session orchestration semantics.
- `tui`, `web`, and `desktop` are thin frontends handling display, input, connections, state presentation, and limited host capabilities.
- Composable capabilities such as workspace tools, skills, sub-agent, approval, and policy should be mounted by runtime or official plugins rather than duplicated by each frontend.

## Package Responsibility Boundaries

| Package | Should own | Should not own |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `@cortx-ai/core` | Single-agent loop, model stream, tool execution pipeline, extension hooks, event emission, checkpoint/resume primitives, control signals | Multiple-session map, HTTP/SSE, TUI/Web state, multi-workspace selection, workspace root policy, product default tools |
| `@cortx-ai/runtime` | Session lifecycle, multi-directory workspace validation, plugin mounting policy, default capabilities, event history, prompt/steer/follow-up/answer/abort/resume, run error normalization | Specific workspace tool implementations, UI rendering, HTTP authentication details, browser state, terminal keybindings |
| `@cortx-ai/server` | Expose runtime REST/SSE API, authentication, CORS, short-lived SSE tokens, HTTP error formatting | Create and manage `Cortx` sessions itself, bypass runtime workspace validation, maintain separate agent semantics |
| `@cortx-ai/tui` | Ink UI, terminal input, message history, shortcuts, local/remote runtime adapter, approval interaction | Copy server session manager directly or run workspace tools bypassing runtime |
| `@cortx-ai/web` | React UI, server client, SSE event consumption, session state display | Run local agents or access local filesystems in the browser, import core/runtime/workspace-tools to execute local capabilities |
| `@cortx-ai/sdk` | Stable types, helpers, and extension point constants for plugin and tool authors | Specific product defaults or runtime host policy |

## Core Stability Goal

`@cortx-ai/core` should approach a state where it supports arbitrary agents with little future change.

Core should stably provide:

- Single-agent turn loop.
- Provider/model requests and streaming response handling.
- Tool call prepare/execute/result pipeline.
- Agent semantic extension points such as policy, transform, observer, and error recovery.
- `AbortSignal` propagation, turn/tool timeout, structured terminal errors.
- Checkpoint schema and durable resume primitives.
- `AgentEvent` as shared event facts for UI, server, and runtime.

Core should not continue absorbing:

- Multiple-session orchestration.
- Multi-directory workspace management.
- TUI/Web/Desktop display or interaction logic.
- Product default tool sets.
- Host policies for skill installation and discovery.
- Product policies such as whether sub-agents are enabled by default and how they are displayed and authorized.

Use this rule to decide whether a new requirement belongs in core:

- If no agent can correctly execute a reasoning turn, tool call, recovery, or cancellation without it, it may belong in core.
- If it is a capability desired by this product, host, workspace, or UI, prefer runtime, server, frontend, or an official plugin.

## Runtime Host Contract

`@cortx-ai/runtime` is the long-term agent host layer. Server can use it, and TUI local mode or future desktop can embed it directly.

Core actions exposed by runtime:

```ts
interface CortxRuntimeHost {
  createSession(request: CreateSessionRequest): Promise<RuntimeSessionInfo>;
  listSessions(): RuntimeSessionInfo[];
  getSession(sessionId: string): RuntimeSessionInfo;
  deleteSession(sessionId: string): Promise<void>;

  prompt(sessionId: string, input: PromptRequest): Promise<void>;
  steer(sessionId: string, input: SteerRequest): Promise<void>;
  followUp(sessionId: string, input: FollowUpRequest): Promise<void>;
  resume(sessionId: string): Promise<void>;
  answer(sessionId: string, input: AnswerRequest): Promise<void>;
  abort(sessionId: string): Promise<void>;

  subscribe(sessionId: string, listener: (event: AgentEvent) => void, options?: { replay?: boolean }): () => void;
}
```

A runtime session contains at least:

- `sessionId`
- `workingDirectory`
- `model` or `profile`
- `toolMode`
- `approvalMode`
- States such as `running/idle/awaiting_user/failed/aborted`
- token usage
- Most recent activity time
- bounded event history

### Session lifecycle

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> running: prompt/resume
  running --> awaiting_user: askUser/approval
  awaiting_user --> running: answer
  running --> idle: done
  running --> failed: error
  running --> aborted: abort
  failed --> running: resume when checkpoint exists
  aborted --> idle: next prompt
```

Runtime must guarantee:

- A session has at most one main run at a time.
- `steer` and `follow-up` enter the current run’s controller without creating a second run.
- `abort` must release the running gate and reject pending questions.
- Late subscribers can recover their view from bounded event history.
- Deleting a session releases subscribers, timers, pending questions, and the underlying run.

## Workspace and Tool Safety

Workspace safety belongs to the runtime/tool pack boundary, not a UI convention.

The first version must satisfy:

- When creating a session, runtime validates that `workingDirectory` is within allowed workspace roots.
- Validation includes both lexical and realpath/symlink containment.
- Tool execution remains rooted in the session workspace and cannot read or write sibling workspaces or paths outside the root.
- Write/destructive tools use approval policy by default.
- Without an approval channel, write/destructive actions are denied by default rather than silently executed.
- workspace-tools is the official `@cortx-ai/workspace-tools` plugin. Runtime selects a plugin-contributed `runtime.toolProfile` by session workspace and `toolMode`, then generates plugin contribution configuration. TUI local, server runtime, and future desktop reuse the same mounting semantics through runtime.

Tool profiles currently provided by official workspace-tools:

| toolMode | Capability |
| ----------- | ------------------------------------------ |
| `none` | Do not mount workspace tools |
| `read-only` | Allow only read tools such as read/list/grep/find |
| `coding` | Mount common read/write/edit tools; destructive actions still require approval |
| `all` | Mount the full tool set, still subject to approval/policy |

These values are not a closed runtime enum. New plugins can contribute profiles, such as `ops` from an operations plugin; after installation server/web/TUI need only read `/tool-profiles` to display and switch them.

## Default Approval Behavior

Cortx out-of-box behavior should be protective:

- Read tools are allowed by default.
- Write tools require confirmation by default.
- Destructive tools require confirmation by default.
- Without a UI/server approval channel, write/destructive actions are denied by default.
- Policy may further restrict behavior, such as read-only mode, banning bash, or limiting the number of child agents.

TUI/Web confirmation dialogs or rows are presentation only; the runtime/core policy chain decides whether execution is allowed.

## Server as Adapter

`@cortx-ai/server` only exposes runtime as a network protocol.

The server API should cover:

- `POST /sessions`
- `GET /sessions`
- `GET /sessions/:id`
- `POST /sessions/:id/prompt`
- `POST /sessions/:id/steer`
- `POST /sessions/:id/follow-up`
- `POST /sessions/:id/resume`
- `POST /sessions/:id/answer`
- `POST /sessions/:id/abort`
- `GET /sessions/:id/events`
- `DELETE /sessions/:id`

Server owns:

- API key or token validation.
- CORS。
- Short-lived SSE tokens.
- HTTP status and error body formatting.
- Disconnection, reconnection, and log redaction.

Server does not own:

- Maintaining its own session manager.
- Independently deciding whether a workspace is allowed.
- Mounting workspace tools itself.
- Defining a session/action/event contract inconsistent with runtime.

Suggested error format:

| Runtime error kind | HTTP status | Description |
| ------------------- | ----------: | ----------------------------------- |
| `invalid_workspace` | 400 | Invalid working directory, out of bounds, or symlink escape |
| `permission_denied` | 403 | Policy/approval denied |
| `session_not_found` | 404 | Session missing or expired |
| `session_busy` | 409 | Session already has a main run |
| `capacity_exceeded` | 429 | Session count reached the limit |
| `invalid_request` | 400 | Missing or malformed request body |
| `runtime_failure` | 500 | Unexpected runtime error |

## TUI, Web, and Future Desktop

### TUI

TUI should support both:

- Local mode: embed `@cortx-ai/runtime` for local terminals, local repositories, and low latency.
- Remote mode: connect to `@cortx-ai/server` for remote sessions, background sessions, and multi-machine scenarios.

TUI UI/store should not care whether events come from local runtime or remote SSE.
Encapsulate differences in an adapter:

```ts
interface TuiSessionAdapter {
  getSession(): RuntimeSessionInfo;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  prompt(text: string): Promise<void>;
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  answer(toolCallId: string, response: string): Promise<void>;
  abort(): Promise<void>;
  resume(): Promise<void>;
}
```

### Web

Web remains remote-only:

- Connect only to server.
- Consume only REST/SSE.
- Do not import core, runtime, or workspace tool plugins to run local agents.
- Do not obtain browser local filesystem permissions.
- May display and switch multiple sessions and send prompt/steer/follow-up/answer/abort/resume.

### Desktop

Future Desktop can have two modes:

- Embedded runtime: run agents locally like TUI local mode.
- Remote server client: connect to an existing server like Web/TUI remote.

With a stable runtime contract, Desktop does not need to redesign agent orchestration.

## Skills, Sub-Agent, and Official Capabilities

Skills remain filesystem assets and do not require authors to write JavaScript plugins.

A reasonable split is:

- Skill files, frontmatter, and companion files are assets.
- Skill discovery, loading, matching, prompt injection, and exposing a skill tool are runtime or official capability responsibilities.
- Core only executes system/messages/tools/extensions passed by runtime.

Sub-agents are similar:

- Core may retain necessary low-level execution primitives.
- Default availability of sub-agent tools, workspace inheritance, quantity limits, and background agent display belong to runtime/official capabilities/frontend presentation.

This keeps core from becoming a collection of every product default.

## Placement Rules for New Requirements

| Requirement type | Preferred location |
| ----------------------------------------------- | ------------------------------ |
| Required single-agent loop semantics | `@cortx-ai/core` |
| New agent extension point type | `@cortx-ai/sdk` + `@cortx-ai/core` |
| Multiple sessions, directories, default capability composition | `@cortx-ai/runtime` |
| Workspace file/command tools | Official `cortx-plugins/workspace-tools` plugin, mounted per session by runtime |
| HTTP/SSE/auth/CORS/remote API                   | `@cortx-ai/server`                |
| Terminal layout, shortcuts, input experience | `@cortx-ai/tui` |
| Browser UI, dashboard, connection state | `@cortx-ai/web` |
| Optional capabilities such as repo policy and review prompts | Runtime Extension or Agent Plugin |

## Three Parts Required Together in the First Version

This architecture round delivers all three parts together:

1. **Runtime host becomes the sole session host.**
   - Add `@cortx-ai/runtime`.
   - Runtime owns session lifecycle, workspace validation, event history, and prompt/steer/follow-up/answer/abort/resume.
   - Server and TUI local run agents through runtime.

2. **Server and frontends become runtime clients.**
   - Server delegates to runtime.
   - TUI supports local/remote adapters.
   - Web remains remote-only and shares session/action/event semantics with TUI remote.

3. **Tighten the Core boundary.**
   - Core gains no further host/session/workspace/UI responsibilities.
   - Skills/sub-agent/default tools converge on runtime-mounted capabilities.
   - Add boundary/conformance tests to prevent responsibilities flowing back.

## Acceptance Criteria

Minimum acceptance:

- Server can create sessions in two different workspaces and run them in parallel without mixing directories.
- Runtime rejects invalid workspaces, symlink escapes, and path traversal.
- TUI local mode continues to run locally.
- TUI remote mode connects to server sessions and supports prompt, steer, follow-up, answer, abort, and resume.
- Web and TUI remote use the same server session API.
- Write/destructive tools are denied by default without an approval channel.
- Core imports no server/tui/web/runtime host/workspace root implementations.
- `bun test` and `bun run lint` pass.

Recommended additional acceptance:

- Event history is bounded and late subscribers can replay.
- `abort` releases the session running gate.
- Prompt/resume while busy returns `session_busy`.
- SSE does not expose long-lived API keys in URLs or logs.
- The Web package has no local agent execution dependency.
- TUI local/remote render the same `AgentEvent` set consistently.

## Future Extension Directions

Not implemented in this version, but space should remain for:

- Desktop shell。
- Agent Plugin installation, update, uninstall, and trust management (local inventory already exists).
- Declarative Hook/MCP execution (unified resource resolution already exists; see [resource boundaries](agent-plugin-resources.md)).
- prompt template registry。
- Multi-user server, tenant isolation, and audit logs.
- Distributed job scheduler.
- UI extension points such as `surface.*`, `tui.*`, and `web.*`.
- Persisted event tape and replayable sessions.

These capabilities should grow around the runtime contract rather than turning core into a product platform.

## Relationship to the Current Plan

This is the long-term architecture description; the corresponding implementation plan is:

- `docs/plans/2026-07-04-001-feat-cortx-runtime-host-architecture-plan.md`

The implementation plan breaks down tasks, lists files, and specifies test gates; this document defines stable boundaries, responsibility placement rules, and future extension directions.
