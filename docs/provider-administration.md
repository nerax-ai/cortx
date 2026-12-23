# Provider administration: validation, publication and recovery

This document describes the prior revision Server/Runtime wiring. The Web form, complete workbench acceptance and Linux restricted runner are not within its completed scope.

## Usage and author interface

`provider.configure` still uses the existing `/admin/commands`, without another inventory or plugin lifecycle. Configuration supports `upstreamModel`, the actual model ID sent upstream. The host does not resolve it as a Synax public Group alias or fall back to a default Group alias. An actual upstream model that happens to share a Group name is not a conflict; success depends on the actual candidate call.

If omitted, the host derives a unique explicit `model` or `default` only from this Provider's existing Group members. If none exists or the result is ambiguous, configuration fails and requires an explicit value. Official Provider `language.models()` can be empty, so an empty list cannot be supplemented with a default model to determine health.

Validation sends one short request through the candidate Provider's own `language.generate()`, with a maximum output of one token. This makes an upstream request and may incur charges. Web must show this before submission; automated tests use only a local fake Provider and do not call paid models.

Validation and probing during enablement require human administrator authorization. An Agent's validation/enable request returns a pending approval through the existing proposal mechanism, without first using credentials to send an upstream request. Ordinary read-only users cannot probe directly. Rotation can also cause external requests.

Embedded authors replace `validateProvider` / `providerAdminValidator` with one `providerAdapter`:

```ts
const providerAdapter = {
  prepare: configuration => bridge.prepare(synax, configuration),
  remove: id => bridge.remove(synax, id),
};
```

`prepare` returns `{ health, commit, abort }`. Candidates and cleanup are managed by the existing Synax Host. The prepared object lives only for this Admin command and is not a durable transaction platform; callers must commit or abort it. Synax manages the default validation deadline, which includes time spent awaiting commit. If slow storage causes preparation to expire, revalidate; do not bypass the deadline to publish.

## Before and after

| Scenario | Before | Current behavior |
| --- | --- | --- |
| Configuration/rotation validation | Replace live first, then query models | Do not replace the old instance before the candidate call succeeds; retain it on failure |
| Credential storage | Overwrite the old value under the same ID | Store encrypted versions separately; Admin references the exact committed version and destination |
| Save conflict | Live instance or credentials may already have changed | First CAS failure aborts the candidate and deletes only the new version from this attempt |
| Publish, cleanup or final receipt save failure | May show success | Revoke live, write no success receipt, record the pending operation and require refresh and resubmission |
| Disable, revoke key, delete | Primarily change admin inventory | Persist disable/revocation intent first, then revoke live capability and host-generated routes |
| Validate or rotate disabled entry | May implicitly activate | Validate candidate only and remain disabled; enablement requires an explicit action |
| Restart recovery | Enabled state not checked | Restore only enabled, configured entries with an exact secret version |
| Model list | Startup snapshot and default fallback | Production Server reads the current available Synax catalog; Runtime context windows also use the current catalog |

## Commit order and boundaries

Configuration, rotation and enablement follow this order: prepare and probe → save a new secret version if needed → CAS-save administration intent and the running operation → publish the candidate and clean up → CAS-save the successful operation and receipt.

Before the first CAS, failure leaves the old configuration unchanged. After the first CAS, failures do not blindly roll back persisted configuration: live is revoked and the operation enters `attention_required`. If the failure record itself cannot be saved, the original running record is retained and the error details explain this. Refresh and retry with a new command ID; successful commands can still replay their receipt under the original ID.

When a deleted entry is gone from inventory but cleanup is incomplete, resource references in the original operation allow that Provider to be cleaned up again. A successful retry settles the corresponding old operation as a terminal failure with the recovery operation noted, rather than falsifying the original command as successful; it does not leave a permanent pending state or continue to permit deletion of a nonexistent entry.

The guarantee is command serialization and version checking within one Server process and one profile, not cross-process ACID across two JSON files and Synax. Crash recovery follows persisted administration intent and the exact secret version. Restoring live on restart does not retroactively issue a success receipt for a historical operation.

Administration operations have no generic pause/resume/cancel/retry control interface and do not claim automatic continuation from an operation checkpoint. Recovery uses the existing configure, enable, revoke or delete commands.

## Secret versions and old data

The encrypted document is upgraded to schema 2; each logical secret stores version records and a monotonically increasing version number. Reading schema 1 preserves existing ciphertext, AAD and version, wrapping only the structure; the new structure is saved on the first write. No other user configuration is read and no keys or raw upstream responses are printed.

An uncommitted prepared version cannot replace the old version referenced by Admin. After success only the current committed version is retained; an initial CAS conflict deletes the new version from that attempt. Unreachable versions left by a process crash are cleaned up on a later successful update, key revocation, deletion or profile deletion. Physical secure erasure by the underlying filesystem is not promised.

## Route ownership

The host generates Provider routes using existing Synax Groups and does not maintain a second model catalog. Conflicts with unrelated Groups, including case conflicts, fail without overriding user configuration. Only Groups created by this bridge and not subsequently replaced externally are revoked. User-provided Groups remain, but do not appear in the production model catalog when no Provider is available.

`ServerConfig.getModelCatalog` lets an embedded host supply a dynamic catalog. The production bin is connected to the current Synax catalog. A standalone embedded Server without this entry point continues to use its explicit static model configuration and does not claim automatic awareness of external Provider changes.

## Verification entry points

- `packages/server/tests/synax-provider-activation.test.ts`: real Registry/Synax, authenticated Admin HTTP socket, model catalog and language calls; timeout, cancellation, retention of old instance, disabled recovery and Group conflicts.
- `packages/runtime/tests/admin-provider-consistency.test.ts`: fault injection for secret writes, initial and final CAS, publication and revocation cleanup; receipt order and disabled rotation.
- `packages/runtime/tests/admin-secret-versions.test.ts`: exact versions, destination binding, discarding failed versions and cleaning up successful versions.

Passing these tests does not replace the prior revision complete browser acceptance, production key custody, real vendor compatibility testing or Linux platform acceptance.
