# Web Action Proposal Review

The Review panel brings together the current session's changes, tests, warnings, Artifacts, and pending Proposals. Ordinary chat questions, tool Allow/Deny, and Proposals are different interactions; answering `yes` does not approve a Proposal.

## What can be reviewed before approval

Selecting “Review action…” only opens details; it does not send authorization. The window uses the existing read-only Proposal projection and displays the action, original arguments, impact, resource revisions, destination, outbound policy, initiator and principal, expiration, Proposal ID, and actionHash. Arguments are escaped as text, not executable HTML.

“Approve once” calls the existing `/action-proposals/:id/approve` with this Proposal's original actionHash. The server authenticates identity rather than accepting an identity asserted by the page. It continues to check ownership, argument binding, workspace revision, expiration, and single-execution state. The UI does not establish another authorization protocol.

Cancel only closes the details; it neither approves nor revokes the server Proposal. Incomplete or expired information cannot be approved for the first time; failed, executing, and similar states are view-only. If approval has been persisted but execution has not started, the `approved` state offers “Resume approved action”, using the original Proposal and binding without recreating authorization. Keyboard confirmation, double-click prevention, and dialog focus use existing components and local pending state; opening puts focus on the summary heading to avoid scrolling directly to the approval button.

## Failure and recovery

A failed request retains the original details and error in the window. A lost response does not mean the action did not execute: “Retry this same Proposal” submits the same Proposal ID and hash without creating a replacement. If the server already executed it, it returns the original receipt without repeating side effects; otherwise the original approval and expiration still apply, and an unknown execution failure cannot be replayed automatically. When a previous attempt committed a receipt, that receipt can be recovered even after approval expires.

Expiration limits admission to new execution only. An action already changed to `executing` by CAS is not changed to `expired` by a later retry after expiration: the same process waits for the original execution and a separate server instance waits for its persisted receipt. Both first verify the complete binding and do not call the executor a second time. Cross-instance file repository tests cover this. An uncertain execution result is not automatically re-executed.

After approval succeeds, fetch Review again. The panel displays refresh failures without treating them as evidence that the action did not execute. There is no automatic re-execution guarantee across restart or loss of server receipts.

## Switching sessions

ChangesController maintains only a display snapshot. A project/session selection change immediately clears the old snapshot; selection generations and ordering of requests of the same kind prevent late Review, Changes, or error responses from overwriting the new selection. Leaving and closing also invalidate them. Accepted server actions are not presented as cancelled merely because the page changed. An old session's action callback cannot start execution under a new selection.

Review also checks display scope against response scope; errors are checked against the controller snapshot scope and the panel owning the operation. Neither cross-session switches nor the first frame when switching Review/Changes in the same session flashes another panel's error or an old diff. The detail component is bound to the session and complete Proposal projection. A different session or changed arguments do not reuse old dialog state; completion of an old Changes action does not trigger automatic refresh after a switch.

## Reproducible boundary

`bun --no-env-file run test:web-review` uses an isolated Server, real Changes/Proposal/authentication/Repository CAS APIs, and controlled local workspace capability that actually writes temporary files; it does not operate on user repositories. It covers cancellation, escaping, double clicks, concurrency between two independent browser clients, lost responses after completion, interrupted responses during execution with retry after expiration, different identities, changed arguments, expiration, ordinary questions, recovery of an approved state after refresh, and late responses after session switching. The browser fixture's Proposal repository is in memory and does not claim to verify disk persistence after process restart.

This verifies authorization and browser consumption; the controlled workspace capability does not stand in for an official Git executor test. Concurrency uses separate browser contexts to avoid headless focus emulation retaining SSE for multiple pages in one HTTP/1 connection pool; it does not replace native shared-profile multi-tab acceptance. The source-generated Review HTTP schema is separately verified by real socket contract tests.
