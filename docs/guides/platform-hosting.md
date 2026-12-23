# Multi-user platform host integration

Cortx provides execution and resource scoping, not a platform account database or HTTP object authorization. The host must validate users, spaces, Agents, model connections, and resource references before calling Runtime; `creatorPrincipalId` must come from the authenticated identity, never task input.

## Narrowing Session resources

```ts
const session = await runtime.createSession({
  creatorPrincipalId: authenticatedUser.id,
  plugins: ['ops-revision-1'],
  pluginResources: ['ops:skill:diagnose', 'ops:command:status'],
  responseFormat: {
    type: 'json-schema',
    name: 'diagnosis',
    schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
  },
});
```

`plugins` specifies installations; `pluginResources` specifies the canonical resource IDs used by the Session. Omitting them preserves existing behavior; an empty array mounts no Plugin resources. Selection applies to Skills, Commands, Agents, Hooks, and MCP, intersects with installation-level selection, and does not change the installation or other Sessions. Unknown resources or resources excluded by installation policy cause an error. Skills declared as Agent dependencies must also be allowed.

Selection does not grant execution permissions. Hooks and MCP must still pass installation integrity, trust, installation-level selection, and host authorization checks. An unauthorized Hook blocks the model request; it does not execute under the installation author's identity. Inline trusted tools, file-based Skill paths, and platform Extensions still require separate host admission. Do not mistake this selection for a sandbox for all host capabilities.

Copying and durable recovery preserve selection and output format. A child Session using `inheritResourcesFrom` can narrow the selection further, but cannot expand the parent's selection or replace an existing parent principal. Older local Sessions without a principal retain the ability for a trusted host to specify an identity. Platforms should always supply the principal explicitly.

A Markdown Agent's role and dependent Skills are already inlined into the prompt, so `pluginResources` cannot be changed after binding (nor can the installation set when selection is explicit); inheritance likewise cannot change the selection. Create a new Session instead. Re-submitting the same set or changing the model is unaffected. This restriction prevents a resource from appearing removed in the list while the old role content remains in context. Older Sessions without an explicit selection retain the existing semantics for installation mount updates; withdrawing content already in history always requires a new context.

`responseFormat` uses the existing Synax protocol and is passed to the actual Core model request. The platform must still check model capabilities and validate the final output; providing a schema does not guarantee valid output.

## Publishing and revocation

When publishing immutable resource versions, the platform should create a distinct installation ID for each version and have new Runs reference the new version. Existing Sessions retain their own resource snapshots. Do not call update on the original installation to simulate a release that leaves active tasks unaffected. The existing semantics of updating, disabling, revoking trust in, or uninstalling the original installation still revoke the associated executable scopes.

To revoke access, the platform must first block new calls, then call `runtime.abort(sessionId)` using its recorded resource-version-to-Run associations. Ordinary releases must not cancel old Runs. Cortx inventory observation, Hook/MCP invocation-time rechecks, and Effect cleanup provide a second layer of protection, but do not maintain the platform's ACL or Run ledger and cannot guarantee reversal of external side effects that have already occurred.

## MCP host tool policy

`pluginHost.mcp.tool` is an optional synchronous policy that selects exposed tools by installation, resource, Session, and original remote tool name. Return `false` to exclude a tool; a returned object can set the model-visible `name` and `sideEffects`. Omitted fields retain the stable generated name and the `write` default. The policy is reapplied when the native tool list refreshes; old tool closures become invalid when the snapshot is replaced. An alias does not change the original tool name sent to the MCP server.

The policy also receives `description` and an isolated copy of `inputSchema`, so it can validate the subset supported by the host or reject sensitive metadata before native Schema compilation. Modifying the copy does not rewrite the remote tool definition. An exception from the policy prevents the new snapshot from activating, and only a generic failure is exposed externally.

Multi-tenant hosts can also set `pluginHost.mcp.schema` for unified admission before compiling input Schemas and SDK output Schemas. Its arguments include the installation, resource, Session, `kind: 'input' | 'output'`, and an isolated `schema` copy; when the policy is present it must synchronously return `true` for compilation to proceed. The SDK precompiles output Schemas for all advertised tools during discovery, so output admission also covers unselected tools. It does not replace tool selection or approval, and modifying the copy cannot relax the original constraints. Omitting this policy preserves existing behavior; the official SDK still performs output validation.

```ts
const pluginHost: PluginExecutionHost = {
  // The host must still supply authorize and a controlled transport / destination.
  mcp: {
    tool({ installId, resourceId, wireName }) {
      const permitted = approvedTools.get(`${installId}/${resourceId}/${wireName}`);
      return permitted ? { name: permitted.name, sideEffects: permitted.sideEffects } : false;
    },
  },
};
```

The policy accepts only valid tool names and side-effect levels. An invalid result or duplicate aliases within one resource cannot publish a partial tool list. Remote annotations such as `readOnlyHint` do not grant read-only permission; only a trusted host can declare `read` based on a reviewed service contract. Even that is not proof that the remote operation has no side effects, and an ordinary user's self-declaration is not deployment authorization. Native Core tool schema validation and approval still apply; there is no need to enable global full-access.

This policy is not a dynamic ACL: revocation still requires host `authorize`, inventory revocation, and termination of affected Runs; do not wait for a remote tool-change notification. Network and credential policies are independent as well. A custom `createTransport` must enforce destination authorization, DNS pinning, redirect rejection, deadlines, and size limits itself. When tool results require redaction, use the native `afterToolExecute` lifecycle before results enter the model and event stream, rather than waiting until SSE output.

## Verification scope

Source regression: `bun test packages/runtime/tests/platform-scope.test.ts`.

After building, verify with Node.js 24: `node --test packages/runtime/tests/platform-node.test.mjs`. This covers concurrent Sessions, real Core incremental events, conflicts within the same Session, independent cancellation, resource selection, and output format passthrough. It does not claim to test HTTP SSE or a real external model; platform integration must verify those separately.
