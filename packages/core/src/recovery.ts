import type { AgentRunCheckpoint } from '@cortx-ai/sdk';
import { isToolCallContent } from './message-helpers.js';

export interface RecoveryCall {
  id: string;
  tool: string;
  status: 'completed' | 'not_started' | 'unknown' | 'interrupted';
}

export function recoveryCalls(checkpoint: AgentRunCheckpoint): RecoveryCall[] {
  const { messages, toolIntents, pendingToolResults = [] } = checkpoint.state;
  const last = messages?.at(-1);
  const calls = last?.role === 'assistant' && Array.isArray(last.content)
    ? Array.from(last.content as Iterable<unknown>).filter(isToolCallContent) : [];
  const corrupt: RecoveryCall[] = [{ id: '?', tool: 'Incomplete checkpoint', status: 'unknown' }];
  if (!Array.isArray(pendingToolResults) || (toolIntents !== undefined && !Array.isArray(toolIntents))) return corrupt;
  if (checkpoint.kind === 'turn_start' && toolIntents === undefined && !calls.length)
    return [{ id: '?', tool: 'Legacy checkpoint without execution evidence', status: 'unknown' }];
  const names = new Map(calls.map(call => [call.toolCallId, call.toolName]));
  if (names.size !== calls.length || calls.some(call => !call.toolCallId || !call.toolName) ||
      toolIntents?.some(id => !names.has(id)) ||
      pendingToolResults.some(result => !result || result.type !== 'tool-result' || !result.output ||
        !names.has(result.toolCallId) || names.get(result.toolCallId) !== result.toolName)) return corrupt;
  const completed = new Set(pendingToolResults.map(result => result.toolCallId));
  if (completed.size !== pendingToolResults.length) return corrupt;
  if (!calls.length && (checkpoint.kind === 'tool_intent' || checkpoint.kind === 'tool_result')) return corrupt;
  return calls.map(({ toolName: tool, toolCallId: id }) => ({
    tool, id, status: completed.has(id) ? 'completed'
      : !toolIntents || toolIntents.includes(id) ? 'unknown' : 'not_started',
  }));
}
