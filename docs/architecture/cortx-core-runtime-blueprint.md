---
date: 2026-07-04
topic: cortx-core-runtime-blueprint
status: accepted
language: en
related_requirements: docs/brainstorms/2026-07-04-cortx-runtime-host-requirements.md
related_plan: docs/plans/2026-07-04-001-feat-cortx-runtime-host-architecture-plan.md
related_progress: docs/progress/2026-07-04-runtime-host-progress.md
---

# Cortx Core + Runtime Overall Blueprint

This document is the stable entry point for Cortx’s future architectural evolution.
It consolidates the confirmed direction into an executable, reviewable, and maintainable long-term design:

> `@cortx-ai/core` is the single-agent execution kernel, `@cortx-ai/runtime` is the multi-session agent host, `@cortx-ai/server` is the runtime network adapter, and TUI/Web/Desktop are thin frontends.

The design keeps core small, capable, and stable, while composing product forms through runtime, server, official plugins and capabilities, and frontend adapters.

## Core Assessment

Cortx must eventually serve two very different kinds of agent:

- Very small agents with a prompt, a few tools, and a few policies can still reuse the same underlying core.
- Large agent products such as Codex or Claude Code, with multiple sessions and directories, Web/TUI/Desktop, approval, recovery, event replay, and background agents, still reuse the same underlying core.

The architecture must avoid two extremes:

- Putting all capabilities in `core`, turning it into a product host so changes to UI, permissions, workspace, or tool defaults contaminate the kernel.
- Having each frontend implement agent execution semantics independently, giving TUI, Web, Desktop, and server separate session managers, tool assembly, and event models.

The intended layering is:

- `core` handles only single-agent execution semantics required by every agent.
- `runtime` handles sessions, workspaces, tool mounting policy, security, default capabilities, and event caching needed by real products.
- `server` exposes runtime to remote clients.
- `tui`, `web`, and future `desktop` only control and display runtime sessions.

## Overall Layering

```mermaid
flowchart TB
  Core["@cortx-ai/core\nsingle agent kernel"]
  Runtime["@cortx-ai/runtime\nmulti-session host"]
  Server["@cortx-ai/server\nHTTP/SSE adapter"]
  Tui["@cortx-ai/tui\nlocal runtime or remote server"]
  Web["@cortx-ai/web\nremote-only frontend"]
  Desktop["future desktop\nembedded runtime or server client"]
  Capabilities["official capabilities\nskills / sub-agent / approval"]
  WorkspaceTools["cortx-plugins/workspace-tools\nofficial tool plugin"]
  Plugins["user plugins\npolicies / tools / observers"]

  Runtime --> Core
  Runtime --> WorkspaceTools
  Runtime --> Capabilities
  Runtime --> Plugins
  Server --> Runtime
  Tui --> Runtime
  Tui --> Server
  Web --> Server
  Desktop --> Runtime
  Desktop --> Server
```

## Package Responsibility Boundaries

| Package | Should own | Should not own |
| --- | --- | --- |
| `@cortx-ai/core` | Single-agent loop, model streaming, tool pipeline, policy/transform/observer/error recovery, AbortSignal, timeout, checkpoint primitives, `AgentEvent` | Multiple-session maps, workspace roots, HTTP/SSE, TUI/Web/Desktop state, default coding tools, product approval UX |
| `@cortx-ai/runtime` | Session lifecycle, multiple directories and agents, workspace validation, tool mounting policy, default capabilities, event history, prompt/steer/follow-up/answer/abort/resume | Specific workspace tool implementations, UI rendering, HTTP authentication details, terminal shortcuts, browser state |
| `@cortx-ai/server` | REST/SSE, authentication, CORS, short-lived SSE tokens, HTTP error formatting, log redaction | Its own session manager, direct `Cortx` instantiation, independent workspace policy, tool mounting |
| `@cortx-ai/tui` | Ink UI, local input experience, message history, shortcuts, local/remote adapters, approval display | Copy server/runtime session manager or assemble tools bypassing runtime |
| `@cortx-ai/web` | React UI, server client, SSE consumption, session state display | Run local agents or access local filesystems in the browser, import core/runtime/workspace-tools to execute local capabilities |
| `@cortx-ai/sdk` | Stable types, helpers, and extension point constants for plugin and tool authors | Product defaults and runtime host policy |

