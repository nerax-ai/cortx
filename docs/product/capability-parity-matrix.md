# Capability parity baseline

This document freezes the U2 parity contract before any destructive replacement. The machine-readable source of truth is
[`capability-parity-matrix.ts`](./capability-parity-matrix.ts); this page explains how to read and verify it.

## Frozen sources

| Source           | Frozen revision                                         | Evidence root                                                                                                     |
| ---------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Cortx            | `working-tree@35a139de9ec55c1d52dca90e0882539aaeecb92c` | Current repository plus the current `cortx-plugins/workspace-tools` and Synax plugin-admin contract used by Cortx |
| Codex            | `61a44880a85d2fd0d8770908dea5733495e571c8`              | `local-checkout`                                                               |
| DeepSeek Harness | `47f943859bef60e4160492346772ded9b24f765a`              | `local-checkout`                                                          |
| Zcode            | version `3.3.4`, build `81dc4b1f`                       | `local-checkout`                                                                     |

The prior revision recorded 81 entries against Cortx `d01576e970d8ec6ef61e16c0bb794f62afebbe3b` without changing the scan scope. The old baseline and external reference versions remain unchanged. Provider upstream model input remains draft editing, with submission through the existing configuration command; Browser Retry remains part of the existing preview creation operation, and Close preview still clears the local selection. New callback fingerprints do not add Runtime functionality.

These counts and `migrationStatus` indicate inventory ownership and migration destinations; **they do not mean tests have run or release acceptance is complete**. Test fields locate executable evidence; an actual passing conclusion requires a separate record of the corresponding source, command, and result. Browser prerequisites and Web-specific coverage have been completed, including real Terminal-to-independent-preview, concurrent retry feedback, close, and output retention regression; see the Browser verification notes for platform limitations. Provider and dynamic asset tests consume the final the prior revision/the prior revision contracts. `test:web-primary` verifies the main flow continuously in one real session rather than combining external examples or multiple sessions into AE20. `test:web-e2e` now builds and installs public packages and runs the official consumer and 19 browser-specific suites, deriving four flows from 155 fixed browser assertions and checking four viewport sizes and 320 reflow; it does not prove all historical AE1–AE26 are complete. Results for a particular source revision must still cite that run’s output; see [Web release verification](../web-release-and-recovery.md) for rules and platform boundaries.

## Workbench entry reconciliation

Against Cortx `29a49cfd1886b3177ff566fb9e5a81fbe23e5ccb`, replace 14 event keys invalidated by the redesign and register 20 new keys. Event keys include component path, control, event, callback fingerprint, and occurrence index. Two buttons must be registered separately even if they share a callback; this does not imply two new product capabilities.

- Creating a session from the sidebar is a write operation; refreshing the capability list is a read operation. Expanding the management panel, filtering, switching settings sections, and locating an already loaded tool call change only the UI.
- Adding a URL or code range updates only the input draft; it does not send a message, read a file, or access the URL.
- Every event in `WORKBENCH_ACTION_USE_CASES` must remain discoverable from source. When replacing a control, verify the original action remains before replacing or removing its key. Explicitly retained historical migration evidence need not reappear.

## Entry and behavior reconciliation

| Entry | Actual behavior and boundary |
| --- | --- |
| ResourceSelector Agent selection | Selects an Agent in the input draft only; execution requires an explicit subsequent send, and is not launch. Selecting Plugins updates the current Session resource selection. |
| Files save | `uc.workspace.save`, checking revision under the existing Workbench save contract; write / proposal / workspace. It is not a read-only download and does not add an Agent Tool of the same name. |
| Project / Session lifecycle forms and forwarded callbacks | Reuse existing rename, pin, archive, restore, trash/delete and other commands. One static callback may enter different branches, so the inventory conservatively marks it destructive / human-only; `lifecycle.execute` is an inventory grouping, not a new Runtime API. Actual deletion scope remains determined by the original command and confirmation dialog. |
| Open a confirmation dialog, edit a draft, close a menu | Local display only; no deletion, authorization, or send is performed. A new-intent answer after confirming an unknown result still follows the existing answer and command receipt boundaries. |
| Pause/resume live updates, retry Extension connection | Subscription and snapshot recovery only; neither stops server execution nor automatically replays business commands. |
| Legacy AdminSurface | Retains seven frozen evidence keys; the current source points to ProductShell’s unified Capabilities / Settings entry. Scope selection, diagnostics, and recovery are retained without restoring a duplicate management page. |

Project, session, file, input, resource Plugin, Extension, approval, and orchestration entries link to existing real browser scripts; Knowledge links to refresh, search, 401, and retry scenarios. Inventory unit tests additionally verify that dangerous actions cannot default to display-only and that removing any key new action reports it missing.

## Row contract

Every exported row contains all of the following non-empty release fields:

- stable action ID and canonical use-case ID;
- one or more source evidence keys, source location and frozen revision;
- adopted, merged, excluded or current classification with a decision reason;
- supported adapters and Product Requirement IDs;
- UI destination and Agent class (`ui-only`, `direct`, `proposal` or `human-only`);
- effect and egress class;
- executable conformance tests;
- migration destination, migration status and owning U-ID.

