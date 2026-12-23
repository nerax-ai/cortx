# Extension Administration Permission Boundary

An Extension here is a Nerax plugin that adds executable capabilities to Cortx, not an Agent Plugin providing resources such as Skill and Agent. Their inventories remain separately managed, without a new installation protocol or administration platform.

## Two entry points, one authorization boundary

`POST /api/plugins/actions` is the native asynchronous Extension administration entry point. `plugin.lifecycle` on `POST /admin/commands` is the unified workbench administration entry point; it waits for the Operation for a `plugin.*` mutation and returns an administration projection. Both call the existing `CortxPluginAdminService` and Registry.

The unified entry point must not treat `server.admin` or `permission.manage` as all permissions required for an Extension:

- Actions are first decoded by the existing SDK. Invalid source arguments return `400 invalid_request`.
- Local absolute paths, relative paths, and `file:` URLs use the same host workspace authorization. Out-of-bounds paths or symlink escapes return `403 forbidden` and do not enter source installation.
- Use the real principal's `plugins.*` grants from current configuration, retaining the `http` source. Mutation requests do not use an internal administrator context.
- Automatically awaited `plugin.*` mutations require both `plugins.manage` and `plugins.observe` before execution. Missing observe permission must not cause a mutation followed by an error. The native asynchronous entry point retains its existing action-specific permissions.
- A portable actor identifies only the principal, not a specific credential. When multiple keys share a principal, the unified Extension command rejects execution rather than guessing paths or permissions. Use a unique principal ID; this does not globally prohibit existing multiple-actor scenarios for the same principal in other APIs.

The internal full-permission context is only for existing aggregated inventory reads and is recognized by module-private object identity. Constructing the same `principalId`, `transport`, or grants does not obtain this permission.

## Verification and boundaries

`admin-extension-authorization.test.ts` uses a temporary XDG directory, real filesystem sources, Registry, and a random-port Server to verify installation and activation, uninstall effect cleanup, out-of-bounds sources, identity collisions, permission revocation, and absence of side effects from rejected requests. It does not read user configuration, call a paid model, or install network dependencies.

The native entry point retains `PluginAdminResult`; the unified entry point retains `PortableAdminCommandResult`. The existing resource OpenAPI generator consumes both source types directly. Socket tests reconcile actual responses with generated schemas, including `400`, `403`, and `409`, without a separate DTO.

Unified command identity may come from JSON `commandId` or the `Idempotency-Key` header. Both missing, an invalid identity format, or malformed JSON returns `400 invalid_request`, not an internal server failure.

This fix does not promise that permission revocation during execution rolls back accepted changes, and does not change the installation code trust model. Permission checks are not a sandbox for arbitrary code; third-party code remains subject to existing isolation, integrity, and execution policies.
