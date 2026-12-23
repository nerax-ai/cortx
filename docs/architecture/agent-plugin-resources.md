# Agent Plugin Resource Resolution Boundaries

This document describes declaration reading, shared inventory, prompt mounting, Markdown Agent launch, and controlled execution. `resolveAgentPlugin(directory)` itself is not an Extension loader: it does not run JS, shell, Hooks, or MCP, or grant permissions. Actual execution belongs to the normal Runtime Session scope. The old SkillPack/AgentSpec production loaders, exports, and launch APIs have been removed; historical data conversion is separate from executing new resources.

## One in-memory model, three external entry points

The loader accepts root `plugin.json`, `.codex-plugin/plugin.json`, and `.claude-plugin/plugin.json` in that order. When multiple are present it returns a `shadowed_manifest` diagnostic and does not merge manifests. The root manifest is a convenience entry point for this host, not a new upstream standard. The resulting `AgentPlugin` is an in-memory resource view; authors need not write another Cortx protocol file.

| Resource | Content read | Current boundary |
| --- | --- | --- |
| Skill | SKILL.md, body, description, tool requirements, invocation visibility | Does not run templates or scripts |
| Command | Markdown, body, description, tool requirements, invocation visibility | Retains original placeholders such as `$ARGUMENTS` |
| Agent | Markdown role prompt, model preference, tool restrictions, skills, maxTurns | Does not include user task, cwd, credentials, or approval authorization |
| Hook | Configuration source, event, matcher, order, and original declaration | Only validates/describes; does not promise runtime event mapping or execution support |
| MCP | Configuration source, service name, and original declaration | Does not substitute environment variables, start processes, or connect to services |

Agent extracts only allowlisted fields; external configuration cannot become host options through object spread. Unknown fields/events/types/transports return visible diagnostics; incorrect types for known fields, duplicate resource identities, and invalid syntax fail immediately. Subsequent executors must separately validate supported scope, trust, and permissions; successful declaration reading does not authorize execution.

## Paths and identity

- Read skills/, commands/, and agents/ by default; only try root SKILL.md if neither skills configuration nor the default directory exists.
- Claude explicit skills paths append to default directories; explicit commands/agents replace defaults. Explicit paths for other entry points replace their respective defaults. This is the implemented host rule, not an inference about unverified upstream behavior.
- Codex explicit Hook configuration overrides the default file, including an empty array; Claude explicit Hooks merge with the default file, with inline values as an event map. Portable retains the envelope and merge. MCP defaults and explicit configuration are both read. The same realpath is read once; duplicate MCP names in different configurations conflict. See the [command Hook support matrix](command-hooks.md).
- Markdown resource IDs are `plugin:kind:directory namespace:name`. Merge overlapping canonical roots first so manifest array order or directory aliases do not change the same resource's identity; frontmatter name replaces only the final name.
- Hook IDs include event, configuration source, and position within configuration, preventing old IDs from binding to another command when file order changes. `order` separately preserves manifest declaration order; do not infer execution order by sorting IDs. Changing an array position within the same configuration still changes positional identity, so authorization cannot bind only to ID; execution must also bind content.

All paths must pass lexical and realpath root-boundary checks. External symlinks, directory cycles, excessive traversal depth, and oversized resources fail explicitly. Limits are depth 16, 10,000 scanned entries, and 1 MiB per file. Bodies retain whitespace and line endings. All YAML uses a parser with duplicate-key and alias limits, also reused by existing standalone Skills.

These parser checks are not an execution sandbox. The installer separately supplies pinned snapshots and content trust; see [installation and management](agent-plugin-installation.md). Subsequent executors must still check current permissions.

## Verifiable compatibility scope

Isolated tests cover three manifests, five resource types, Claude path rules, safe role fields, unknown-field diagnostics, and malicious paths. The pinned upstream Codex sample comes from compound-engineering 3.28.2; its provenance and original file digests are in the test fixtures README. Fields not yet consumed, such as `argument-hint`, are explicitly diagnosed rather than silently claimed as supported. Official Codex documentation was inaccessible during this round, so complete compatibility with its latest format is not claimed.

This loader does not accept old `skill-pack.json` as a Plugin; old `/skill-packs` and `/agent-specs` routes are no longer available. Historical user files are not deleted; old inventory and session references are read only within the data boundaries below.

## Local inventory and session consumption

`installAgentPlugin({ registryPath, sourcePath, ... })` installs local or Git content as a pinned snapshot without executing declarations. `listInstalledAgentPlugins(registryPath)` returns installation records and `available`/`unavailable` status. Moving the original source does not affect installed content; damaged managed content is unavailable. Different sources with the same Plugin name can retain separate installation IDs, but cannot both be mounted into one session with duplicate namespaces. Use the installation ID when lookup by name is ambiguous.

