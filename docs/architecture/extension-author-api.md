# Extension Author Entry Point and Host Boundary

An Extension is trusted host code; an Agent Plugin is a declarative resource. Their commands have different permission boundaries: `runtime.command` returns an executable function, while an Agent Plugin's Markdown command remains a parsed resource invoked as a prompt and cannot use this API to become host code.

## Unified entry point

Write descriptor objects directly in the Manifest; validate separately reused objects with `satisfies ManifestContributionDescriptor`. Remove `defineCortxContributionDescriptor` and `defineTuiContributionDescriptor` without compatibility aliases. Retain `defineCortxPlugin`, typed binding/factory, `defineTool`, and lifecycle helpers because they provide contextual inference for factory/handler arguments, return values, and decision literals.

Bind contributions with `ctx.bind(defineContributionBinding(type, id, factory))`. Give resources only to `ctx.effect/defer/acquire` or the factory's `host.defer/acquire`, ultimately cleaned up by Nerax EffectScope; no second cleanup center is added. `host` supplies invocation scope identity; `ctx` supplies the current Extension's dependency access and publication permissions. They are not interchangeable.

## General commands

`runtime.command`, `RuntimeCommand`, and `RuntimeCommandContext` live in the SDK. `ProjectDomain.listContributionDescriptors(RUNTIME_COMMAND)` discovers declarations; `createCommands(selected, scope, context)` creates commands in selection order. Discovery does not imply activation; inactive contributions are still rejected during resolution. The host explicitly selects canonical references and does not assemble executable functions automatically from Markdown commands.

```ts
const declarations = await project.listContributionDescriptors(RUNTIME_COMMAND);
const commands = await project.createCommands(
  declarations.map(item => ({ use: item.canonicalId })),
  scope,
  { instanceId: 'terminal', workingDirectory },
);
await commands[0].handler('status', { signal, abort: abortSession });
```

See `examples/extension-command.ts` for a complete author example. Commands depend only on SDK/Runtime, with no React, TUI, or Server requirement. Command names identify host display/selection; TUI uses `/name`, while headless does not parse slash syntax and calls the selected handler directly. The current return value is `void`; display, logging, and other host effects are explicitly supplied through the factory closure, without a general command protocol or dispatch platform.

Built-in slash commands capture the current TUI session. They live only in the host and are never installed in the project's persistent registry. Extension commands still use `runtime.command` and `ProjectDomain` (not the removed `tui.command`). Both appear in the same snapshot and follow the same conflict and lifetime checks. `unregisterPlugin` uninstalls and refreshes the snapshot; old handlers cannot be used after removal. TUI and headless remain separate host domains and do not implicitly share a cross-process Registry.

## Determinism, invalidation, and cleanup

- Commands are assembled in passed reference order; duplicate names return a diagnostic containing both canonical sources instead of silently overriding. Core likewise rejects name conflicts between host and Extension tools before the model request.
- Each command set belongs to the caller's child EffectScope. Invalidation of any contribution generation revokes the set; the host should reassemble it. This prevents a set from mixing old and new generations.
- Calls to old handlers of closed sets or uninstalled contributions are rejected directly. Caller and scope signals are merged; cancellation is cooperative. Trusted handlers must observe the signal because the framework cannot forcibly terminate arbitrary JavaScript.
- Assembly failure cleans up resources already created. Cleanup failures still belong to the original EffectScope for host retry. A TUI assembly conflict retains the original snapshot; the failed registration remains in the original Registry and can be explicitly uninstalled. This is not presented as cross-layer transactional rollback.
- Required service failure causes Nerax to revoke the dependent generation and trigger recovery. Optional services use `ctx.optional(token)` to obtain the currently available value, returning `undefined` when absent. Permission denial is not absence and is not swallowed by optional. No dependency state copy or event bus is added.

## Retained boundaries without redesign

`agent.lifecycle` remains sole decision pipeline and `agent.eventObserver` remains an isolated observation channel. System transform composes the system prompt at run start, messages transform supplies a temporary request view for each turn, and beforeModelRequest covers each real Provider attempt. These invocation boundaries differ; a single “merge” must not erase retry semantics or rewrite persisted history.

Workspace provider protocol compatibility, capability availability, platform foundations, health checks, and per-operation authorization are all retained. Current checks are not redundant boilerplate that looks only at version numbers; there is no evidence supporting removal. The same version does not establish sandbox or file boundary availability.

This change does not alter Hook/MCP activation, complete Web/UI presentation, moving product capabilities out, or the plugin marketplace. These proceed under their own task boundaries, not prematurely through a new abstraction layer.
