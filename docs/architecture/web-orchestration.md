# Web Orchestration and Asynchronous Operation Boundaries

## Entry points

Planning in the workspace panel menu opens one orchestration panel containing Goal & Plan, Template Library, Workflows, and Automations. Agents opens the child-session panel. The sidebar retains the two Project → Session levels; plans, workflows, and automations are not a third navigation level.

- Goal & Plan: save session goals, create and review plans, update steps, and complete plans; read Runtime's persisted records after refresh.
- Template Library: create project or global templates, search, and apply them as ordinary Sessions. A successful result closes the panel and enters the new session only if the panel that initiated it still exists.
- Workflows: save definitions, start in the current Session, show Operation status, and execute corresponding controls.
- Automations: create drafts, activate, pause, explicitly execute, and view history. The current `session_created` means only that an ordinary Session was created; it does not mean the model has executed or completed work.
- Agents: create independent child sessions with explicit authorization boundaries, message them, stop them, and enter conversations. Parent and child sessions have their own histories and states.

## Request ownership

Client controllers own response attribution and revision merging for projects, sessions, and child sessions; pages do not copy the command ledger or run state. `usePanelAction` handles only local panel behavior: synchronously preventing duplicate submissions, showing busy/failure state, and using lifecycle generations to decide whether subsequent actions still belong to the current panel.

Closing a panel or switching sessions does not undo operations already accepted by the server. A late success is still a success, but the old panel cannot reselect the old project, start another query, clear a new draft, or take back navigation. Reopening recovers results from authoritative lists. Failures display the original error and retain input; retries continue to use Client command identity semantics.

Child session creation and message completion clear only input matching the submitted value, retaining new drafts entered while waiting. Plan titles use authoritative content as their initial value after asynchronous loading, without overwriting a draft the user has already entered.

Process polling rechecks whether its effect is still valid after the list returns and reads only Operations belonging to the current project and Session. Old polling cannot take process IDs from a new selection and request them against the old session.

## Verification

`bun --no-env-file run test:web-orchestration` first completes a production build, then starts an isolated Server, pinned file Provider, and real browser; it does not connect to user services or read user configuration. It covers persisted operations, ordinary Session navigation, real delayed responses, subsequent requests after closure, duplicate submission, slow queries, and new draft protection.

Delayed-response tests forward real requests and hold real responses, without fabricating success data. Production asset hashes, network records, and screenshots cover only the isolated fixture. Passing this focused test does not establish full Web release acceptance, real model scheduling, or production deployment.