Inventory v3 stores source, content fingerprint, selection, enabled state, and trust; resources are still read by the same loader. The default path is `<storageRoot>/agent-plugins/registry.json`. Only if it does not exist, read-only fallback checks sibling historical `skill-packs/registry.json` and then `skill-packs.json`. Select the first existing inventory without merging. A corrupt higher-priority file fails rather than falling back to hide the problem. Historical records convert metadata only and obtain a managed snapshot only after explicit update; historical files are not rewritten, trust is not automatic, and the old loader is not re-enabled. When another inventory path is explicitly specified, it is the sole read/write target. Ownership cannot be changed through ordinary reinstall, omitted identity, or administrator reinstall.

Inventory uses cross-process writer mutual exclusion and temporary-file rename; directory aliases do not lose records, and writes to a symlinked inventory file are rejected. Installation, update, uninstall, selection, and trust share one inventory; see [installation and management](agent-plugin-installation.md) for transaction and recovery boundaries.

Runtime locates this inventory using `pluginRegistryPath`; `createSession({ plugins: [installationID] })` mounts enabled and selected Skills and Commands. An uninstalled development directory requires the host to explicitly set `allowUninstalledPluginPaths: true`; HTTP does not expose this. Invocation keys are full resource IDs, for example `/ops:command:review.v2 content to review`; resources are no longer flattened into directory rescans. Local `skillPaths` may still be used separately, but name collisions with Plugin resources are explicitly rejected.

- Model summaries and the `skill` tool both check `modelInvocable`; Slash invocation separately checks `userInvocable`. Hiding a summary is not a substitute for authorization.
- Text arguments undergo one literal substitution; template code is not executed. Slash expansion retains attachments without adding unrelated “must execute” instructions or fabricated tool inventories.
- Sessions save loaded prompt resource content and invocation flags; every per-turn Host rebuild, model update, copy, fork, and recovery preserves that snapshot. Deleting a source directory does not delete historical sessions or change loaded prompts. Only explicitly updating `plugins` reparses them; `[]` unmounts them.
- Session snapshots do not include Hook/MCP declarations; public sessions project only Plugin references. MCP credentials are not mixed into sessions or model requests.
- Product Child Sessions inherit the parent's loaded prompts, skill paths, and role tool limits through internal host calls without rereading Plugin sources. The same child ID is reused only when resource snapshot and existing identity/permission and other configuration match; changed parent resources cause conflicting reuse to be rejected. HTTP does not expose this inheritance option.
- Skill/Command `requestedTools` are only resource declarations and add no tools or authorization; complete upstream invocation semantics are not claimed.

Historical Session `skillPacks` become internal `legacySkillPackReferences` when reading v0–v3. They are not public, mounted, or automatically converted to `plugins`. Existing `skillPaths`, prompt history, and metadata remain; copy, fork, recovery, and subsequent persistence retain historical references even if original inventory or sources no longer exist. New create/update requests passing `skillPacks` fail explicitly. Product `agentSpecId/agentSpecRevision` are opaque preset identities, not the removed JSON protocol, and remain.

Staged migration converts only inventory metadata and known persisted records. Old `skill-pack.json` is copied byte-for-byte as an ordinary historical file; old pack names/paths/IDs are not mandatory foreign keys. Real Project/Session/Artifact and other reference validation continues. See [migration and recovery](../migration-and-operator-recovery.md).

## Launching a Markdown Agent

```ts
const session = await runtime.launchAgent(
  { plugin: 'ops', agent: 'ops:agent:inspect', prompt: 'Investigate the cause of this alert' },
  { workingDirectory: '/workspace', approvalMode: 'interactive' },
);
```

The first argument selects Plugin and Agent and supplies a separate user task; the second is existing host session options. Host system prompt and Markdown role body combine into system; the user task enters the existing prompt flow. External frontmatter cwd, approval, credentials, user task, or capabilities do not become host configuration.

- Full resource IDs take precedence over relative names, preventing nested names from taking another resource's identity. `skills` preloads only explicitly selected Skills in the same Plugin that allow model invocation; missing or disabled Skills fail.
- A host-explicit model takes precedence; otherwise use the role model preference, with `inherit` using Runtime's default. Initial maxIterations is the smaller of host limit and role maxTurns; if the host omits it, use the Core default of 20.
- An undeclared `tools` inherits host tools; an empty array disables all. `disallowedTools` denies first. Only case-insensitive ordinary tool names are supported, not permission expressions such as `Bash(rm *)`; these fail before session creation.
- Tool restrictions apply to actually registered tools, not merely definitions visible to the model: Runtime, session tools, Extension contributions, built-in agent/skill, and newly assembled child Agent tools all take the intersection. `full-access` only affects host approval and cannot lift role tool restrictions; declaring a nonexistent tool does not create it.
- Role binding stores only resource ID and tool restrictions; role prompt, model, and turns continue using existing session fields, without a new external dispatch protocol. Tool restrictions survive Host rebuild, update, copy, fork, and durable recovery; unmounting Plugin prompts does not remove them. Corrupt persisted restrictions reject recovery instead of degrading to an unrestricted session.
- Prompt admission failure rolls back the newly created session without affecting existing sessions; after normal acceptance, run results remain available through existing event and session APIs.

These restrictions bound declarative resource use of host tools; they are not a process sandbox for trusted Extension code.

