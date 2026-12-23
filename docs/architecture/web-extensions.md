# Web Code Extensions: Management and Contribution Lifecycle

An Extension is a Nerax plugin that adds code capabilities to the host; an Agent Plugin is a resource package such as skills, agents, hooks, or MCP. They use different installation, authorization, and execution contracts. Trusting a resource Plugin does not authorize execution of Extension JavaScript.

## User entry points

- Tools / Capabilities: view the Extension inventory projected from the existing Registry, and enable, disable, update, or uninstall.
- Panels at the top of a session: open author-contributed panels or views.
- Extension commands: execute existing Runtime commands; each command prevents repeat clicks until its current request completes.
- Settings: mount author-contributed settings views and submit through existing configuration commands. Whether changes have taken effect depends on the new generation and Registry state.
- Messages and tool results: match available author renderers. On load or execution failure, retain the default display; do not treat model data as HTML.

Panels use the existing WebExtensionRuntime without adding browser DI or a plugin host. The host loads only preauthorized static assets bound to a candidate fingerprint; requests still require the current identity and contribution generation, and bytes are integrity-checked. Missing asset authorization does not automatically permit execution merely because a plugin exists in the Registry.

## Single source of truth and cleanup

Registry is the sole source of truth for code Extension inventory and lifecycle. Admin retains its own declarative configuration, Providers, operations, and historical receipts. Lifecycle operations no longer additionally cache Registry Plugin snapshots, preventing new operations from leaving stale “healthy/enabled” copies after uninstall. Declarative records created by `capability.upsert`, including catalog sources, remain managed by Admin and cannot be deleted as Registry caches.

Older versions did not record ownership of snapshots and self-managed declarations, so `kind/source` alone cannot safely distinguish them. Historical rows and receipts are retained without speculative cleanup; legacy copies may still appear and their source must be verified before cleanup. This fix does not claim automatic migration of all historical data.

Command buttons bind requests to project, author, contribution ID, and generation. Before sending, verify that the complete identity remains in the current catalog; a same-name replacement cannot receive an old button's click. Synchronous pending prevents double clicks. Removing or replacing a contribution cancels the request held by that button, and an old failure cannot write into the new button. On project or connection change, immediately hide a mismatched host projection without waiting for effect replacement. The server still owns contribution lease revocation and execution cancellation; frontend cancellation does not imply arbitrary external side effects were rolled back.

Extension mount DOM, event listeners, CSS/Blob, and requests follow existing scoped cleanup. Disabling or uninstalling revokes contributions; late assets cannot remount. Trusted code is not sandboxed: the host does not promise to clear global side effects created by malicious modules or the browser ESM cache.

## Verification boundaries

After building, run `bun --no-env-file run test:web-extensions` using the original App, an isolated real Server, and authorized prebuilt ESM/CSS from the test author. Coverage includes panel/style loading, real command execution and double-click prevention, settings generation restart, in-flight command cancellation on disable, DOM/Blob cleanup, late assets, failed panels not blocking sessions, and uninstall preserving session and project files.

This verifies code contributions in the workbench, not third-party marketplace installation, safety of every author's modules, arbitrary platform font support, or production acceptance. Public package consumption of pinned official examples and the complete Web release matrix still require separate acceptance; this isolated author cannot replace them.

### Installing from source

`Install Extension` in Capabilities submits installation directly to the existing unified management API. It has no separate permission review or source preview and must not be called “inspect and install”. The server rechecks current identity, source path, digest, and execution authorization. Installed does not mean healthy: sources without review authorization or an available isolated Worker should display failure/diagnostics and must not fall back to host-process execution.

After building, run `bun --no-env-file run test:web-source-extensions` in a temporary XDG using the real filesystem Registry, production secure loader, and original Web page. Only test-owned sources with precisely pre-reviewed digests may load in-process. Coverage includes out-of-bounds rejection, actual installation and commands, enable/disable generations, execution rejection for unreviewed sources, and uninstall cleanup preserving sessions and original files. It does not pass off in-memory registration as source installation or a fake Worker as proof of isolation.

Source installation and Web asset admission remain separate steps; this test does not claim automatic UI panel access after installing an arbitrary directory. Assets must pass the existing host review contract and cannot load automatically because an Extension is installed or a resource Plugin is trusted.
