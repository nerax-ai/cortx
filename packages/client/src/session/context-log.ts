import type { ChangeReader } from '../changes/agent-changes.js';
import { durablePage } from './durable-history.js';
import type { WebRuntimeSessionInfo } from './contracts.js';

export interface ContextLog {
  title: string;
  rows: { sequence: number; label: string; original?: string }[];
  before?: number;
  truncated: boolean;
}

export async function contextLog(
  session: Pick<WebRuntimeSessionInfo, 'id' | 'runtimeIncarnation' | 'usage' | 'contextUsage' | 'contextWindowTokens'>, read: ChangeReader,
  before?: number, limit = 40,
): Promise<ContextLog> {
  const page = await read(before, limit);
  const events = durablePage(page.events, session.id);
  if (!events || page.resetRequired || (page.runtimeIncarnation && session.runtimeIncarnation !== page.runtimeIncarnation)
    || (before !== undefined && events.at(-1)?.sequence !== before - 1)) throw new Error('History changed; refresh context');
  const context = session.contextUsage ?? session.usage?.context;
  const title = (context?.usedSource === 'runtime_estimate' ? 'Estimated context: ' + context.usedTokens : 'Latest input: ' + (context?.requestInputTokens ?? 'unknown')) + ' tokens · window: '
    + (context?.windowTokens ?? session.contextWindowTokens ?? 'unknown') + ' · breakdown estimated';
  const rows: ContextLog['rows'] = [];
  for (const { event, sequence, runId } of events.reverse()) {
    const add = (label: string, original?: string) => rows.push({ sequence, label: '#' + sequence + ' · Run ' + runId + ' · ' + label, original });
    switch (event.type) {
      case 'context_reduced':
        add('Request ' + event.iteration + ': ' + event.count + ' duplicates in messages ' + event.first + '–' + event.last
          + ' · ' + event.savedCharacters + ' characters saved'); break;
      case 'compaction':
        if (event.phase === 'end') add('Summary through history message ' + (event.through ?? '?')
          + ' · ' + event.beforeCount + ' → ' + (event.afterCount ?? '?')); break;
      case 'context_overflow': add('Context window exceeded'); break;
      case 'error':
        if (event.code === 'context_overflow') add('No safe reduction · shorten the input or fork earlier');
        break;
      case 'user_message': add('User', event.message); break;
      case 'steered': add('Steering', event.message); break;
      case 'text': add('Assistant', event.content); break;
      case 'tool_result': add('Tool ' + event.toolCallId, typeof event.result === 'string' ? event.result : JSON.stringify(event.result)); break;
    }
  }
  const start = events.at(-1)?.sequence;
  return { title, rows, before: page.hasMoreBefore ? start : undefined, truncated: !page.hasMoreBefore && (start ?? 1) > 1 };
}
