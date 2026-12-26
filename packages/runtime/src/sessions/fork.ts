import { createHash } from 'node:crypto';
import type { LanguageMessage, RuntimeAgentEventEnvelope } from '@cortx-ai/sdk';
import { RuntimeError } from '../errors.js';
import type { RuntimeSessionCopyRequest } from '../session.js';

export function completedBoundary(messages: LanguageMessage[]) {
  if (messages.at(-1)?.role !== 'assistant') return;
  try {
    return { count: messages.length, digest: createHash('sha256').update(JSON.stringify(messages)).digest('hex') };
  } catch { return; } // Non-serializable histories are not eligible for positioned copies.
}

export function selectPrefix(
  events: RuntimeAgentEventEnvelope[], messages: LanguageMessage[], point: NonNullable<RuntimeSessionCopyRequest['point']>,
) {
  const selected = events.filter(item => item.sequence <= point.throughSequence);
  const last = selected.at(-1);
  if (!last || last.sequence !== point.throughSequence || last.event.type !== 'done' || !last.event.boundary ||
      selected.some((item, i) => item.sequence !== i + 1) ||
      !selected.some(item => item.runId === last.runId && item.event.type === 'turn_start'))
    throw new RuntimeError('conflict', 'A complete recorded run is required; refresh the fork preview');
  const { count, digest } = last.event.boundary;
  const prefix = messages.slice(0, count);
  if (!Number.isSafeInteger(count) || count < 1 || count > messages.length || completedBoundary(prefix)?.digest !== digest)
    throw new RuntimeError('conflict', 'The original message boundary can no longer be verified');
  const prompts = selected.flatMap(item => item.event.type === 'user_message' ? [item.event.message] : []);
  return { events: selected, messages: prefix, prompts: prompts.slice(-100), runId: last.runId };
}
