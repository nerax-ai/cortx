# Cortx UI Extension author guide

UI is a contribution from an existing code Extension, not a new plugin inventory or installation protocol. Agent Plugins (resources such as skills, agents and declarative hooks) do not thereby gain permission to execute browser JavaScript. Nerax continues to manage code Extension installation, configuration, dependencies, enablement and generation; the host consumes only the Contribution Lease and cleans up resources belonging to it.

## Supported scope

| Capability | Web | TUI | Headless |
| --- | --- | --- | --- |
| Tools, behavior, commands | Existing Runtime/Extension contract | Same Runtime; Remote no longer creates a local execution domain | No UI package needed |
| Views, panels, settings | DOM subtree mount, optionally with an independent framework root inside | `tui.view`, React/Ink content | No UI bundle loaded |
| Message/tool renderer | `web.extension` message/tool descriptors | `tui.renderer`, event type and optional toolName | Retains ordinary event data |
| confirm/select/input/notify | `InteractionDialog` | Keyboard interaction | Explicitly returns `unavailable` |
| Arbitrarily complex dialogs | Implement inside the author's own view; no remote React protocol | Implement inside the author's own Ink view | Unsupported |
| Browser assets | Explicitly trusted, prebuilt, self-contained ESM; controlled CSS/images/woff2 | Browser modules unsupported | Browser modules unsupported |

Both clients share business capabilities and finite interaction data, not component implementations. A mixed Extension does not fail as a whole because it includes contributions for another client; declarations lacking Web asset authorization appear in catalog diagnostics. Headless authors use `ctx.ui.hasUI` to choose a non-interactive branch or handle the explicit unavailable result from `interact()`; absent UI must not be treated as user approval. Host composition must clearly explain complex UI or unsupported targets; do not promise automatic conversion of HTML to Ink.

## Entry points and dependency boundaries

- `@cortx-ai/sdk/ui`: DOM-free, framework-free descriptors, finite interaction types and validators; these are the same definitions as the SDK root exports.
- `@cortx-ai/client/web-extension`: browser author and host leaf entry point. `WebExtensionModule.activate` registers declared items; `WebExtensionRuntime` loads, mounts, updates and invalidates them. The Client root does not re-export DOM contracts.
- `@cortx-ai/tui`: `defineTuiContributionBinding`, `TUI_VIEW`, `TUI_RENDERER`. React/Ink types remain in the TUI package only.
- `@cortx-ai/server`: `authorizeWebExtensionAssets` authorizes files during trusted host composition and passes them to the Web host through ServerConfig.webExtensionAssets.

Production Server host configuration may also declare `webExtensionAssets`. Each entry contains a `reference` (such as `ops/web`), the reviewed candidate's `candidateFingerprint`, asset `root`, and `files` with `id/file/mediaType/sha256`. Relative roots resolve from the host project root; entries still use logical IDs. This configuration comes from the host and is not automatically read from plugin Manifests, Agent Plugins, chat content or arbitrary remote URLs. The review list may reference a candidate prepared for installation in the supply catalog, but actual admission and every read compare only against the active `ContributionLease.candidateFingerprint`. `registry.getCatalogEntry(id)` cannot prove the currently running identity. Each SHA-256 must match a reviewed build artifact; rehashing an arbitrary current file at runtime does not authorize it.

When replacement by B fails and A is still running, the desired catalog (supply management catalog) may describe target B while the actual Lease still belongs to A. Review of B cannot admit A; A's existing valid review and static authorization remain usable. Successful replacement, disablement and uninstall revoke through the original Lease signal; even candidates with the same version cannot inherit authorization if they differ. A fingerprint is not a security grant: host review, byte digest and generation checks remain required without adding runtime state.

The running Web and TUI catalogs discover contributions from actual contributions in the existing Registry snapshot, then resolve valid Leases. They do not enumerate running views, renderers or commands from the desired catalog. Thus if a failed replacement changes the contribution set, A's valid UI and commands remain, inactive B is not displayed and A's mount is not erroneously revoked. Only after successful replacement is A removed through the original signal and the new candidate projected.

