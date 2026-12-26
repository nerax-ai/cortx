# Agent Plugin Installation and Management

An Agent Plugin is a collection of Agent resources; an Extension is trusted code capability for Cortx. The installer manages resources only: it creates no second Extension registry, does not execute Hook/MCP, and provides no plugin marketplace.

## Three responsibilities

- `plugin-snapshot.ts`: local/Git source acquisition, regular-file snapshots, and content fingerprints.
- `plugin-inventory-files.ts`: cross-process mutual exclusion on the local filesystem, atomic inventory writes, and managed-file ownership checks.
- `agent-plugin-registry.ts`: the single inventory and installation, update, selection, enable/disable, trust, uninstall, and reference resolution. Resource resolution continues to reuse `resolveAgentPlugin`.

The default inventory is `<storageRoot>/agent-plugins/registry.json`, schemaVersion 3. Content is stored in `registry.json.content/<UUID>/files`; the adjacent ownership marker is used only for file cleanup. There is no second resource manifest.

## Usage

```ts
import {
  installAgentPlugin, updateAgentPlugin, manageAgentPlugin,
  uninstallAgentPlugin, cleanupAgentPluginContent,
} from '@cortx-ai/runtime';

const actor = { registryPath: '/state/agent-plugins/registry.json', creatorPrincipalId: 'alice' };
const installed = await installAgentPlugin({ ...actor, sourcePath: '/workspace/ops' });
const owned = { ...actor, id: installed.id };
await manageAgentPlugin({ ...owned, change: { selection: ['ops:command:check'] } });
await manageAgentPlugin({ ...owned, change: { enabled: false } });
await manageAgentPlugin({ ...owned, change: { enabled: true } });
// Show this exact fingerprint to the real user first; installation, enabling, and selection do not imply trust.
await manageAgentPlugin({ ...owned, change: { trust: { fingerprint: installed.fingerprint!, granted: true } } });
await updateAgentPlugin(owned);
await uninstallAgentPlugin(owned);
// An administrator explicitly retries cleanup of unreferenced managed files; there is no background GC.
await cleanupAgentPluginContent(actor.registryPath);
```

If the same installation ID already has different content, `install` returns a conflict and requires an explicit `update`. Installing identical content can be idempotent; update retains ID, initial installation time, original creator, selection, and enabled state. Update cannot change the Plugin name. Different installation IDs may share a display name, but ambiguous name lookup fails, and one session cannot mount different installations with the same namespace simultaneously.

`selection: null` means all resources, including future additions; `[]` means none; other values list stable IDs of the five resource types. Unknown IDs are rejected. If an update removes a selected resource, it returns a conflict and leaves the old installation unchanged; the user must explicitly change the selection before updating.

`available` means content is intact, `enabled` means available for new consumption, and `trusted` means current content has an authorization record; none substitutes for another. Trust binds relative file paths, all published bytes, and a pinned Git commit. Changing content or Git commit invalidates old trust; loading revalidates it. Revocation checks only ownership and the confirmed inventory fingerprint, so it works even when content is damaged, and restoring original files does not restore authorization. Session Hooks/MCP revalidate current installation, selection, trust, and host permissions at every start and result collection; prompt history cannot serve as execution authorization.