Multiple implementation surfaces that perform one user action share one canonical row. For example, a Web control, `SessionController` method, API client method and Server route can map to the same use case while every source evidence key remains individually covered. This keeps the product inventory stable without treating forwarding callbacks as separate product capabilities.

The prior revision records command recovery separately from reconnect, normal send, and resume. `SessionController.recoverCommand` dispatches a Session/generation-bound human choice; it is not an automatic retry policy or an Agent Tool. The four `CommandRecoveryNotice` controls retain distinct effects:

- **Check original receipt:** reuse the same `commandId` with `retryOnly`; unknown or absent receipts do not execute again.
- **Execute again as a new intent…:** only show the local duplicate-effect warning; no request is sent.
- **I checked the effects — execute again:** explicit human confirmation creates a new command ID for the original unresolved payload, potentially duplicating effects. Stale Session/generation confirmations are rejected.
- **Dismiss without sending:** clear the notice locally, without removing the unresolved receipt fence. An ordinary resubmission still probes that old receipt.

These rows use the existing Client receipt path, not new endpoints. Their `network` egress describes the Client request; a confirmed new command retains the original command's downstream authority and effects. Mapping tests assert all five exact evidence keys and independently reject omission of each; the existing Web/TUI recovery, Client receipt, original App feedback, and HTTP lifecycle tests provide behavior evidence.

Reference classifications follow these rules:

- `adopted`: retain the reference capability as a Cortx user capability;
- `merged`: keep the user goal but implement it through a stronger canonical Cortx module;
- `excluded`: omit it only for the recorded product-identity reason;
- `current`: existing Cortx behavior that cannot disappear during migration.

U2 froze the inventory before destructive replacement. The historical U16 mapping names a migrated or retained destination and executable test location for each adopted or merged row. This is not proof that the current release passed those tests. `migrationStatus: "planned"` is invalid at release time, and no visual placeholder can satisfy a row without a Runtime/API action and acceptance path.

U6 marks the seven existing workspace Agent actions (`read`, `write`, `edit`, `grep`, `find`, `ls`, and `bash`) as migrated to the shared `WorkspaceCapabilityProvider` boundary. This records preservation of the existing Agent behavior and its security seam; the broader host-owned Files, Changes, Git, Terminal, Browser, and Artifact product surfaces remain owned by U7-U9.

U12 owns 73 rows. Forty-three administration and adopted-reference rows are migrated to `AdminDomainService`, the authenticated Server routes, the React-free `AdminController`, and the Web Capabilities and scoped Settings surfaces. They cover Provider onboarding, plaintext-config migration into destination-bound encrypted storage, restart restoration and redacted credential state; authoritative Model/Agent Plugin/Skill/Agent/preset/permission/profile catalog projection; durable MCP and connector lifecycle; scoped inheritance and reset; diagnostics; declarative plugin Web contributions; Agent proposal or human-only policy; destination-bound egress; and restricted-worker grant validation. External plugin generations now enter the Nerax manager only through the Host candidate-loader wrapper: exact digest-audited built-ins may use the ambient loader, while other external plugins require current digest-bound grants and worker RPC bindings; worker modules and workspace mounts are canonicalized against symlink escapes, and manager rollback and cleanup preserve or unload generations atomically. The remaining 30 U12-owned current rows are retained on the existing catalog, session and canonical plugin-admin paths; their behavior remains parity-protected rather than duplicated into a second administration path.

U14 migrates the application-shell reference rows and current Web evidence to the controller-backed `ProductShell`, canonical Home/Project/Session views, stable mounted Workbench, global discovery and activity surfaces, bounded Turn presentation, Session-local UI restoration and rich composer. The U14 reference inventory has no remaining planned row: command palette execution, conversation rendering, Session navigation, attachments, mentions, activity and workspace-shell behavior all point to tested U14 canonical Web use cases. Attachment evidence includes a real `WorkbenchController` upload path, while Project, Session, queue and interaction authority remains projected from `@cortx-ai/client`. Product `sessionId` is the real Runtime Session ID; there is no Task resource or secondary Session identity.

U15 adds the responsive workbench frame, semantic theme and surface-state vocabulary, accessibility/focus contracts and declarative contribution isolation. U16 maps the remaining Codex thread/turn, DSH checkpoint/queue/export/question and Zcode fork/edit actions onto those canonical Cortx use cases and staged migration evidence. The current browser release contract covers its named assertions; the historical AE1–AE26 requirements still need individual evidence, including Runtime/HTTP obligations outside those browser suites. Codex and Zcode fork behavior is now backed by real Runtime history cloning, Product lineage, idempotent Server commands, Client transport/controller methods and Web lifecycle actions rather than a presentation-only mapping.

## Validation

Run:

```bash
bun run test:inventory
```

The validator fails for:

- a current source action that is missing from the matrix;
- a missing occurrence of a registered workbench event, even when another identical callback remains;
- an unmapped frozen evidence key;
- empty required fields or arrays;
- duplicate stable action IDs or evidence keys;
- a changed Codex, DSH or Zcode revision;
- illegal classification or owning U-ID;
- an excluded row without a product-identity reason.
- any `planned` migration status or `planned:` placeholder test.

The test suite includes intentional omission cases for `GET /health` and save, lifecycle, selection and recovery actions to prove that silent loss is detected. Mapping validation does not replace the browser release gate.
