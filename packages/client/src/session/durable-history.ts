import type { RuntimeAgentEventEnvelope } from '@cortx-ai/sdk';
import { isRuntimeEnvelope } from './api-client.js';

// A retained page need not start at one, but it must describe one contiguous
// interval. Validate the entire replacement before clearing a working view.
export function durablePage(items: RuntimeAgentEventEnvelope[], sessionId: string): RuntimeAgentEventEnvelope[] | undefined {
  const events = new Map<number, RuntimeAgentEventEnvelope>();
  for (const item of items) {
    if (!isRuntimeEnvelope(item) || item.sessionId !== sessionId || !Number.isSafeInteger(item.sequence) || item.sequence < 1) return;
    if (!events.has(item.sequence)) events.set(item.sequence, item);
  }
  const ordered = [...events.values()].sort((a, b) => a.sequence - b.sequence);
  if (ordered.length && ordered.at(-1)!.sequence - ordered[0].sequence + 1 !== ordered.length) return;
  return ordered;
}
