# Web Administration Entry Points and Asynchronous Operation Boundaries

This document describes Web administration entry points and asynchronous result boundaries. Provider, resource Plugin, and Extension each have separate focused browser tests; see [Web release verification](../web-release-and-recovery.md) for the complete composition entry point and evidence rules. Results with a locally controlled Provider do not establish that every real provider or production environment passed.

## Entry points

| Action | Entry point and behavior |
| --- | --- |
| Initial Provider configuration | With no Provider inventory, first launch guides the user to the normal Capabilities page without a separate administration modal. Failure retains non-secret input and clears attempted credentials. |
| Add another Provider | Capabilities → Add Provider reuses the same configuration form. Existing unhealthy, disabled, or credential-revoked Providers retain their administration entry point instead of returning to initial setup. |
| Change a Provider address | The card lists the old and new destinations; reusing stored credentials requires an explicit checkbox confirmation. Changing the address again clears that confirmation. |
| Agent resource Plugin | The separate Agent Plugins area in Capabilities operates on the existing resource plugin inventory. Resource trust does not authorize loading host code. |
| Host code Extension | The Extensions inventory and installation entry point in Capabilities follow the existing host lifecycle contract; the internal protocol's plugin name does not make it another resource plugin. |
| Layered settings | Settings → Global / Project / Session displays only effective values returned by Server. Changing scope rebinds drafts instead of presenting global command results as project results. |
| Diagnostics and extension settings | Settings retains full recovery, severity, boundedDetails, credential storage warnings, and ExtensionSettings. The duplicate AdminSurface was removed without removing its unique information. |

“Configured” and “available” are judged separately. Home requires an enabled, configured, healthy Provider with a corresponding healthy model in inventory; unknown or merely configured is not treated as verified available.

## Requests and results

AdminController remains a remote projection without a new execution ledger. Each command retains the existing commandId retry mechanism. Profile, scope, request generation, and snapshot revision jointly constrain which results can update the current UI; accepted server actions are not claimed to be cancelled because of page switches.

- Scope/profile changes clear old inventory and prohibit commands based on it while loading.
- Same-scope refresh retains the current component and unsubmitted drafts, disabling the form while loading. Failure does not silently clear drafts.
- If refresh precedes an accepted action's commit, a successful action still latest under the same transport and scope triggers another inventory read without replaying the command. If the action succeeds but readback fails, retain the committed fact and show the read error; do not conflate both as one failure.
- Late successes or failures cannot overwrite a new profile/scope or reopen a closed Controller.
- Command inventory returned for another profile is rejected. If a command's effectiveScope differs from the current scope, reread the current scope rather than relabeling returned data.
- Only a succeeded Operation triggers post-success draft clearing or form closure. Failed, running, cancelled, or approval-pending Proposal states are reported as they are; an unknown result does not mean there were no side effects.
- Synchronous form reentry prevention and visible busy state have separate responsibilities. Neither replaces Server idempotency, authorization, or revision checks.

## Verification

After building, run `bun --no-env-file run test:web-admin`. The test creates its own Server, storage, workspace, local Synax Provider, and browser without user configuration or paid models; on exit it cleans up only its own resources.

Actual browser coverage includes recovery from initial setup failure, one request on double click, a second Provider, form retention and credential clearing for error envelopes, destination confirmation, complete diagnostics entry points, late cross-scope responses, draft retention on successful/failed refresh, final inventory after refresh during execution, and returning Home after configuration to create a session and actually stream a response. The accepted-but-failed frontend branch is verified by injecting a response after a real request; it is not evidence of backend execution failure.

Controller unit tests additionally cover concurrent command ordering, slow profile switching, late completion after closure, and rereading project scope after a global result. Resource Plugin, Extension, and official contribution consumption are separately verified by `test:web-plugins`, `test:web-extensions`, and the full release entry point; the Admin form test cannot replace them.

## Provider backend wiring

Production wiring uses the existing Synax candidate preparation, probe, and commit/cancel APIs: a failed validation does not first replace the old live instance. Disabling, credential revocation, and deletion revoke the corresponding live capability; the model catalog reads current availability facts. See [Provider administration](../provider-administration.md) for pending state after failure, exact secret versions, and restart recovery boundaries. Web consumes these facts without copying the Provider host or fabricating health state.
