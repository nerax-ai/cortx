# Browser preview composition verification

The default Server uses `http://preview.localhost:<port>`; preview content is served on a separate token subdomain and must not become same-origin with the workbench. When creating a random-port listener, pass its actual port to `createServerRuntime`; do not infer it from an untrusted Host header. Non-local deployments must configure a dedicated HTTPS origin.

`bun --no-env-file run test:api-contract` includes source-generated contract, route and authorization tests; `bun --no-env-file run typecheck:api-contract` also type-checks the real composition test.

Full socket acceptance has a separate explicit entry point:

```sh
bun --no-env-file run build
bun --no-env-file run test:browser-preview-composition
```

This requires `workspace-tools/dist/index.js` in the sibling `cortx-plugins`, pinned and built according to the delivery record, and its declared Nerax/Synax/SDK installation dependencies. Build the official package using its repository's build/pack verification process; do not copy an old dist from another workspace. Cortx default unit tests do not implicitly build or depend on that separate repository.

The official restricted process and listener ownership proof have so far been fully verified only with available macOS Seatbelt in a non-root environment. The Linux restricted runner remains explicitly unavailable because an audited namespace/seccomp configuration is missing; Windows also lacks a corresponding verified implementation. Skipping tests does not establish cross-platform support: when prerequisites are unmet, the explicit composition command fails, and the failure and platform explanation must be retained. Passing Linux file-service CI does not establish that the Terminal/Browser path passes.

The composition test starts its own random port, temporary workspace and real official restricted process, creates a preview through the real Server and Client, and verifies root and nested resources, query parameters, GET/HEAD, response schema, CSP, credential stripping, rejection of invalid protocols, targets and identities, and cross-principal and cross-session rejection. Finally it releases all its own resources. It does not access the user's workbench, configuration or sessions.

In OpenAPI, `/` GET/HEAD is on the dedicated token origin; arbitrary descendant paths are explicitly described by `x-cortx-preview-proxy`. A normal path parameter must not be treated as a wildcard supporting slashes. Callers should consume the actual `binding.proxyUrl` and resolve paths on the same origin; this extension is not a new product HTTP endpoint.

Known limits: the official Provider still throws an ordinary error for a valid loopback listener outside the specified process tree. HTTP rejects it but currently returns 500; not all ownership rejections can be claimed to be normalized to 403. Bound process ownership is checked at creation; subsequent token requests are constrained by TTL and fixed endpoint, without a claim of continuous revalidation. Real browser Terminal→BrowserPane, error presentation and complete Web release acceptance are independently tested by the Web task.

## Web user path

Start a restricted process in the Session Terminal, then use Open local URL safely to open that process's own listening address. Browser uses the returned dedicated preview URL; it must not directly embed the upstream instead. If the page refuses embedding, retain the isolated tab entry point. Retry displays a busy state and prevents double clicks; failures show the Client's actual error rather than suppressing feedback. Close preview only clears the preview, not the process; a late retry response after closure must not reopen the panel.

The entry point in the existing Playwright suite: build first, then run `bun --no-env-file run test:web-browser-preview`; strict types are covered by `typecheck:web-browser`. The test creates its own temporary project, random port, real official restricted process and production Web bundle. It covers nested paths/query, secure iframe attributes, upstream refusal to embed, real 401 retry failure, double-click prevention/recovery, closure and late responses, plus retained terminal output after idle polling and cancellation. Screenshots, network status and results are written to `CORTX_E2E_OUTPUT` (default `output/playwright/browser-preview`); finally it closes its own resources.

Additional real interleavings hold a Terminal list response and release it while Browser retry is in progress or after it fails: completion of another Operation must neither release the Retry lock early nor clear the retry error. Request busy/error state belongs only to the current preview request; binding and process state still come from the Client. Closure, switching and unmounting invalidate UI writes from old requests. The title bar reserves space for the outer close button, and real button-boundary assertions prevent the two close targets from overlapping.

These eight scenarios remain focused regressions; they do not replace the complete Web release driver, Provider lifecycle, dynamic Extension assets or overall four-size acceptance. The test's controlled error responses come from the real Server, and response latches control timing only; it does not access the user's port 5173 or real configuration.
