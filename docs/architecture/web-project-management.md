# Web Project Management

Projects remain the organizational entry point for workspaces, with Sessions directly under each project. There is no intermediate Task layer or new project state center.

## Entry points and behavior

Open a project from the Projects list on Home and use `Project actions` on its page to rename, pin, archive, restore, or move it to Trash. The `Project list` on Home switches between Active, Archived, and Trash, so archived and trashed projects remain discoverable and recoverable. Home and the sidebar show pinned projects first and sort the rest by update time.

These actions call the existing ProductController with the project's `expectedRevision`. The server is the sole source of project state; failures show the actual error instead of treating a button click as success. A failed rename retains the dialog and input for retry. Renaming does not change the project workspace path.

Archiving or moving to Trash changes only project metadata: it does not delete disk files or session history, or stop running Sessions. This scope is clearly shown and confirmed before moving a project to Trash. Existing sessions can be opened again after restoration. This entry point does not offer permanent project deletion or workspace data clearing. Only Active projects can create new Sessions.

## Request and navigation ownership

Project actions and the Home creation form share the local `usePanelAction`: during the same mount it synchronously prevents duplicate submissions, retains drafts on failure, and does not write back to an old UI after unmounting. An old successful response cannot clear a new draft entered while creation is pending.

Adding a project only creates it and updates the list; it does not implicitly open the new project. The existing route selects it after the user clicks it. Home and the sidebar both follow this rule. A late creation response does not take over the current session or change the scope of already open settings. The fact that creation succeeded is not undone.

The controller reuses existing lifecycle and selection guards to handle request results, without adding route generations or special navigation branches for project creation.

## Verification

`bun --no-env-file run test:web-projects` first completes a production build, then verifies the following with an isolated Server, project directory, and real Chromium:

- Rename, pin, recovery after refresh, keyboard menu navigation, and focus return on Escape.
- Archive, trash, list discovery, and restoration, preserving original file bytes and session event history.
- Retention of rename input after a real unauthorized response and successful retry after request permission is restored.
- Only one project creation on repeated clicks in the same frame, retaining a new draft entered while waiting.
- Returning to the original session while a real creation response is delayed; releasing the response does not overwrite the URL, current input, or history.
- Adding a project from the sidebar preserves the current session, URL, and draft; entering settings during Home creation leaves its scope unchanged when the response arrives late.

Controller unit tests also cover five boundaries: retaining the selection, switching to another session, reselecting the current session, stop, and close. All tests use their own fixtures and do not access a user's running Web service or private configuration. This is evidence specific to project management, not acceptance of the entire Web release.
