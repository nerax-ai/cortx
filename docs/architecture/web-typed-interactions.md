# Web Typed Interactions and Answer Recovery

An Extension can request confirm, select, input, and notify through the existing `InteractionPort`. The workbench displays the current pending request from the same SessionController, without a separate queue or run state center. These answers do not grant tool execution, file writing, or administration permissions; ordinary questions, tool approvals, and Proposals continue to use their respective existing contracts.

## Submission and failure

- A synchronous lock prevents rapid duplicate submissions; answers and buttons are disabled during network requests.
- Failure retains the original answer and shows the actual error. A different answer cannot silently create another command at this point.
- “Check original answer result” reuses the original commandId and incarnation to read the original result in retry-only mode, without repeating unknown side effects.
- “Resubmit…” requires confirmation again. Before sending, read the current Session from the server and check the request content, runtime instance, and selection ownership. Reject if the request ended, its content changed, or the session changed; an old UI cannot approve it.
- The dialog lifecycle is bounded by Session, runtime incarnation, and the complete request. Old completions or failures after unmount cannot write into another request; callbacks from old pages also check current ownership.
- Requests are compared using the same stable JSON fingerprint: object field order does not change identity, while array order and actual content changes do. SSE/HTTP field reordering does not clear drafts, failed answers, or resubmission confirmation.

Cancellation returns typed `cancelled`, no returns boolean false, selection returns the option ID, and notification confirmation returns null; these values are not conflated with string yes/no. A command already sent is not interpreted as unexecuted or automatically rolled back when the frontend unmounts.

## Verification

`bun --no-env-file run test:web-interactions` verifies double clicks, disabled editing, original receipt checks, explicit new intent, all four interaction types and cancellation, and late failures after session switches in an isolated real Server, local Synax, and original App. Client unit tests cover changed request content, consumed requests, Runtime restart, and switching during readback. All tests use their own data and do not access user projects or real Providers.

These results do not replace Proposal identity/parameter approval, production deployment, or full Web release acceptance.