## Three Workstreams Must Ship Together

This refactor is complete only when all three workstreams are in place, not merely when a package is added.

### 1. Runtime Host Becomes Authoritative

`@cortx-ai/runtime` is the sole host layer for all sessions, responsible for:

- Creating, querying, and deleting sessions.
- Running multiple sessions concurrently.
- Binding each session independently to a working directory, model/profile, tool mode, approval mode, metadata, and event stream.
- Uniformly handling `prompt`, `steer`, `follow-up`, `answer`, `abort`, and `resume`.
- Retaining bounded event history for late Web/TUI/Desktop subscribers or reconnection.
- Validating workspace roots and mounting the official workspace tools plugin by `toolMode`.
- Mounting default capabilities such as skills bridge, sub-agent, and approval policy.

### 2. Thinner Server and Frontends

`@cortx-ai/server` no longer owns separate agent orchestration semantics; it is only the runtime HTTP/SSE adapter.

TUI, Web, and Desktop should not each understand how agents run; they understand the same session actions and event stream:

- Web: remote-only, connecting only to server.
- TUI: local mode embeds runtime; remote mode connects to server.
- Desktop: may eventually embed runtime or connect to server without reimplementing the agent host.

### 3. Tighten the Core Boundary

`@cortx-ai/core` retains fundamental agent capabilities without absorbing host responsibilities.

Core may provide extension hooks, tool pipelines, checkpoint primitives, and event facts; skills discovery, default sub-agents, workspace tools, approval UX, and multi-session orchestration should be mounted by runtime, official plugins, or official capabilities.

## Runtime Host Contract

Runtime exposes stable host actions:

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

  subscribe(
    sessionId: string,
    listener: (event: AgentEvent) => void,
    options?: { replay?: boolean },
  ): () => void;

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

## Runtime Event Envelope

`AgentEvent` remains a factual event emitted by core, such as `text_delta`, `tool_use`, `tool_result`, and `done`.
Runtime wraps factual events in `RuntimeAgentEventEnvelope` for server, TUI, Web, and future Desktop:

- `sequence`: monotonically increasing sequence within a session.
- `timestamp`: time runtime receives/broadcasts the event.
- `sessionId`: runtime session identity.
- `runId`: current run generation, distinguishing old events after abort/resume.
- `event`: original `AgentEvent`.
- `parent`: parent session/run/toolCall attribution for child run lifecycle events such as `agent_started`, `agent_progress`, and `agent_completed`.

Server SSE may still output plain `AgentEvent` by default, but `GET /sessions/:id/events?format=envelope` outputs envelopes and uses envelope `sequence` as the SSE id.

## Durable Identity and Resume

Runtime uses `sessionId + runId` as the basis for durable semantics:

- `sessionId` is stable across processes and bound to a runtime session.
- `runId` increments on each `prompt` / `resume` to prevent an old run from contaminating current state after abort.
- Core checkpoints still save only safe agent loop recovery state: messages, pending tool results, phase, last event, and terminal state.
- Runtime injects a durable store; Core writes checkpoints at `turn_start`, `tool_result`, `turn_end`, and terminal events.
- Resume continues from the latest non-terminal checkpoint; an unsupported checkpoint schema produces a typed `client_error` event rather than silently degrading to an ordinary error.

These semantics do not promise replay of unsafe external side effects, only recovery from the safe agent loop state saved in checkpoints.

## Agent Plugins and Markdown Agents

Authors of declarative resources need not write a Runtime Extension. Runtime shares one Plugin loader:

- Agent Plugins read Skills, Commands, Markdown Agents, Hooks, and MCP; the latter two are parsed only, with execution handled by subsequent capabilities.
- A Markdown Agent describes only role prompts, model preferences, and capability limits, not user tasks or host authorization.
- `launchAgent({ plugin, agent, prompt }, hostOptions)` creates an ordinary Runtime Session using the existing Core execution chain and permission ceiling.

Prompt-only small Agents, Agents with mounted Plugins, and full coding Agents all use the same Runtime/Core. The old SkillPack/AgentSpec loader has been removed and historical data is read in isolation; see [resource design](agent-plugin-resources.md) for the complete boundary.

## Session Lifecycle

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
- `answer` answers only the current session’s pending question or approval request.
- `abort` must release the running gate and reject pending questions.
- Late subscribers can recover their view through bounded event history.
- Deleting a session releases subscribers, timers, pending questions, and the underlying run.

## Workspace and Tool Safety

Workspace safety should be guaranteed jointly by runtime workspace validation and the official `@cortx-ai/workspace-tools` plugin, not by UI conventions. Tool implementations live in `cortx-plugins/workspace-tools`; runtime retains only the policy for mounting contributions by session workspace and `toolMode`. There is no longer a separate `code` package.

First-version requirements:

- Runtime validates `workingDirectory` against allowed workspace roots when creating a session.
- Path validation includes lexical and realpath/symlink containment.
- Workspace tools execute rooted at the session workspace.
- Tools cannot read or write sibling workspaces or paths outside allowed roots.
- Write/destructive tools use approval policy by default.
- Without an approval channel, write/destructive actions are denied by default.
- The official workspace-tools plugin is mounted indirectly by server, TUI local, and future Desktop through runtime; frontends do not assemble the tools directly.

Suggested tool modes:

| Mode | Semantics |
| --- | --- |
| `none` | Do not mount workspace tools |
| `read-only` | Mount only read tools such as read/list/grep/find |
| `coding` | Mount common read/write/edit tools; write/destructive actions remain subject to approval |
| `all` | Mount the full tool set, still subject to policy/approval |

## Default Approval Behavior

Cortx out-of-box behavior should favor safety:

- Read tools are allowed by default.
- Write tools require confirmation by default.
- Destructive tools require confirmation by default.
- Without an available UI/server approval channel, write/destructive actions are denied by default.
- Policy may further restrict behavior, for example read-only mode, banning bash, or limiting sub-agent count.

TUI/Web confirmation dialogs or rows are presentation only; the runtime/core policy chain should decide whether execution is allowed.

## Server API

Server is the runtime network adapter and covers at least:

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

- API key / token validation.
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
| --- | ---: | --- |
| `invalid_workspace` | 400 | Invalid working directory, out of bounds, or symlink escape |
| `permission_denied` | 403 | Policy/approval denied |
| `session_not_found` | 404 | Session missing or expired |
| `session_busy` | 409 | Session already has a main run |
| `capacity_exceeded` | 429 | Session count reached the limit |
| `invalid_request` | 400 | Missing or malformed request body |
| `runtime_failure` | 500 | Unexpected runtime error |

## Frontend Forms

### TUI

TUI is the terminal experience layer and does not own agent host semantics.

TUI supports two modes:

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

Future desktop has two reasonable forms:

- Embedded runtime: directly embed runtime, like a local IDE/desktop agent.
- Server client: connect to an existing server, like a remote console.

Either choice reuses the same session/action/event contract.

## Relationship Between Core Extension Points and Runtime Capabilities

The extension system must distinguish two layers:

- Core extension point: changes single-agent loop semantics, such as message transform, tool policy, event observer, and error recovery.
- Runtime-mounted capability: assembles a product capability onto a session, such as workspace tools, skills bridge, sub-agent, or approval channel.

Decision criteria:

| Question | More likely belongs to |
| --- | --- |
| Does it affect a reasoning turn or tool pipeline for any agent? | core |
| Does it depend on workspace, session, UI, user configuration, or default tools? | runtime or frontend |
| Is it an official feature package that can be enabled, disabled, or replaced? | runtime capability or plugin |
| Is it only presentation, shortcuts, panels, or input methods? | TUI/Web/Desktop |

