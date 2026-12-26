# Cortx SDK, Core, and Runtime Extension Guide

This document describes the current plugin extension contract. SDK defines types and the descriptor/binding protocol, Core executes only the agent loop, and Runtime/Host owns plugin discovery, contribution resolution, scopes, rebuilding, and product capability assembly.

## 1. Responsibility Boundaries

- `@cortx-ai/sdk`: extension point constants, contribution value types, Manifest descriptors, typed bindings, Host context, and runtime event contracts.
- `@cortx-ai/core`: model loop, controller, tool execution, typed lifecycle decisions, and checkpoint; it does not discover plugins, create a Registry, or accept plugin configuration.
- `@cortx-ai/runtime`: owns session/run/child lifecycles, borrows the Host-injected `ProjectDomain`, and creates extension values by canonical contribution reference.
- Product Host: creates the sole persistent `ProjectDomain` and decides plugin management permissions, workspace ceiling, tool profile, session ACL, and shutdown order.

Core provides no implicit Registry fallback. Online Server, embedded applications, and local compositions must explicitly share one `ProjectDomain`; remote clients call only the Host-exposed `PluginAdminService` and Runtime transport and never create a local Manager.

## 2. Plugin Declaration: descriptor + `ctx.bind()`

Contribution identity, display information, JSON schema, defaults, and `executable` are declared only in the Manifest descriptor. `setup()` binds executable factories only and cannot redeclare metadata.

```ts
import {
  AGENT_TOOL,
  defineContributionBinding,
  defineCortxPlugin,
  defineTool,
  defineToolFactory,
} from '@cortx-ai/sdk';

export default defineCortxPlugin({
  manifest: {
    manifestVersion: 1,
    id: '@example/fetch-tools',
    name: 'Fetch tools',
    version: '1.0.0',
    runtime: { main: 'dist/index.js' },
    contributes: {
      [AGENT_TOOL]: [
        {
          id: 'fetch-url',
          displayName: 'Fetch URL',
          executable: true,
          schema: {
            fields: [{ name: 'timeoutMs', type: 'number', default: 10_000 }],
          },
        },
      ],
    },
  },
  setup(ctx) {
    ctx.bind(
      defineContributionBinding(
        AGENT_TOOL,
        'fetch-url',
        defineToolFactory((options, host) =>
          defineTool({
            name: 'fetch_url',
            sideEffects: 'read',
            inputSchema: {
              type: 'object',
              properties: { url: { type: 'string' } },
              required: ['url'],
            },
            async execute(input, toolCtx) {
              const signal = AbortSignal.any([host.signal, toolCtx.signal ?? new AbortController().signal]);
              const response = await fetch(String(input.url), { signal });
              return { success: true, output: await response.text() };
            },
          }),
        ),
      ),
    );
  },
});
```

Constraints:

- A descriptor `id` in the Manifest is a short ID within the plugin; Host configuration must use a canonical reference of the form `@scope/plugin/contribution`.
- An executable descriptor must have exactly one binding with the same ID and type.
- `runtime.toolProfile` is a metadata-only descriptor; it cannot bind a factory or resolve to an executable lease.
- `defineCortxPlugin()` infers `setup(ctx)` precisely as `CortxPluginContext`; for example, binding an `agent.lifecycle` factory as `agent.tool` fails at type-test time.

## 3. Agent Extension Points

| Type | Responsibility | Contribution value |
| ------------------------- | ------------------------------------- | ------------------------------------ |
| `agent.tool` | Model-callable tool | `Tool` |
| `agent.systemTransform` | Modify system prompt | `AgentSystemTransformContribution` |
| `agent.messagesTransform` | Modify model request messages | `AgentMessagesTransformContribution` |
| `agent.lifecycle` | Input, model, tool, stop, and child Agent decisions | `AgentLifecycleContribution` |
| `agent.eventObserver` | Observe agent events | `AgentEventObserverContribution` |

For a new extension point, SDK owns types and value containers, Core adds only an explicit pipeline invocation point, and Runtime decides whether and when to mount it.

### Decision contract

One `agent.lifecycle` contribution may implement the following methods. Implement only what is needed; do not register a second Hook pipeline.

| Method | Trigger | Allowed results |
| --- | --- | --- |
| `beforeInput` | An actual prompt / consumed follow-up / steer | allow, deny, rewrite message |
| `beforeModelRequest` | Each actual provider request, including retries | allow, deny, rewriteMessages, rewriteTools |
| `beforeToolCall` | Tool argument transformation | allow, deny, rewrite input, shortCircuit |
| `authorizeToolCall` | After all transformations and schema validation | allow, deny |
| `afterToolExecute` | Success, failure, throw, timeout, or abort after actual execution | Normalized `ToolResult`; cancellation/timeout cannot become success |
| `recoverError` | Recoverable model error below the limit | retry, decline |
| `handleContextOverflow` | Actual context overflow | recover `{ through, summary }`, decline; original history is not deleted |
| `beforeStop` | Before normal completion | stop, continue message |
| `beforeSubAgent` | Child host acquired, child not yet started | allow, deny |

