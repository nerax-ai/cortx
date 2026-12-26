---
date: 2026-07-04
topic: cortx-runtime-host-final-design
status: accepted
language: en
related_requirements: docs/brainstorms/2026-07-04-cortx-runtime-host-requirements.md
related_architecture:
  - docs/architecture/runtime-host.md
  - docs/architecture/cortx-core-runtime-blueprint.md
related_plan: docs/plans/2026-07-04-001-feat-cortx-runtime-host-architecture-plan.md
related_progress: docs/progress/2026-07-04-runtime-host-progress.md
---

# Cortx Core + Runtime Host Final Design

> Reading note (2026-07-26): This is the final design record from the runtime-host consolidation. See `docs/README.md` for the current entry point and navigation and `docs/architecture/cortx-core-runtime-blueprint.md` for the top-level architecture.

This document records the stable design following the discussion on 2026-07-04.

Cortx should not put every capability into `@cortx-ai/core` or have TUI, Web, Server, and future Desktop each implement their own agent host. The direction is:

> `@cortx-ai/core` is the single-agent execution kernel; `@cortx-ai/runtime` hosts multiple sessions, directories, and agents; `@cortx-ai/server` is the runtime HTTP/SSE adapter; TUI/Web/Desktop are thin frontends.

This layering aims to support both very small agents and complex products such as Codex and Claude Code, while minimizing repeated changes to core foundations.

## Goal in One Sentence

Cortx should be a reusable foundation for arbitrary agent scenarios:

- Small scenarios: reuse the same core/runtime for a prompt, a few tools, and a few policies.
- Large scenarios: reuse the same core/runtime for multiple windows, directories, threads, agents, remote Web, TUI, Desktop, approval, recovery, and event replay.
- Long-term maintenance: extend runtime, official capabilities, server adapters, or frontend adapters first for new product features, rather than changing core directly.

## Final Layers

```mermaid
flowchart TB
  Core["@cortx-ai/core\nsingle-agent kernel"]
  Runtime["@cortx-ai/runtime\nmulti-session host"]
  Server["@cortx-ai/server\nHTTP/SSE adapter"]
  Tui["@cortx-ai/tui\nlocal runtime / remote server"]
  Web["@cortx-ai/web\nremote-only frontend"]
  Desktop["future desktop\nruntime embed / server client"]
  Official["official capabilities\nskills / sub-agent / approval"]
  WorkspaceTools["cortx-plugins/workspace-tools\nofficial tool plugin"]
  Plugins["user plugins\npolicies / tools / observers"]

  Runtime --> Core
  Runtime --> WorkspaceTools
  Runtime --> Official
  Runtime --> Plugins
  Server --> Runtime
  Tui --> Runtime
  Tui --> Server
  Web --> Server
  Desktop --> Runtime
  Desktop --> Server
```

## Three Requirements Must Hold Together

This architecture change cannot deliver only one part. All three must hold for the whole to be coherent.

### 1. `@cortx-ai/runtime` Becomes the Sole Agent Host

Runtime is the host layer that actually uses agent capabilities.

It owns:

- Multiple-session lifecycle.
- Multiple working directories.
- Concurrent operation of multiple agents.
- session action：`prompt`、`steer`、`follow-up`、`answer`、`abort`、`resume`。
- bounded event history。
- Workspace root validation.
- Workspace tool mounting.
- Default capability mounting.
- runtime-level error normalization。

It does not own:

- HTTP authentication details.
- React/Ink/desktop UI.
- Browser state.
- Terminal shortcuts.

### 2. `@cortx-ai/server` Only Supports Runtime

Server is the runtime network adapter and no longer implements its own session manager.

Server owns:

- REST API。
- SSE event stream。
- API key / token / short-lived SSE token。
- CORS。
- HTTP status and error body formatting.
- Disconnects, reconnection, and log redaction.

Server does not own:

- Instantiating `Cortx` itself.
- Maintaining its own session map.
- Deciding workspace safety itself.
- Assembling tools itself.
- Defining an action/event contract inconsistent with runtime.

Web, remote TUI, and future Desktop can therefore control the same runtime capabilities by connecting to server.

### 3. TUI / Web / Desktop Are Thin Frontends

