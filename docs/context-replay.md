# Long-session request comparison

Only when successful plain-text outputs from the same tool are identical verbatim, each message has exactly one result, and each result is at least 2048 characters long, replace earlier duplicates with positional references in the final authorized request copy. Keep the most recent copy and all call IDs, ordering, user messages and system messages. Do not modify persistent history or deduplicate failed, binary or multi-result messages. Existing overflow summaries must not cross the latest user decision or system instruction, or split a call/result pair. When no safe reduction is available, ask the user to shorten the input or fork from an earlier turn; do not make an additional background model request.

In Web, expand Context · reductions and original events and select a numbered original event; pagination is available. In TUI, use /context, /context before N, /context show N page P and /context close. Event sequence numbers and message positions within a single request are different coordinates. The original text here is the saved event (any truncation by the tool still applies), not the current file. The latest provider input usage is unknown when it was not recorded; usage breakdowns are estimates and cannot be used for billing.

## Offline comparison

Run `bun --no-env-file scripts/benchmark-context.ts`. With Bun 1.3.14, each fixed history was warmed up 5 times and measured 50 times. Input is roughly estimated as serialized character count divided by 4, rounded up. Times include only reduction and serialization and are medians in milliseconds.

| Sample | Estimated input (before → after) | Local time (before → after) | Reconstruction checks (before → after) |
| --- | ---: | ---: | ---: |
| 20 identical large results | 42,112 → 3,433 | 0.030 → 0.016 | 50/50 → 50/50 |
| 100 distinct results | 58,220 → 58,220 | 0.057 → 0.112 | 50/50 → 50/50 |
| 20 appended instructions, 4 repeated outputs | 42,330 → 9,754 | 0.030 → 0.024 | 50/50 → 50/50 |

Scanning adds overhead when there are no duplicates. The checks verify that references reconstruct each item in the original request; they do not measure model task completion. No external quota was used. Actual model completion rate, input tokens, time to first token and total cost were not measured, and these results do not promise production gains.
