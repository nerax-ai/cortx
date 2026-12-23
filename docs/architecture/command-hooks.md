# Declarative Command Hooks: Current Support and Host Boundaries

A Hook in an Agent Plugin is a resource declaration, not a Nerax Extension. `resolveAgentPlugin`, installation, update, enablement, and trust do not execute commands. After a normal Runtime Session selects a currently installed, enabled, trusted Plugin, the existing Session scope assembles `createCommandHookRunner`; by default only installations by the same creator are allowed, and the host may further decide through `pluginHost.authorize`.

Hooks use the same Core lifecycle, without a separate Loop or decision chain. Do not treat `executable`, successful parsing, or `trusted` in the management UI alone as execution authorization. See the [resource guide](agent-plugin-resources.md#controlled-mcp-activation) for the MCP execution boundary.

## Author configuration

Explicit `hooks` configuration in Codex `.codex-plugin/plugin.json` overrides the auto-discovered `hooks/hooks.json`, including `hooks: []`. Claude `.claude-plugin/plugin.json` merges explicit configuration with the default file; inline values are an event map, while file content has a `hooks` envelope. The Claude inline envelope previously accepted by Cortx remains readable with a `nonstandard_hook_shape` migration diagnostic. Portable `plugin.json` retains the envelope and default merge semantics.

A real file referenced multiple times is read once. Execution follows the caller's Plugin order, then each resource's `order`, and finally id to break ties. Unlike upstream scheduling where multiple matching commands may run concurrently, Cortx executes synchronous decisions in declaration order so transforms compose and deny ends immediately; full upstream scheduling compatibility is not promised.

The following is a Claude inline example; Codex inline uses `hooks: { "hooks": { ...events... } }`.

```json
{
  "name": "ops-guard",
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^(read|inspect)$",
        "hooks": [
          {
            "type": "command",
            "command": "/usr/bin/node",
            "args": ["${CLAUDE_PLUGIN_ROOT}/guard.cjs"],
            "timeout": 2
          }
        ]
      }
    ]
  }
}
```

The host must choose an actually available command path; the example does not assume `/usr/bin/node` exists on every machine. When `args` is present, even as an empty array, execution uses argv: strings are not split on spaces and no shell is inserted. Only when `args` is absent is the command passed to a host-specified absolute-path POSIX shell. In argv only `${PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_ROOT}`, and `${CODEX_PLUGIN_ROOT}` are substituted; other `${...}` placeholders are explicitly unsupported. In shell form the shell reads environment variables allowed by the host.

Event data is sent to stdin as a single JSON object. Common fields are `session_id`, optional `run_id`, `cwd`, `transcript_path`, and `hook_event_name`; tool events also contain the actual tool name, call id, and current candidate arguments or execution result. The lifecycle adapter has no transcript file, so it passes null rather than fabricating a path. Cwd and environment come from the host and are never overridden by Plugin declarations. `process.env` is not inherited by default. Post-tool input excludes UI/host-only `ToolResult.details`.

## Limited compatibility matrix

| Event | Codec and adapter behavior in this change | Production trigger boundary |
| --- | --- | --- |
| UserPromptSubmit | allow, context, deny; context is appended to this user message, without rewriting existing history or changing the system prompt | Actual `beforeInput` for external prompt/follow_up/steer; model retries and internal Stop continuations do not resubmit |
| PreToolUse | `permissionDecision: allow/deny`; `updatedInput` replaces all candidate arguments; ask is unsupported | Actual `beforeToolCall`; after all rewrites Core repeats schema and all host authorization checks |
| PostToolUse / PostToolUseFailure | Routed by actual outcome; context is fed back in tool result text without rolling back side effects | Actual `afterToolExecute`; tool timeout while the run remains alive can receive bounded notification; full run cancellation does not rerun it; deny/invalid input/shortCircuit do not falsely report execution |
| Stop | `decision:block` plus reason or exit 2 requests continuation; exit 0 with `continue:false` takes precedence and ends | Actual `beforeStop`; original continuation/turn/token budgets remain unchanged; a forced terminal cannot be revived |
| Notification | Observation only, no decision; ordinary observation does not block the run | Existing observer's actual `user_request`, classified by Cortx request.kind (for example tool_approval); does not claim all upstream notification categories |
| SessionStart | Synchronous context is queued once for the next user input; async cannot rewrite context | Once each for startup creation and explicit resume; host/model switches do not resend |
| SessionEnd | Notification only, failure does not prevent release; async also receives a short bounded completion opportunity | Session close owner executes before final release; process crashes do not guarantee notification |
| SubagentStart / SubagentStop | Notification only, does not replace beforeSubAgent admission | Actual child Agent started/completed; background completion belongs to the child scope and is not the end of the parent run |
| PreCompact / PostCompact | Notification only, no separate summary/history storage | Before compactor and after successful original durable checkpoint commit; no PostCompact on failure/cancellation |
| PermissionRequest / unknown events | Not executable, with diagnostics | Does not fabricate equivalent product semantics |

Only command executes. http, prompt, agent, mcp_tool, and unsupported control fields such as `if`, `once`, `shell`, and `asyncRewake` make the relevant handler non-executable with diagnostics; reading a declaration does not execute these types. `statusMessage` is parsed author information and does not affect permissions; the runner does not create its own UI state center.

Output rules:

- Exit 0 may be empty; structured output must be a complete JSON object. `hookSpecificOutput` must have the correct `hookEventName`. Invalid types, unknown result controls, and contradictory decisions fail explicitly.
- Claude UserPromptSubmit/SessionStart support plain-text context as documented. Other synchronous decisions do not automatically treat arbitrary non-JSON text as model instructions. Plain text or `systemMessage` for observation events becomes the returned `message`, displayed by the caller rather than injected into the model.
- Exit 2 stdout does not override blocking. Before tools/user input it is deny; for Stop it is bounded continue; for post-execution observation it is a failure diagnostic. Other nonzero exit codes are failures.
- Synchronous safety decisions fail closed on timeout, cancellation, or invalid output, unlike some upstream fail-open scenarios. `allow` only means that this Hook did not veto; it never equals host approval.
- `suppressOutput:true`, global system prompt changes, tool alias impersonation, async wakeup, managed configuration scanning, MDM, automatic privilege escalation, and remote command protocols are unsupported.

## Current content authorization and resource cleanup

Admission requires installation id, resource id, contentKey, and fingerprint all to match current inventory; content must be intact, enabled, selected, and effectively trusted, and synchronous host `authorize` must return true. Old session snapshots, old managed paths, and `allowUninstalledPluginPaths` cannot authorize execution. A transaction lock covers final admission and synchronous spawn, not the entire run. Before returning a decision, revalidate the same version, content, selection, trust, and host permission; revoking and regranting trust cannot reuse a previous execution result.

Management changes do not roll back OS side effects already incurred. The same inventory commit synchronously revokes admission for old scopes in this process and cancels in-flight execution. Writes from another process start invalidation through directory observation and serial rechecks at 500ms, targeting detection within one second; process cleanup has a separate deadline. Every startup and result collection still independently revalidates transactionally; notifications cannot grant permission. Existing inventory updatedAt uses a monotonic revision, so revoking and regranting trust to identical content does not revive old closures. Uninstalling a snapshot may make companion files unreadable; no extra persistent copy is made.

Default host limits are 10 seconds, 256 KiB stdin, 256 KiB combined stdout+stderr, and 4 concurrent calls, **with no hidden wait queue**. The host may tighten or raise them within bounds: at most 300 seconds, 1 MiB input/output, and 32 concurrent calls. Declaration timeout is in seconds; the actual run limit is the minimum of it and the host/current remaining deadline. The Core turn deadline also cancels waiting through the original signal.

An empty, absent, or `*` matcher matches all. Events with a matching field use the JavaScript RegExp dialect against the tool name/event category only, not the full user prompt. Patterns are at most 1024 characters and targets at most 16 KiB; actual matching runs in a disposable terminable worker for at most 100ms or the remaining deadline. Length limits are not the ReDoS defense; the worker is. Worker creation/termination and process cleanup still take additional bounded time, so timeout does not mean instantaneous release.

An existing EffectScope disposer owns all temporary calls. Async is limited to the observation events above and must use `notify` returning `{ completion }`; deadlines, concurrency, and output limits still apply. Retroactive deny/rewrite/continue/context is rejected and no new run starts automatically. Closing the scope cancels and waits for cleanup; cleanup failures retain ownership and are retried by the original EffectScope mechanism.

Commands run in separate POSIX process groups; normal exit, timeout, abort, and input/output failure all attempt TERM then KILL to clean descendants and pipes. The platform actually verified here is macOS arm64 / Bun. Linux uses the same POSIX mechanism but has no Linux execution evidence for this change; Windows explicitly rejects execution. Trust and process groups **are not an OS sandbox** and do not promise control over malicious programs that deliberately leave the process group, dynamic dependencies outside installed content, or the host account's file permissions.

## Host assembly

`createCommandHookRunner` receives registryPath, scope, cwd, explicit env/shell, synchronous authorize, and optional limits/diagnostics. `commandHookLifecycles(runner, installations)` converts the five synchronous boundaries of currently selected installations into existing lifecycle contributions; this helper guarantees ordering only and does not create a second decision chain. The lower-level `commandHookLifecycle` lets a host explicitly specify one resource.

Runtime's `pluginHost` provides host-specified env/shell, authorization, and redacted diagnostics; pure Runtime and local TUI do not require a Server database. Multiple references to the same installation ID in a session activate only once. Session configuration updates use the existing candidate scope/cutover, with cleanup owned by the old scope. Historical prompts remain readable after uninstall, but prompt snapshots cannot restore execution authority.

All handlers for each Session, child Agent, compaction, or Notification notification share a total budget of at most one second or the owner's remaining deadline, whichever is smaller; the timer is not reset per handler. Each PostTool handler has at most one second, still jointly bounded by the original turn deadline. `AgentBoundaryContext.deadline` and `ToolContext.deadline` are optional absolute Unix milliseconds, not new relative timeouts; old consumers that omit them remain bounded by the original signal and runner limits. Foreground child Agents follow the parent tool deadline; background completion notifications use the deadline of the child Agent's most recent actual turn. Failure notification after a tool child signal timeout uses the still-active run signal; full run cancellation, trust revocation, and scope closure still cancel it and cannot turn a timed-out tool into a success.

The minimal host example is `examples/installed-plugin.ts`. `scripts/fixtures/hook-consumer.mts` is installed from real tarballs and checked with tsc by `test:package`, then runs an isolated fixture through a normal Runtime Session without reading user Plugins or model credentials. `test:plugin-activation` covers real Hook/MCP lifecycles, HTTP/TUI revocation, credentials, and process boundaries; existing `hook-*.test.ts` continues to cover the limited protocol and decision chain.