Frontends handle control and presentation only; they do not own agent host semantics.

TUI：

- Support local mode with embedded runtime.
- Support remote mode by connecting to server.
- Handle terminal input, history, shortcuts, message layout, and approval display.
- Do not copy the runtime/server session manager.

Web：

- remote-only。
- Control runtime sessions through server.
- Do not run local agents in the browser.
- Do not import core, runtime, or workspace tool plugins to execute local file tools.

Future Desktop:

- May embed runtime for local desktop products.
- May connect to server for remote agent products.
- Does not reimplement the agent host.

## Package Responsibility Boundaries

| Package | Should own | Should not own |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `@cortx-ai/core` | Single-agent loop, model streaming, tool pipeline, policy/transform/observer/error recovery, AbortSignal, timeout, checkpoint primitives, `AgentEvent` | Multiple sessions, workspace roots, HTTP/SSE, UI state, default coding tool pack, product approval UX |
| `@cortx-ai/runtime` | Session lifecycle, multiple directories and agents, workspace validation, tool mounting, default capabilities, event history, host actions, run error normalization | UI rendering, HTTP authentication details, terminal shortcuts, browser state |
| `@cortx-ai/server` | REST/SSE, authentication, CORS, short tokens, HTTP error formatting, log redaction | Independent session manager, workspace policy, or agent loop semantics |
| `@cortx-ai/tui` | Ink UI, local/remote adapters, input history, shortcuts, approval display, terminal rendering | Assemble tools bypassing runtime or copy the server session manager |
| `@cortx-ai/web` | React UI, server client, SSE consumption, session state display | Run local agents or filesystem tools in the browser, or import core/runtime/workspace-tools to execute local capabilities |
| `@cortx-ai/sdk` | Stable types, helpers, and extension point constants for plugin and tool authors | Product defaults and runtime host policy |

## Stable Core Boundary

`@cortx-ai/core` aims to support arbitrary agents with little future change to its foundations.

Core should stably provide:

- Single-agent turn loop.
- provider/model request。
- Streaming response handling.
- tool call prepare / execute / result pipeline。
- policy、message transform、system transform、observer、error recovery。
- `AbortSignal` propagation.
- turn/tool timeout。
- terminal error normalization。
- checkpoint/resume primitive。
- `AgentEvent` event facts.

Core should not continue absorbing:

- Multiple-session orchestration.
- workspace root allowlist。
- HTTP/SSE。
- TUI/Web/Desktop state.
- Product default tool sets.
- Skill installation and discovery path policy.
- Default enablement, authorization, or display of sub-agents.

To decide whether a new requirement belongs in core:

- It may belong in core if no agent can correctly perform reasoning, tool calls, cancellation, recovery, or event output without it.
- If it depends on product form, workspace, permission boundaries, UI, user configuration, or default tools, prefer runtime, server, frontend, or official capabilities.

## Runtime Host Contract

