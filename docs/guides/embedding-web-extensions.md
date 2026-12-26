# Embedding the native Web Extension host

Applications can reuse Cortx's native server and browser hosts without starting the full Cortx product service or creating another UI plugin protocol:

```ts
import { WebExtensionHost, createWebExtensionAssetResolver } from '@cortx-ai/server/web-extension-host';
import { WebExtensionRuntime } from '@cortx-ai/client/web-extension';

const host = new WebExtensionHost(project, createWebExtensionAssetResolver(project, reviews, assetRoot));
const basePath = '/v1/instances/instance-1/ui';
const directory = await host.directory('instance-1', allowedContributions, basePath);
const browser = new WebExtensionRuntime(connection, 'instance-1', {
  basePath,
  configurePath: `${basePath}/configure`,
});
```

`project` is the native ProjectDomain assembled by the application; it does not mean the page must add a Project layer. The host is responsible for establishing an appropriate native scope and authorizing each user or instance. URL and contribution filtering alone do not provide multi-user isolation.

If the application already assembles commands with parameters and instance context through `project.createCommands()`, use `new WebExtensionHost(project, assets, { commands: false })` to host only Web contributions. In this mode the directory does not instantiate commands, and `host.execute()` does not expose them. The application merges the native command snapshot into the directory and calls the retained native handlers through its own authenticated routes, avoiding duplicate factory execution or lost configuration. By default the host still hosts commands as well.

Pass instance configuration for Web factories through `webContributions: [{ use, options }]` in the same constructor options. It is copied at construction and remains subject to the native contribution schema; omitting it leaves an empty configuration. A workspace host can pass the same native contribution configuration through `project.createWorkspaceCapabilityProvider(reference, scope, boundary, options)` without creating another factory protocol.

Mount the directory, `basePath/events`, `basePath/commands`, and `basePath/assets/...` on authenticated routes, delegating asset reads and command execution to `host.asset()` and `host.execute()` respectively. Events use the native directory invalidation notifications; revoke actionable state when the browser disconnects. `configurePath` receives the native `plugin.configure` action and `X-Cortx-UI-Contribution` and `X-Cortx-UI-Generation` headers. The application must validate the caller, current contribution generation, resource version, and configuration permission before using its own unified configuration service. Do not implement this endpoint as an unrestricted plugin administration entry point.

Routes come from application assembly; Plugins and user requests cannot specify them. A custom path must be a canonical same-site path beginning with `/` and at most 2048 characters long, with only URI unreserved characters in each segment. Empty segments, trailing slashes, `.`, `..`, percent encoding, backslashes, whitespace, queries, fragments, and full URLs are rejected. Use platform-generated safe identifiers for dynamic IDs. The SDK's `validateUiHostPath()` uses the same validation as the server and browser; the connection's baseUrl is still configured by the application.

Without custom paths, existing behavior remains: the directory is `/projects/{encodedProjectId}/ui` and the configuration action is `/api/plugins/actions`. Existing Cortx consumers need no changes.

Public subpaths do not bypass asset admission: a reviewed execution identity, file digest, and pinned bytes are required, and the browser still validates the path, media type, size, SHA-256, and generation. Revocation closes associated Effects and invalidates old handles. Trusted UI code has page permissions; the native host is not a JavaScript sandbox. Do not load untrusted user code without real isolation.

Wait for `browser.close()` and `host.close()` when the application shuts down. This entry point provides a general-purpose host only; it does not claim that an external application has completed API authorization, page integration, or end-to-end browser acceptance.

Framework maintainers should first build SDK/Core/Runtime/Client/Server, then run `node --test packages/server/tests/web-extension-package.node.mjs packages/client/tests/web-extension-package.node.mjs` with Node.js 24 to verify the public package subpaths and build artifacts in a process without Bun or a TypeScript loader. Run `bun --no-env-file run test:ui-contributions` for functionality and revocation regression, and `bun --no-env-file run typecheck:ui` for type checking.