Management commits also invalidate the current old scope: this process synchronously revokes admission; other processes detect changes through file observation and 500ms rechecks, then cancel in-flight commands/connections. Regranting trust does not revive old closures; a new Session or explicit Session configuration update is required for reactivation. Unchanged historical prompts remain. The installation record remains the sole source of truth; connection health is derived Session scope state. See [command Hooks](command-hooks.md) and [MCP activation](agent-plugin-resources.md#controlled-mcp-activation).

## Runtime, HTTP, and clients

Runtime consumes installation records by default. `createSession({ plugins: ['ops'] })`, Agent launch, and explicit refresh use the same enabled/selection rules. Known source and current content path aliases cannot bypass them; old or uninstalled managed content paths can never fall back to the raw parser.

Independent developers may call the side-effect-free `resolveAgentPlugin(path)` directly, or explicitly set Runtime's `allowUninstalledPluginPaths: true` to read an external development directory. This switch does not bypass registered disabled/selection state or expose old managed content. HTTP does not expose it; Session/Agent requests accept installation IDs only.

| HTTP | Meaning |
| --- | --- |
| `GET /agent-plugins` | Current owner's inventory; administrators see all |
| `POST /agent-plugins/install` | `{path,id?}` or `{git:{url,revision?},id?}` |
| `PATCH /agent-plugins/:id` | `{enabled?,selection?,trust?:{fingerprint,granted}}` |
| `POST /agent-plugins/:id/update` | Empty object retains the source; a new path/git may also be explicitly supplied |
| `DELETE /agent-plugins/:id` | Returns `{id,cleanupPending}` |

Installation/update reading a local source still checks the caller's workspace authorization; Git network installation/update is restricted to administrators. Consuming an owned pinned snapshot does not require the original source to exist or broaden workspace permissions over all of storageRoot. The creator cannot be changed, and administrator updates do not take ownership. Public catalogs do not return host local paths, resource bodies, Hook commands, or MCP environment.

`CortxApiClient` and `RemoteRuntimeClient` both provide install/list/manage/update/uninstall methods. Web Capabilities has a separate Agent Plugins area for installation, local update, selecting five types of resources, enable/disable, trusting after fingerprint confirmation, and uninstall after confirmation. Revoking trust is a separate idempotent action: even if content is damaged and current effective trust is false, old authorization can be cleared. TUI/CLI share these commands:

```text
/plugins
/plugin install <path|https-url> [id]
/plugin enable|disable|update|uninstall <id>
/plugin select <id> all|none|resource-id[,resource-id...]
/plugin trust|revoke <id> <fingerprint>
/plugin session <id[,id...]>
```

Complete OpenAPI is generated from actual SDK types and routes. Real local HTTP tests for management operations and tests for both network clients are in `packages/server/tests/resource-openapi.test.ts`.

## Source and execution boundaries

Remote Git supports HTTPS URLs without embedded credentials, query, or fragment only; SSH, ext/helper, and file URLs are explicitly rejected. Offline tests/trusted host calls can explicitly set `allowLocalGit: true` for an absolute local Git path; HTTP does not expose it. There is no repository credential input API; credentials must not be put in URLs.

Git is invoked through argv with external configuration, credential helpers, repository hooks, automatic submodules, redirects, and interactive input disabled; package scripts are not run. Downloads default to a 30-second timeout and 1 MiB output limit. Timeout, cancellation, or excessive output terminates the entire process group on POSIX. Windows process-tree cleanup is not promised; the currently verified installer host is POSIX/Bun.

Source paths and allowed roots themselves may be authorized canonical aliases. Collection uses real paths confirmed during authorization; later updates also accept the real path of the same allowed root without extending outside it. Source copying excludes `.git`, `.cortx`, `.config`, `.context`, node_modules, dist, and build. Installation rejects all symlinks and special files in content and sources containing managed staging. Limits are 16 MiB per regular file, 64 MiB total, 10,000 entries, and depth 16. Declaration text remains subject to the parser's 1 MiB limit. Validate the actual published snapshot; fail if the source differs before and after copying. **Post-publication fingerprint validation excludes no directories**; inserting resources in a hidden directory also makes it unavailable.

These boundaries are not a sandbox against malicious OS processes under the same user; trusted Extension code still has host permissions. Inventory must be on a single-machine local filesystem; cross-host shared-drive locks are unsupported.

## Transactions, cleanup, and historical data

Each writer first publishes a unique PID+UUID candidate, writes a ticket, and waits for earlier candidates by ticket and unique key; later candidates necessarily observe published tickets. Waiting is bounded and does not forcibly take over a live writer based on time. Only after confirming the PID does not exist is that unique candidate cleaned up; a shared lock path reusable by a new writer is not moved. Unconfirmed death, PID reuse, and similar cases are treated as alive; timeout fails explicitly. Independent subprocess tests verify mutual exclusion for simultaneously created candidates, death recovery, and that live writers are not displaced.

Content is checked in staging and then moved to a unique publication directory; **atomic rename of the inventory temporary file is the visible commit point**. A failed update changes neither old record nor old content. Old content after update remains temporarily until explicit cleanup or uninstall of that installation. Uninstall cleans only that installation's managed content; it does not scan old versions of other installations or delete the original source or user sessions. Ownership markers remain until recursive cleanup completes. Partial failure returns `cleanupPending` for administrator retry. Cleanup failure must not cause rollback that overwrites another writer's inventory commit.

Prompt bodies, invocation flags, role tool limits, and message history persisted by existing sessions remain recoverable after uninstall. **Original Skill companion files are not guaranteed available after uninstall**: they are uninstalled content, not session prompt snapshots. Old paths remain until update cleanup; no old path restores new execution authorization.

Reading v0/v1/v2 inventory converts metadata only: it does not write source files, execute old manifests, or automatically grant trust. Historical installations are marked unavailable and prompted for explicit update to a managed snapshot; the single current parser remains in use. Historical SkillPack session references remain internal recovery data and do not revive the public SkillPack/AgentSpec protocol.
