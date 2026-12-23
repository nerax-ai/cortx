# Web Agent Resource Plugins and Session Selection

## User paths

Agent Plugins in Capabilities manages Agent resources, not host code Extensions. Users can install pinned snapshots from allowed directories or HTTPS Git sources; inspect format, source, revision/commit, content fingerprint, and diagnostics; select resources; trust the current fingerprint; enable, disable, update, revoke trust, and uninstall. Installation does not automatically grant trust or establish that a Hook/MCP executor is authorized or running.

The Resources menu in the session composer offers two actions:

- Check a resource Plugin to update the current session's resource selection; show the actual result after Server acceptance. Further selection changes are disabled while executing or while a previous selection is saving.
- Select an Agent to stage it for launch, then enter a task to start a new session bound to that resource. It is not an extension host or another AgentSpec protocol.

The menu uses the existing Base UI Popover. Escape closes it and returns focus to the trigger; clicking outside closes it. Switching sessions rebuilds the resource menu for that session without retaining the previous session's open or pending-button state.

## Single source of state

The App no longer stores separate optimistic copies of tool mode, approval mode, and plugin selection; it reads them directly from the Client session projection. Failures still use the original error channel and do not roll a previous session's `previous` value back into a new session.

If a live notification makes the session mutation response stale first, the Client waits for a full post-command state readback before finishing the mutation, preventing the next checkbox action from overwriting a successful selection based on an old array. Readback retries at most twice; failure explicitly reports “Change succeeded, refresh failed” without resending the mutation. After switching sessions or closing, the old display is not refreshed.

The skills list is still read asynchronously and returned data carries display ownership: session, connection generation, Runtime incarnation, selected plugins, and plugin content/selection/enabled/trust state. Data is not shown if ownership does not match the current state. Reactivating the same session rereads it even if React batches intermediate connection states. A departed request cannot rewrite the current skills list or error.

SessionController resource refresh updates the model, tool configuration, Agent, and Plugin catalogs. Each catalog accepts successes independently; a failed catalog retains previous data and reports partial refresh failure. A model service failure does not hide a completed Plugin installation or uninstall. Request generations and Controller lifecycle determine which response can commit; earlier responses or responses after closure cannot overwrite new inventory. This adds no persistent state or second execution ledger, and does not promise that the Server's static model catalog has become dynamic.

Management forms synchronously prevent double clicks and disable editing during actions. Action success and subsequent inventory refresh failure are reported separately; inventory read failure must not encourage repeated installation or uninstall. Existing session prompt snapshots remain, and uninstall does not delete the original plugin source or session history.

## Evidence and boundaries

After building, run `bun --no-env-file run test:web-plugins`. The browser installs a Claude-format resource plugin in its own isolated Server/workspace and verifies installation deduplication, default lack of trust, exact-fingerprint trust, resource selection, enable/disable, and trust revocation. It then verifies isolation of late failures between two sessions, keyboard closure, Agent launch and increments before termination, update fingerprint revocation of old trust, and source retention after uninstall.

This is evidence of resource management and consumption, not comprehensive acceptance of all third-party Plugin compatibility, declarative Hooks, MCP, or arbitrary code Extensions. Actual support and reasons for disabling remain governed by Server inventory and diagnostics; Extension execution isolation, contribution panels, and uninstall cleanup are verified separately.