### Skills

Skills remain filesystem assets with frontmatter, `SKILL.md`, and companion files.
Skill authors should not have to write a JavaScript plugin to author a skill.

A more appropriate boundary:

- Keep skill file formats and assets lightweight.
- Skill discovery, load paths, enablement policy, and conversion to a prompt/tool bridge belong to runtime-mounted capabilities.
- Core may provide necessary message/tool primitives, but should not permanently own product-level skill discovery policy.

### Sub-agent

Sub-agent capability should be an optional official capability, not a permanent core default tool.

The first version may retain existing behavior, but must control it through runtime capability toggles:

- TUI local may enable it by default.
- Server profiles may choose to enable it.
- Small agents may disable it entirely.
- Core boundary tests prevent sub-agent product behavior from flowing back into core.

## How Small Agents Reuse This Core

A very small agent need not copy a large product architecture; it can reuse a minimal core/runtime combination:

```ts
import { CortxRuntime } from '@cortx-ai/runtime';

const runtime = new CortxRuntime({
  workspaceRoots: [process.cwd()],
  defaultModel: 'small-agent-model',
  defaultToolMode: 'none',
  defaultCapabilities: {
    skills: 'disabled',
    subAgents: 'disabled',
  },
});

const session = await runtime.createSession({
  workingDirectory: process.cwd(),
  metadata: { agent: 'tiny-support-agent' },
});

await runtime.prompt(session.sessionId, {
  message: 'Complete a lightweight task using this prompt.',
});
```

A small agent can therefore leave workspace tools, skills, sub-agent, Web, and TUI entirely disabled.
It still reuses the same session, event, abort, resume, and tool pipeline.

## How Large Agent Products Reuse This Core

A complete product can use the same runtime for multiple entry points:

- Server starts `createServerRuntime()` and exposes a remote API.
- TUI local embeds runtime directly.
- TUI remote connects to server.
- Web connects to server.
- Future Desktop chooses embedded runtime or a server connection.
- Official capabilities supply workspace tools, skills, sub-agent, and approval.

Product complexity is concentrated in runtime capabilities and frontend experience rather than returning to core.

## Acceptance Criteria

For the first-version architecture to hold:

- Runtime can create sessions for multiple different workspaces and keep their tool boundaries separate.
- Server delegates to runtime and no longer owns an independent session manager.
- TUI local and remote use the same UI action adapter.
- Web is remote-only and does not import core, runtime, or workspace tool plugins to execute local capabilities.
- Core does not import runtime/server/tui/web or own workspace roots and multi-session hosting.
- Write/destructive tools are controlled by approval/policy by default.
- Frontends can distinguish invalid workspace, permission denied, session busy, session missing, and other errors.
- Conformance/boundary tests prevent responsibilities from becoming mixed again.

## Future Evolution Order

The current architecture does not aim for a perfect 10 in one step; the goal is stability around 9.5 so core can support different agent products with minimal future changes.

Suggested order:

1. Keep runtime/server/TUI/Web contracts stable and add real interaction smoke tests first.
2. Improve approval UX so TUI/Web render the same structured user requests more clearly.
3. Add file-backed or external storage adapters for durable store and define a migration strategy.
4. Expand conformance tests for multiple sessions, cancellation, recovery, approval, event replay, and tool boundaries.
5. Once Agent Plugin resource and execution boundaries are stable, complete local installation management; the marketplace remains planned only, without a new distribution protocol.

## Relationship to Existing Documents

- This document is the overall blueprint and long-term architectural guidance.
- `docs/brainstorms/2026-07-04-cortx-runtime-host-requirements.md` records requirement origins and detailed breakdown.
- `docs/plans/2026-07-04-001-feat-cortx-runtime-host-architecture-plan.md` records the executable implementation plan.
- `docs/progress/2026-07-04-runtime-host-progress.md` records current implementation progress, verification results, and remaining work.
- `docs/architecture/runtime-host.md` is the structured runtime host architecture description, usable as a subset of this document and an implementation reference.
