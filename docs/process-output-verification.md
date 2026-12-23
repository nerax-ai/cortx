# Process output reading and retention

Process output remains managed by the existing Runtime Operation; no output service or UI state store is added.

- `nextSequence` is the producer's tail cursor; it does not prove the caller received every earlier chunk.
- An explicit `after/limit` read returns the requested page. An empty page means there are no new chunks for that read, not that history was deleted.
- The Runtime persistent snapshot and the Client's current view each retain at most the latest 512 observed chunks of the same output generation, deduplicated by sequence. A new generation after retry does not inherit the old output.
- List and default reads return bounded snapshots. Cancellation, closure and session cancellation policies read the final bounded tail before releasing the process. New consumers can still read saved output after completion.
- Archive pages still use the existing Provider contract and do not present bounded snapshots as complete terminal logs. When a terminal state is no longer connected to the Provider, reads beyond the retention window explicitly indicate an unrecoverable gap.

Verification includes Provider unit tests that respect real cursors, Client empty-page/lifecycle/generation regression tests, and HTTP and Client consumers of a real official restricted process in the existing `test:browser-preview-composition`. Cross-repository verification requires building the pinned official package and Cortx first. The platform prerequisites in the [Browser composition verification guide](browser-preview-verification.md) apply; unsupported process execution on Linux must not be reported as passing.