## Controlled MCP activation

Normal `createSession({ plugins: [installationID] })` activates only currently installed, enabled, selected, and trusted resources. Parser success, the development-directory switch, and old prompt snapshots are not execution authority. Runtime connections and tool lists belong only to the existing Session scope; no persistent inventory or MCP Manager is added. The host isolates by creator by default; `pluginHost.authorize` can impose stricter checks.

Runtime uses the pinned official `@modelcontextprotocol/sdk` 1.29.0: stdio, Streamable HTTP (declaration `type: http`), and legacy SSE (`type: sse`) support initialize, tools/list, tools/call, and list_changed. The official SDK handles protocol, negotiation, and request correlation; the thin stdio adapter handles only process groups, byte streams, and backpressure. Transports are not silently converted.

- Environment, declared headers, and network permissions are not inherited by default. `pluginHost.mcp.environment/destination/headers` explicitly grants permission by installation, resource, Session, and exact URL; every remote GET/POST/DELETE is revalidated. SSE-returned endpoints still undergo same-origin and path-policy checks; redirects are not automatically followed.
- `${PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_ROOT}`, and `${CODEX_PLUGIN_ROOT}` come from the current managed snapshot; other `${...}` are rejected without resolution. Stdio is a trusted OS command, not a sandbox.
- Server injects the same `adminSecrets.store` into administration and MCP. `pluginMcpCredential` is specified by the host only as secretId/header/prefix, with reads bound to current profile, canonical origin, and exact destination. No new credential UI or second secrets store is required. Pure Runtime can directly supply a restricted resolver.
- Public tool names are `mcp_` plus an installation/service/wire-name digest (64 characters total); the wire name is retained internally and not reverse-parsed from the public name. All tools are conservatively treated as write; annotations grant no permissions. Agent role allowlists still apply to refreshed model requests and actual calls.
- Tool lists publish atomically after complete validation; bad schemas, duplicate names, or cursor cycles do not partially mount. After a same-name schema change or removal, old Tool closures cannot continue calling; late in-flight results cannot restore old snapshots. Side-effecting calls are not automatically retried and reconnects are bounded.
- content/structuredContent remain in existing output/details. Non-text content can be encoded and passed through, but native MCP image/audio UI is not claimed. isError is a failed result; unsupported result shapes fail explicitly.

Default limits: transport start plus initialization 5 seconds total, including legacy SSE waiting for an endpoint event; list 5 seconds per page; call 10 seconds; independent GET requests wait at most 10 seconds for response headers, but established notification streams belong to the scope and are not cut off by the connection deadline. Legacy SSE normal EOF or error closes the original scope and revokes old tools without automatic reconnection; only explicit reactivation is allowed. Limits are 16 pages, 256 tools, 1 MiB list, 1 MiB per frame/result, 16 MiB cumulative received per connection, 256 KiB stdio stderr, and one second stdin backpressure. Refreshes are serial with at most one pending refresh marker, at most 64 refreshes per connection; exceeding the limit diagnoses and closes. Closing Streamable HTTP attempts DELETE for at most one second; on failure it records unknown remote state and still cleans up the local connection.

Management disablement, trust revocation, selection changes, updates, uninstall, and session close revoke old authorization and clean up processes/listeners. Cross-process inventory observation is bounded but does not promise zero latency; every actual admission is transactionally revalidated. Regranting trust cannot revive an old generation; a new Session or explicit Session configuration update must reactivate it. Remote side effects already incurred cannot be rolled back; disconnection does not prove a remote task stopped.

`runtime.getPluginConnections(sessionId)` returns current scope ready/failed/closed derived facts. Management health and child Agent MCP catalogs come from real connections rather than guessing from configuration existence or tool profile names. Failure diagnostics do not output original commands, env, or headers.

This round does not implement OAuth product login, sampling, elicitation, MCP tasks, a resource browser, or a marketplace. Requests without declared support fail according to the official protocol. The verified platform is macOS arm64/Bun; stdio accepts only POSIX, Linux has no execution evidence from this round, and Windows rejects it. Process groups are not security isolation against malicious descendants that deliberately detach.

## User entry points and compatibility boundaries

HTTP uses `/agents`, `/agents/launch`, `/agent-plugins`, and `/agent-plugins/install`; discovery returns metadata only, not prompt bodies or Hook/MCP credentials. See [Server API](../server-api.md). TUI uses `/agents`, `/agent <identifier> <task>`, `/plugins`, `/plugin install`, and `/plugin session`; Web's resource menu selects a role only, requiring a subsequent task before launch, and selection itself sends no request.

These entry points reuse the same loader, inventory, and Runtime. See [installation and management](agent-plugin-installation.md) for HTTP/TUI/Web entry points for installation, update/uninstall, selection, enable/disable, and trust. Normal Sessions assemble limited command Hooks and controlled MCP; trust alone does not start an executor, and unsupported upstream semantics are explicitly diagnosed. See [command Hooks](command-hooks.md). SDK/Core remain independently headless; MCP dependencies belong only to Runtime and do not require Server/Web/TUI.