Embedded hosts call `createWebExtensionAssetResolver(project, reviews, projectRoot)` and pass the result to `ServerConfig.webExtensionAssets`; the production startup entry uses the same function. It accepts only a fixed review list and is bound to the Project at creation. A resolver/grant for another Project or a custom dynamic callback cannot bypass this constraint. Existing startup authorization with `authorizeWebExtensionAssets` remains suitable for code composition; both share validation, asset snapshots and Lease consumption.

The review list does not require the Extension to be active at Server startup. The first catalog/asset request resolves a valid Lease in the existing Registry and reads one bounded snapshot after the exact candidate and file digests match; concurrent requests share the admission result. Subsequent enablement, disablement, uninstall, configuration changes and catalog synchronization follow existing Registry events/SSE without separate polling, lifecycle or event sequence numbers. Old URLs become invalid immediately on disablement or candidate replacement, and the browser releases registered content. Re-enabling the original candidate creates a new generation using the originally reviewed bytes. Uninstalled, disabled, digest-mismatched or candidate-mismatched entries do not receive assets; active but unauthorized contributions show diagnostics without blocking others.

Changing this host review list requires recomposition/restart; hot changes to host trust configuration and a marketplace management interface are not provided here. Enabling, disabling or installing a running Extension does not require restart. Revoke a running Extension using the existing Registry disable/uninstall operations; Agent Plugin resource trust cannot replace these code authorizations.

A separate AdminWebContributionRegistry is neither needed nor appropriate. The administration domain's `webContributions` still permits declarative metadata only and forbids embedded component/module/react/render/code. Executable UI must use a code Extension and explicit asset authorization.

## Minimal Web author shape

The Extension's `web.extension` factory returns data:

```ts
{ entry: 'main', items: [
  { id: 'ops', kind: 'panel', title: 'Ops', scope: 'application' },
] }
```

A separate browser entry point:

```ts
import type { WebExtensionModule } from '@cortx-ai/client/web-extension';

export const activate: WebExtensionModule['activate'] = host => {
  host.register('ops', ({ element, signal, projection, command }) => {
    const button = document.createElement('button');
    button.textContent = projection.sessionId ?? 'Ops';
    button.addEventListener('click', () => { void command('/inspect'); }, { signal });
    element.append(button);
    return {
      update(next) { button.textContent = next.sessionId ?? 'Ops'; },
      dispose() { element.replaceChildren(); },
    };
  });
};
```

`/inspect` must be supplied by the existing `runtime.command`; do not register the business handler again in the browser. `configure(configuration)` calls the existing plugin.configure with owner/generation, and Server adds the original Registry revision CAS. Stale-generation closures cannot write. The ordinary plugin administration page does not need a UI generation header; this is not a second configuration protocol.

Build, for example, with `bun build web.ts --target browser --format esm --outfile dist/web.js`. Bundle framework code yourself; runtime npm installation, bare module resolution, path scanning, remote URLs and arbitrary dynamic chunks are forbidden. The host does not compile code on request. Bare imports or chunks that cannot resolve in a Blob module environment produce a load-failure diagnostic for the contribution, with no fallback to an arbitrary network loader.

Host-authorized files use fixed logical IDs: `{ root: assetsRoot, files: [{ id: 'main', file: 'web.js', mediaType: 'text/javascript' }] }`. The entry is an ID, not a path. Other controlled files are obtained as scoped Blob URLs through `context.asset(id)` and may be assigned to `<link rel="stylesheet">`, `<img>` and similar elements. External fonts should use the same mechanism; do not assume relative URLs in CSS resolve. JavaScript/CSS/png/jpeg/webp/woff2 are supported; HTML, sourcemaps and arbitrary MIME types are not.

Browser requests always use Authorization Bearer; credentials do not enter asset URLs. Server authorizes by project ownership and contribution allowlist, then checks exact path, media type, byte count, SHA-256 and current generation after download. Limits are 4 MiB per file, 8 MiB and 32 files per Extension; files are read as immutable snapshots on authorization. Rewriting disk files does not replace authorized bytes; a new installation artifact with the same ID does not automatically inherit old authorization.