Runtime exposes a stable action contract.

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

  subscribeEnvelopes(
    sessionId: string,
    listener: (event: RuntimeAgentEventEnvelope) => void,
    options?: { replay?: boolean },
  ): () => void;
}
```

A runtime session contains at least:

- `sessionId`
- `workingDirectory`
- `model` or `profile`
- `toolMode`
- `approvalMode`
- `status`
- `usage`
- `lastActiveAt`
- bounded event history
- bounded event envelope history

## Event Envelope Contract

Core continues to produce only `AgentEvent` facts; runtime supplies host metadata.
`RuntimeAgentEventEnvelope` is the recommended event form for remote and multi-frontend scenarios:

- `sequence`: monotonically increasing within a session.
- `timestamp`: runtime broadcast time.
- `sessionId`: stable session identity.
- `runId`: current run generation.
- `event`: original `AgentEvent`.
- `parent`: parent session/run/toolCall attribution for child lifecycle events.

Server SSE supports `GET /sessions/:id/events?format=envelope` and uses envelope sequence as the SSE id.
TUI/Web/store may unwrap plain events as needed, but replay, reconnection, and child run attribution should prefer the envelope.

## Durable Runtime Contract

Runtime durable semantics center on `sessionId + runId`:

- `sessionId` is stably bound to the session.
- `runId` increments on each `prompt` / `resume`; abort also advances generation so an old run completion cannot overwrite new state.
- Core writes checkpoint primitives; runtime injects the durable store.
- Resume recovers only from non-terminal checkpoints.
- Unsupported checkpoint schemas emit typed `client_error` events.
- Bounded in-memory event history serves recent replay only; deeper recovery relies on durable checkpoint/event storage.

## Agent Plugins and Markdown Agents

Runtime mounts prompts and launches roles through one declarative resource model:

- Agent Plugins read Skills, Commands, Markdown Agents, Hooks, and MCP declarations; they currently mount prompts and launch Agents without executing Hook/MCP merely by reading declarations.
- `launchAgent({ plugin, agent, prompt }, hostOptions)` maps a role and separate user task to an ordinary Runtime Session. The host still authorizes cwd, permissions, and credentials; no second runner is introduced.
- The old SkillPack/AgentSpec production protocol has been removed; historical data is read only in isolation. See [resource design](agent-plugin-resources.md) for compatibility scope, current consumers, and future boundaries.

## Session State Machine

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

- A session has only one main run at a time.
- `steer` and `follow-up` enter the current run controller without creating a second run.
- `answer` answers only the current session’s pending question or approval request.
- `abort` must release the running gate and reject pending questions.
- Late subscribers can recover their view through bounded event history.
- Deleting a session releases subscribers, timers, pending questions, and the underlying run.

## Multi-thread, Multi-directory, and Multi-agent Semantics

“Multi-thread” here means concurrent sessions/runs in product semantics, not a requirement to expose OS threads directly.

Runtime should support:

- Multiple sessions running in parallel in one process.
- Different sessions bound to different working directories.
- Different sessions using different models/profiles.
- Multiple sessions working simultaneously in one workspace.
- Multiple sessions working simultaneously across workspaces.
- Future background agents/sub-agents belonging to a parent session or parent run.

Runtime should not assume:

- Only one cwd.
- Only one current session.
- All UIs and agents are on the same machine.
- All tools can be executed directly by a frontend.

## Workspace and Tool Safety

Workspace safety relies on runtime workspace validation and the official `@cortx-ai/workspace-tools` plugin together, not UI conventions. Tool implementations are no longer inside runtime or in a separate `code` package.

The first version must satisfy:

- Runtime validates `workingDirectory` against allowed workspace roots when creating a session.
- Path validation includes lexical and realpath/symlink containment.
- Workspace tools execute rooted at the session workspace.
- Tools cannot read or write sibling workspaces or paths outside allowed roots.
- Write/destructive tools use approval policy by default.
- Without an approval channel, write/destructive actions are denied by default.
- The official workspace-tools plugin is mounted indirectly by server, TUI local, and future Desktop through runtime; frontends do not assemble the tools directly.

Suggested tool modes:

| Mode | Semantics |
| ----------- | ---------------------------------------------------------- |
| `none` | Do not mount workspace tools |
| `read-only` | Mount only read tools such as read/list/grep/find |
| `coding` | Mount common read/write/edit tools; write/destructive actions remain subject to approval |
| `all` | Mount the full tool set, still subject to policy/approval |

## Default Approval Behavior

Cortx out-of-box behavior should be protective.

Default recommendations:

- Read tools are allowed by default.
- Write tools require confirmation by default.
- Destructive tools require confirmation by default.
- Without a UI/server approval channel, write/destructive actions are denied by default.
- Policy may further restrict behavior, such as read-only mode, banning bash, or limiting the number of child agents.

TUI/Web confirmation dialogs or rows are presentation only; the runtime/core policy chain decides whether execution is allowed.

## Placement of Skills and Sub-agents

Skills are fundamentally filesystem assets and should not require authors to write JavaScript plugin code.

Long-term design:

- Skill files remain installable, copyable, scannable assets.
- Runtime or official capabilities choose which skills are visible to the current session.
- Core consumes already-injected prompts, tools, context, or capabilities and does not own product installation path policy.

Long-term sub-agent design:

- Core may retain the minimum primitives required for sub-agent execution.
- Enablement, limits, display, and authorization belong to runtime/official capabilities.
- Runtime should establish stable semantics for parent-child run IDs, event attribution, cancellation, recovery, and checkpoints.

Currently permitted transition:

- Core may retain skill bridge / sub-agent bridge.
- Runtime must explicitly enable or disable them through capability toggles.
- They should subsequently migrate gradually to runtime-mounted official capabilities.

## Server API

Server is the runtime network adapter and provides at least:

- All protected requests directly use `Authorization: Bearer <api-key>`; no token exchange or URL query credentials are accepted.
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

Server error bodies should remain stable:

```json
{
  "error": {
    "kind": "invalid_workspace",
    "message": "Working directory is outside allowed workspace roots."
  }
}
```

Suggested error mapping:

| Runtime error kind | HTTP status | Description |
| ------------------- | ----------: | ----------------------------------- |
| `invalid_request` | 400 | Invalid request body, field, or action |
| `invalid_workspace` | 400 | Invalid working directory, out of bounds, or symlink escape |
| `unauthorized` | 401 | Missing or incorrect authentication |
| `permission_denied` | 403 | Policy/approval denied |
| `session_not_found` | 404 | Session does not exist |
| `session_busy` | 409 | Session already has a main run |
| `runtime_error` | 500 | Unclassified runtime error |

## Frontend Contract

TUI, Web, and Desktop should share session/action/event semantics.

Frontend adapters must provide:

- `createSession`
- `getSession`
- `prompt`
- `steer`
- `followUp`
- `resume`
- `answer`
- `abort`
- `subscribeEvents`

Frontends should not:

- Assemble workspace tools themselves.
- Scan remote workspaces through their own local filesystem.
- Implement their own runtime session state machine.
- Handle core checkpoint schemas themselves.

## Architecture Tests to Retain

Retain conformance / boundary tests long term to prevent architectural regression.

Required coverage:

- Core does not import runtime/server/tui/web.
- Server no longer has its own session manager.
- Server does not instantiate `Cortx` directly to bypass runtime.
- Server does not directly import or implement workspace-tools; all tools are mounted through runtime.
- Web does not import core, runtime, or workspace tool plugins.
- TUI remote mode does not scan local skills/workspaces.
- Workspace tool path safety covers lexical, realpath, and symlink escape.
- Write/destructive actions are denied by default without an approval channel.
- SSE replay IDs increase monotonically.
- Short-lived tokens are not reused across server/runtime instances.

## Acceptance Criteria

At over 95% completion, this design should satisfy:

- `@cortx-ai/runtime` operates as a multi-session host.
- Server delegates all session actions to runtime.
- TUI local/remote control sessions through one abstraction.
- Web is remote-only and imports no local agent execution packages.
- Workspace tools are implemented by `cortx-plugins/workspace-tools`, mounted per session by runtime, and not copied by the UI.
- Core no longer includes product-default skills/sub-agent/default approval capabilities; runtime official capabilities control host capabilities.
- Runtime event envelopes provide sequence, timestamp, sessionId, runId, and child lifecycle parent attribution.
- Agent Plugin prompt mounting and Markdown Agent launch share Runtime Sessions.
- Full lint/build/test pass.
- HTTP/SSE smoke passes.
- Web dev proxy smoke passes.
- TUI local/remote smoke passes.
- Boundary tests prevent core/server/frontend responsibilities from becoming mixed again.

At 100%, additionally require:

- File-backed / external-backed adapters for durable resume and a real process crash recovery smoke test.
- Further development of background agent checkpoint, cancellation, recovery, and event attribution models.
- More complete structured user request display in frontend approval UX.
- Complete installation, update, uninstall, and trust management on the existing local Agent Plugin inventory without a separate resource protocol.

## Future Development Principles

Place new requirements in this order:

1. Is it essential single-agent semantics? Only then consider core.
2. Does it concern multiple sessions/directories, default capabilities, or safety boundaries? Prefer runtime.
3. Is it only network access and authentication? Server.
4. Is it only display, input, shortcuts, or layout? TUI/Web/Desktop.
5. Is it optional tooling, policy, observation, or domain capability? Official/user plugin or capability.

This principle allows future agent product forms to reuse core/runtime and add adapters or capabilities without overturning core.
