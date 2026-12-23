# Consuming the Official Composition Extension in the Original Workbench

Verification uses the original App, Server, ProjectDomain, Synax, and trusted asset chain, without a separate example host. The official author comes from an independent public-package consumer outside the workspace; workspace-tools remains pinned to the safe-save delivery and must not be overwritten with sample fixes.

## Running

First run `bun --no-env-file run test:ui-composition --archives <absolute-public-package-directory>` against the pinned cortx-plugins source and obtain the UI consumer path from its output. Then run in Cortx:

```sh
CORTX_OPS_CONSUMER=<absolute-UI-consumer-path> bun --no-env-file run test:web-official-ops
```

Use the UI consumer, not the headless directory. The browser uses a random loopback port, temporary workspace, and locally controlled Provider. It does not connect to user services, execute real operations commands, or call a paid model. The script closes its own processes; failures or cleanup errors retain results and return nonzero.

## Actual checks

- External prebuilt ESM panels, ShadowRoot-scoped CSS, real WOFF2 loading, and public commands.
- Settings updates create a new generation through the original Registry configuration entry point and clean up old resources.
- The same Agent run invokes official tools and produces three real read-only reports after limited confirmation.
- The custom assistant renderer displays the full body instead of accepting only deltas and losing history.
- Deactivation cleans up fonts and DOM; the default renderer displays original message history.
- Contributions disappear after re-enabling and uninstalling, while original Session and workspace bytes remain intact.

Results record the host commit, tracked diff, dependency lock, public tarball digest, sample source, and actual bundle/CSS/font digests. `completed: false` or any failure cannot count as a pass; screenshots only aid failure diagnosis.

The prior revision sample fix `7529df8ebf8b7cdc4295d6e97bb592a607b96816` handles both complete `text.content` and `text_delta.delta` without changing the core message protocol or creating another history. Both the original host e6c7ebc and the prior revision 823ff82 package sets have been independently verified as consumers.

This verifies composition of already assembled trusted code, not source installation or marketplace acceptance, and does not replace the full workbench release matrix. Trusting a resource Plugin does not authorize execution of Extension browser code; ESM remains trusted code, not a sandbox.
