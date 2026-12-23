# Web Project Knowledge

Choose Knowledge in the session workspace panel menu to read the currently authorized project's instructions, repository summary, environment documentation, common commands, and Wiki. Content comes from the existing Runtime knowledge service and restricted file Provider; no new knowledge inventory is created.

The page supports switching sections, filtering by title or content, and manual refresh. Source paths appear with the content, and refreshing does not clear the filter. Repository text is displayed as untrusted Markdown; scripts do not execute as page code, and displaying a command does not execute it. An empty state appears when no readable material is available.

Initial reads, Refresh, and Retry use the same exception handling entry point. The existing WorkbenchController projects failures as errors; the page retains the last safe content and shows an explicit Retry action. Callbacks consume Promise rejections already presented to the user so recoverable errors do not become unhandled browser exceptions. Success refreshes the error state without adding a local copy of error or run state.

The production browser test `bun --no-env-file run test:web-knowledge` writes instructions, README, package scripts, and docs in an isolated project, reads all sections for real, and verifies filtering, safe display, source updates, recovery after two real HTTP 401 responses, retention of content and filter, and absence of pageerror. It does not read user workspaces or private configuration. This focused test does not replace full Web release acceptance.
