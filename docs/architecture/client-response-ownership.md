# Client Asynchronous Response Ownership

Runtime and Server remain the sources of resource facts. Client controllers maintain only immutable projections of the current selection, without a separate execution ledger or cancelling accepted server commands when the page changes.

## Selection and closure

- Orchestration uses Project and Session generations; Operations uses Project + Session generations; Agents uses Project + parent Session generations and separately tracks child context selection.
- Clear the relevant old projection immediately on switching. A→B→A is also a new selection; comparing only the final ID is insufficient.
- Old requests still return their real result or error to their original callers, but cannot change the current snapshot, error, or loading state. Publication is also prohibited after a controller closes.
- Template, workflow, and automation lists each retain request sequence numbers; when same-project refresh or search responses arrive out of order, the latest request wins. Project commands publish only to projections still belonging to that project; global resources retain global inheritance semantics.
- `updateTemplate` and `updateWorkflow` have no project argument, so they resolve resource scope from loaded lists. Unloaded resources can still execute and return the real result to the caller, but cannot publish success, failure, or loading state to the current project. Unknown scope does not mean a global resource, and no separate resource-ownership inventory is added.

## Refresh and command interleaving

Capture the current projection as a comparison baseline when a read starts, then merge by resource identity and revision when it returns. An old list cannot erase a process or child session just created during the read, and a Goal update does not discard valid Plan updates from the entire response. Missing resources without concurrent local changes are removed according to the server result rather than retaining deleted entries forever. Commands accepted during the initial context load also retain their confirmed resources and merge with the read result. Operations additionally checks output sequence numbers to prevent older output at the same revision from rolling back progress. Explicitly clearing Browser preview invalidates its in-flight creation.

These are local projection guards, not cross-resource transactions or a global response ordering protocol. Return values remain the actual results of each request. Callers continuing navigation or starting another request after `await` must also check whether their effect has unmounted or the selection changed. In particular, old polling must not read a new snapshot and then issue a request using old Session arguments.

## Command identity

The three controllers reuse existing `ClientCommandReceipts` and settle only their own `commandId`. A late duplicate response with the same arguments cannot delete the ID of a later new intent. This does not change the wire protocol for these use cases or describe the finite server receipt retention period as permanent exactly-once execution.

## Verification

`packages/client/tests/controller-selection-races.test.ts` uses controlled asynchronous transport to cover cross-project and session ABA, closure, late success/failure, reversed list responses, command/refresh interleaving, preview clearing, and command ID settlement. orchestration browser test covers acceptance of real delayed Web HTTP responses; passing unit tests do not replace browser verification.