Deployment CSP must at minimum allow host Blob ESM: `script-src 'self' blob:`. When CSS, images or fonts use Blob URLs, also allow the corresponding `style-src`/`img-src`/`font-src`; allow connections only to actual Server origins. Do not enable arbitrary origins for convenience or put API keys in query strings. The example fixture's CSP is a same-origin test policy and does not automatically override a production site's deployment policy.

## Lifecycle and conflicts

The application root remains during Session switches and receives the latest projection; the session root is invalidated and remounted with the Session. Owner generation replacement, disablement, uninstall and host closure revoke the signal and clean up registered disposers, listeners, independent DOM roots and Blob URLs. With React StrictMode or late asynchronous mounts, each effect uses its own DOM container so old cleanup cannot clear a new root.

Asynchronous load/mount/update operations have timeouts. An individual failure falls back to the original message or an error placeholder without blocking other contributions. Cleanup runs separately with a bound and reports failures as diagnostics. Network disconnection makes the old API immediately unusable; transient disconnection reconnects with bounded backoff, definite 4xx rejection stops retries until the host is reopened. Closure waits for the existing SSE reader to settle.

All conflicts on the same command name, message role or tool match are rejected; load order does not pick a winner. Conflicts are decided in the host's global projection before principal filtering. A hidden owner does not make an otherwise conflicting command available again or leak its diagnostic identity. TUI publishes a batch together after asynchronous factories finish, avoiding transient first-wins behavior.

This is **trusted code execution**, not a sandbox. The host can revoke only supplied APIs and registered resources; it cannot unload the ESM cache, forcibly terminate malicious loops or reclaim global side effects attached by authors to window/process. Authors must use signal, defer/dispose and their framework's own unmount. Reliable hot-unload cannot be guaranteed for complex global side effects.

## Finite interactions

Tool execute/prepare reuse `ctx.ui.interact(input, { signal, timeoutMs })`. Confirm returns a boolean; select returns an option ID; input returns a string; notify returns null on acknowledgement. Results may also be cancelled, unavailable, aborted, timeout or failed. These are not stringified approvals; `"yes"` cannot bypass tool_approval.

ProjectDomain writes tool provenance into read-only `Tool.contribution` through the existing contribution lease. Requests carry the current session/run/toolCall and that owner/generation; model tool definitions do not include this field. It is diagnostic ownership of the target tool, not a permission or the identity of the lifecycle caller during prepare. Contribution revocation cancels pending questions through the existing lease → run scope → controller chain, without an extra registry.

Nested sub-agents borrow the parent's `ctx.ui` without creating another pending map; typed requests do not pass through the old string approval bridge. Request ownership displays the parent session/run/toolCallId; the sub-agent remains linked by the existing child lifecycle/events and must not be described as a separate child-session interaction. The child tool signal, caller signal and parent port deadline jointly constrain the request. If the parent run has ended or its port is revoked, background sub-agents return aborted/unavailable and cannot continue using the invalid UI. When a real `ctx.ui` exists, its `hasUI:false` is not overridden by an askUser function; only explicit legacy askUser consumers with no port retain the original string bridge.

Pending requests, requestId and results remain managed by the existing Core/Runtime controller; duplicate, stale-generation or late answers do not settle twice. Detaching the last real UI host terminates the wait. An ordinary SSE log observer is not a UI and must explicitly use `interaction=finite-v1`. Web `activate→send` and Remote TUI prompts after subscription wait for the real stream to attach; stream rejection, closure or session switching does not silently send a late message.

Currently `launchAgent({ prompt })` starts automatically at creation, so the first turn may precede UI attachment and receive unavailable. The product loop for this entry point belongs to the prior revision and cannot be claimed covered by this host acceptance. Use create→attach→prompt when interaction must be available; headless calls do not wait for UI and do not change the existing launch semantics.

## Verification and materials

`test:ui-contributions` is a focused behavior test; `openapi:ui` generates catalog, SSE, asset, command, configuration and answer contracts from actual source types; `test:package` checks Web/TUI author types in an independent tarball and the headless closure without UI dependencies. `test:ui-browser` is the real browser acceptance entry point; see the [browser acceptance document](ui-host-browser-acceptance.md) for steps. Successful startup must not be treated as acceptance. Final delivery still requires independent review on a pinned commit, original functionality regression and real browser/Ink evidence.
