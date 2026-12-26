import { snapshotAgentData } from '@cortx-ai/sdk';
import type { AgentCompaction, LanguageMessage } from '@cortx-ai/sdk';

export function activeMessages(history: LanguageMessage[], compaction?: AgentCompaction): LanguageMessage[] {
  return snapshotAgentData(compaction ? [...compaction.summary, ...history.slice(compaction.through)] : history);
}

export function validateCompaction(
  history: LanguageMessage[],
  next: AgentCompaction,
  previous?: AgentCompaction,
): void {
  if (
    !Number.isInteger(next.through) ||
    next.through < (previous?.through ?? 0) ||
    next.through < 1 ||
    next.through > history.length ||
    !Array.isArray(next.summary)
  ) {
    throw new Error('Invalid compaction history boundary');
  }
  // A prefix may end only after every included tool call has its result.
  const pending = new Set<string>();
  for (const message of history.slice(0, next.through)) {
    for (const part of message.content) {
      if (typeof part === 'string') continue;
      if (part.type === 'tool-call') pending.add(part.toolCallId);
      if (part.type === 'tool-result') pending.delete(part.toolCallId);
    }
  }
  if (pending.size) throw new Error('Compaction boundary splits a tool call and result');
}

// Operate only on the isolated request clone. Keep the latest exact copy in
// full and preserve each older tool ID, name, order and result envelope.
export function reduceRepeatedOutputs(request: LanguageMessage[], iteration: number) {
  const seen = new Map<string, Map<string, number>>();
  let first = request.length, last = 0, savedCharacters = 0, count = 0;
  for (let i = request.length - 1; i >= 0; --i) {
    const message = request[i]!;
    // A message reference must identify exactly one retained output.
    if (message.role !== 'tool' || message.content.length !== 1) continue;
    for (const part of message.content) {
      if (part.type !== 'tool-result' || part.isError || part.output.type !== 'text') continue;
      const text = part.output.value;
      if (text.length < 2048) continue;
      let byOutput = seen.get(part.toolName);
      if (!byOutput) seen.set(part.toolName, byOutput = new Map());
      const retained = byOutput.get(text);
      if (retained === undefined) { byOutput.set(text, i); continue; }
      if (retained === i) continue;
      const note = '[Identical output retained at request message ' + (retained + 1) + ']';
      part.output = { type: 'text', value: note };
      first = i + 1;
      last = Math.max(last, first);
      savedCharacters += text.length - note.length;
      count++;
    }
  }
  return count ? { type: 'context_reduced' as const, count, first, last, savedCharacters, iteration } : undefined;
}
