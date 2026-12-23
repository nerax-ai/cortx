# Provider, dynamic extensions and the continuous primary flow

## Changes

- Consume Provider candidate probing before publication, credential versions and instance revocation. Initial configuration supplies a real upstream model ID and explicitly confirms that verification makes one small generation request, which may incur charges. Failure clears credentials while retaining other fields; configured does not mean healthy.
- Consume existing Project/Lease dynamic asset resolver and actual running contribution projection. Server-pinned, reviewed candidates can be enabled after startup and Web updates through the existing SSE. Code trust is not automatically granted to resource Plugins or arbitrary URLs.
- The sub-session panel's Esc listener is installed on mount and removed on unmount. The panel can still be closed when a sub-operation refresh moves focus to the body; an overlaying search or command dialog handles Esc first. The sub-session and orchestration panels share the existing entry point and are mutually exclusive, rather than opening two overlapping workspaces from the command palette. Closing the panel does not cancel the server-side sub-session.
- Add `test:web-primary`: one parent Session continuously performs Provider health, project creation, incremental messages, file editing and saving, tool approval, real Git diff/review, restricted terminal inspection, follow-up, sub-session, completion, and continuation after refresh. It no longer uses the meaning of the Task intermediate layer.

## Verification entry points

`test:web-admin` uses an isolated local Synax Provider and performs real prepare/commit/remove operations. A failed model probe must not become healthy, and the browser retains a retry path. Test credentials belong only to temporary fixtures; no external model is called.

`test:web-extensions` uses the production Web bundle with extensions disabled at Server startup. After enabling them on the real administration page, reviewed panels, CSS and commands are available without a page refresh. It covers configuration generations, double clicks, revocation on disable, late assets, failure isolation and uninstall.

`test:web-primary` creates a random loopback Server, an independent browser and a temporary workspace, and initializes Git in the temporary directory. It first asserts that a partial response is visible before the terminal-state latch is released, then completes the message. File writes are read back from disk, and the terminal performs a real read-only inspection. Every in-session step asserts that the URL still points to the original Session; the final refresh continues the same history. Step results, source fingerprints, HTTP records and screenshots are retained; finally, the test cleans up its own processes and data.

## Release boundaries not covered

These focused tests are not the complete 26AE/4flow/four-size release acceptance, and do not establish verification of the Linux runner, physical process restart, all HTTP contracts/public packages or production. Tool approval in the primary flow does not replace the Action Proposal test. A page refresh in the primary flow must not be presented as a server restart. The complete release driver must still run the relevant focused tests and check the current source; old JSON or manually entered pass markers cannot substitute for execution.
