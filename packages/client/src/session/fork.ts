import type { ChangeReader } from '../changes/agent-changes.js';
import type { SessionCopyCommand } from '../product/controller.js';
import type { WebRuntimeSessionInfo } from './contracts.js';
import { durablePage } from './durable-history.js';

export type ForkPoint = NonNullable<SessionCopyCommand['point']>;
export interface ForkPreview {
  point: ForkPoint;
  runId: number;
  prompt: string;
  answer: string;
  commandId: string;
  productRevision?: number;
}

export async function forkPreviews(
  session: Pick<WebRuntimeSessionInfo, 'id' | 'projectionAsOfSequence' | 'runtimeIncarnation' | 'runPhase' | 'sessionHealth'>,
  read: ChangeReader,
): Promise<ForkPreview[]> {
  if (session.runPhase !== 'idle' || session.sessionHealth === 'durability_failed')
    throw new Error('Wait for the run to finish and refresh the source session.');
  const expectedSequence = session.projectionAsOfSequence;
  const result: ForkPreview[] = [];
  let before = expectedSequence + 1;
  let preview: ForkPreview | undefined;
  let started = false;
  // Bounded preview, no model call or transcript stored in a command.
  for (let n = 0; n < 20 && before > 1; n++) {
    const page = await read(before, 250);
    const events = durablePage(page.events, session.id);
    if (!events || page.resetRequired || (page.runtimeIncarnation && page.runtimeIncarnation !== session.runtimeIncarnation)
      || events.at(-1)?.sequence !== before - 1)
      throw new Error('The event history changed or is incomplete. Refresh before forking.');
    for (const { event, runId, sequence } of events.reverse()) {
      if (event.type === 'done') {
        started = false;
        preview = event.boundary ? {
          runId, commandId: crypto.randomUUID(), prompt: '', answer: '',
          point: { throughSequence: sequence, expectedSequence, expectedRuntimeIncarnation: session.runtimeIncarnation },
        } : undefined;
      }
      if (!preview || runId !== preview.runId) continue;
      if (event.type === 'text' && !preview.answer) preview.answer = event.content.slice(0, 180);
      if (event.type === 'turn_start') started = true;
      if (event.type === 'user_message' && event.source === 'prompt' && started) {
        preview.prompt = event.message.slice(0, 160);
        result.push(preview);
        preview = undefined;
      }
    }
    before = events.at(-1)!.sequence;
    if (!page.hasMoreBefore) {
      if (before !== 1) throw new Error('Earlier events are no longer retained. Fork unavailable.');
      break;
    }
  }
  return result;
}
