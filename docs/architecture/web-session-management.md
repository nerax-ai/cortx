# Web Session Management

Project → Session remains a two-level hierarchy. The sidebar and project page share one session menu for renaming, pinning, copying, forking with history, exporting, archiving, restoring, trashing, and permanent deletion. Menus and confirmation dialogs use the existing Base UI, supporting keyboard operation, overlay positioning, focus containment, and focus return after closing, without maintaining a second session state.

- Archiving does not delete Runtime history; find and restore sessions from the project page or global search.
- Copying creates a new session; forking preserves the source history. Both use existing backend APIs and real Session IDs.
- Export includes Session metadata and an Artifact inventory, not a complete conversation history backup.
- Trash retains session records. The current API requires `process.signal`; cancellation or detachment policies for running processes do not replace this permission. If permission is absent, show the backend rejection without automatically expanding permissions.
- Permanent deletion ends the session's runs and deletes Runtime history and Product metadata, but not project files. Read the impact list first and then request explicit confirmation; disable submission if the read fails and show operation failures in the dialog.
- After deleting the current session, select an available session. Deleting another session or a late deletion result must not take over the user's new selection, URL, or draft.
- If the user enters the session being deleted while deletion is pending, return to a valid session when it completes. Closing the menu returns focus to its button; if the row was removed, return focus to the remaining session list or current session instead of the page body.
- Prevent duplicate submissions during creation on the project page; retain the title and show the error on failure. A late page callback must not navigate again after leaving the project.

Local UI controls only menus, forms, and pending request state. Ownership, revision preconditions, identity, and execution permissions remain governed by the existing Client/Server/Runtime contracts. The confirmation dialog is not a new command ledger.

`bun --no-env-file run test:web-sessions` starts an isolated real Server, official Workspace Provider, and browser to verify these actual user paths, including real unauthorized responses, deletion during a run, file retention, and results after refresh. The test account explicitly has the required `process.signal`; the test does not change product default permissions or access user services and sessions. This focused test does not establish acceptance of the whole Web, Linux browsers, or production.