Methods receive existing `sessionId`, `runId` when available, and cancellation `signal`; input decisions also receive `source/inputId`. Runtime prompt/steer passes the existing commandId as inputId; follow-up uses its existing inputId. Deduplication remains the responsibility of the Runtime command ledger/input source; Core adds no idempotency ledger. History recovery, provider retries, compaction, and automatic continuation do not create new user submissions.

Execution order is fixed: argument transformation → final JSON Schema validation → final host authorization → execution or short circuit → result processing → completed fact. A deny immediately terminates; shortCircuit is only a candidate result and must also pass final validation and authorization, without bypassing approval. Unresolvable schemas, remote `$ref`, type errors, and similar issues reject execution; types are not coerced, defaults not filled, and fields not silently removed.

Stop continuation uses a monotonic per-run count up to `autoContinueLimit`, also subject to iteration/token/deadline/abort limits. A forced terminal cannot be revived by Stop or error recovery.

### Observation contract

`agent.eventObserver` receives detached, recursively frozen event snapshots and has no decision-modification method. Async observers are not awaited; exceptions only produce diagnostics. Each observer has at most 32 unfinished asynchronous calls; overflow drops that observer’s notifications and warns, **without dropping durable journal/SSE events**. Consumers requiring reliable replay should use existing event history/streams rather than observer delivery.

`input_submitted`, `tool_completed`, `session_lifecycle`, and `compaction` share one stream with existing events. `tool_completed.disposition` distinguishes actual execution, denial, short circuit, and invalid arguments; `outcome` distinguishes success, failure, timeout, and cancellation. Session facts come from actual Runtime create/restore/close; child Agents continue to use `agent_started/agent_completed`. Temporary messages transforms do not write history; only actual compaction commits produce start/end facts.

Child Agent start/completed is delivered once each through that child Host’s observer and the existing Runtime broadcast, without a new event bus. Event `sessionId/runId` denotes the parent session/turn and `toolCallId` identifies the child execution, consistent with durable envelope causality. Host facts reuse Core `observeAgentEvent` immutable snapshot, nonblocking, and bounded observation rules; it notifies observers only and does not write the journal. Cancellation of either a contribution factory’s observer signal or the Host scope signal disables that observer; run cancellation does not disable a surviving observer, so it can still observe terminal facts.

After run cancellation, surviving observers receive terminal facts; observers whose Host scope was revoked are no longer called. AbortSignal cannot forcibly preempt trusted JavaScript in a synchronous infinite loop. An uncooperative asynchronous wait can be cancelled, but its code must still honor the signal and clean up external resources it owns.

## 4. ProjectDomain and Unified Plugin Management

A persistent local Host uses `createFilesystemProjectDomain()` to create the sole writer:

```ts
import { createFilesystemProjectDomain } from '@cortx-ai/runtime';

const projectDomain = createFilesystemProjectDomain({
  appName: 'cortx',
  runtimeDomainId: projectIdentity.runtimeDomainId,
  secretsBackend,
});

await projectDomain.start();
```

A Host may instead pass an explicitly created `PluginRegistry` to `ProjectDomain`, but constructor arguments must choose exactly one of `domain` and `registry`. There is no process-global Registry, implicit default Registry, or compatibility shim. Runtime, Synax, and Server borrow the same ProjectDomain; only its creating composition root closes it.

`runtimeDomainId` must come from persistent project identity, not be temporarily derived from a movable directory name. A second production Manager for the same runtime domain is rejected by the writer lease.

Online plugin management is exposed through a shared serializable contract:

```ts
import { CortxPluginAdminService } from '@cortx-ai/runtime';

const pluginAdminService = new CortxPluginAdminService({
  projectDomain,
  authorize: (context, grant) => hostPolicy.allows(context, grant),
});
```

Server mounts the service at `/api/plugins/*`. CLI, Web, remote TUI, and agent adapters use the same action/result, snapshot, operation, event cursor, and stable error codes; transport does not copy Registry/Manager state. Offline descriptor inspection uses a lease-free inspector without starting a Manager, writing desired state, or executing plugin `setup()`.

Standalone, embedded, and remote topologies all close asynchronously:

```ts
import { createStandaloneCortxTopology } from '@cortx-ai/runtime';

const topology = createStandaloneCortxTopology({ projectDomain, synax, runtime, logger, storage });

try {
  await runApplication(topology);
} finally {
  await topology.close();
}
```

Standalone closes Runtime, Synax, ProjectDomain, logger, and storage in order and aggregates failures. Embedded closes only Runtime/Synax it owns; the outer Host closes the borrowed ProjectDomain. Remote closes only transport clients.

## 5. Scopes and Generation Changes

Lifecycle hierarchy:

```text
application
└── session
    ├── run / continue
    │   └── foreground-child
    └── background-child
```

- Session scope stores long-lived session state.
- Each `prompt()` and `resume()` creates a new run scope and re-resolves and invokes contribution leases within it.
- Foreground children belong to the current run; background children belong to the session but have independent child contribution values.
- All scopes clean up asynchronously in reverse order; timeout, failure, and stuck cleanup retain retry handles and cannot be falsely reported as success.

Plugin generation refresh, disable, uninstall, policy loss, or Manager close revokes leases. Revocation synchronously aborts the corresponding Host scope; Runtime passes its signal to the current Cortx controller, preventing old runs from entering revoked extensions.

Generation changes use **revoke-then-rebuild**:

- Seamless atomic replacement across plugin runtime and product Host is not promised.
- The old generation is revoked first; the current run is cancelled and old values closed.
- The next run resolves the current authoritative generation again.
- Run creation fails explicitly while a plugin is unavailable; after re-enabling, entirely new contribution values can be created.

Host configuration updates within one generation can still use make-before-break: preserve the old configuration if candidate Host creation fails, and clean up the old scope after successful cutover.

## 6. Tool Profiles and Durable Sessions

`none`, `read-only`, `coding`, and `all` are UI aliases only. Runtime resolves and persists the canonical `runtime.toolProfile` reference along with the session’s canonical contribution configs.

When recovering a durable session, Runtime rebuilds the Host using snapshot contributions and profile; it does not fall back to the Runtime global default plugin set.

```ts
const session = await runtime.createSession({
  toolMode: 'coding',
  contributions: [{ use: '@example/review/read-only-policy', options: { strict: true } }],
});

console.log(session.toolProfile); // @cortx-ai/workspace-tools/coding
```

## 7. Cancellation, Tools, and Child Agents

A plugin factory should combine `CortxContributionHostContext.signal` with each invocation’s `ToolContext.signal`: the former covers generation, run/session, and Host closure; the latter covers individual tool timeouts and invocation cancellation.

The child Agent store returns detached snapshots; callers modifying query results cannot change internal state. Abort may precede registration of the actual aborter; pending abort is delivered immediately on registration. On session abort/destroy/close, Runtime enumerates all running children and waits for terminal states.

Child scope cleanup failures enter `listCleanupFailures()` like session/run cleanup failures and can be retried through `retryCleanup(id)`.

## 8. Core Contract

`agentLoop()` receives only assembled `AgentRuntimeExtensions`. It knows nothing about Manifest, Registry, ProjectDomain, or plugin sources.

Core’s main phases:

- `model`: temporary messages transform, beforeModelRequest, provider stream, recoverError, handleContextOverflow.
- `tool.prepare`: beforeToolCall, final schema validation, authorizeToolCall.
- `tool.execute`: execution, timeout, afterToolExecute, tool_completed.
- `completion/control`: done, follow-up, steer, abort, checkpoint.

`AgentController.onAbort` propagates to provider streams and tool context signals. Runtime additionally bridges the Host run scope signal to the controller so plugin generation revocation follows the same cancellation path.

The public iterators of `agentLoop()`, `Cortx.run()`, and `continue()` cancel before closing underlying streams on return, so a pending next cannot block cancellation. Waiting for provider cleanup is bounded. Deadlines are checked before tool execution, and initial system/input decisions count against the first turn deadline. Child decisions and approvals obey both parent and child Host signals; a child Host acquired late after cancellation is closed.

### HTTP/SSE contract

`GET /sessions/:id/events/history?format=envelope` returns the durable sequence; `GET /sessions/:id/events?format=envelope&protocol=frames` returns SSE. Durable IDs are `e:<sequence>`, transient increment IDs are `f:<runId>:<offset>`, and text/reasoning deltas do not consume durable sequence. In envelope mode specifying after enables replay even if replay=false; reconnect replay does not fabricate old transient deltas.

`scripts/generate-lifecycle-openapi.ts` generates OpenAPI 3.1 from the actual SDK event union, route DTOs, and route policies. The SSE HTTP body is a string; `x-sse-json-packet` describes the JSON contract of each data field rather than treating the entire SSE as a JSON response. The old non-envelope protocol retains existing behavior and is not presented as having the same cursor semantics in this envelope contract.

## 9. Verification Gate

For SDK/Core/Runtime changes, run at least:

```bash
bun run --cwd packages/sdk type-test
bun run typecheck:lifecycle
bun run --cwd packages/sdk lint
bun run --cwd packages/core lint
bun run --cwd packages/runtime lint
bun test packages/sdk/tests packages/core/tests packages/runtime/tests
bun run test:lifecycle-http
bun run build
bun run test:package
git diff --check
```

The final scan must not retain old boundaries such as imperative registration APIs, process-global Registry accessors, Core plugin resolvers, non-canonical contribution IDs, source-path copies, or query credentials.
