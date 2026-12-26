import type { AgentRunCheckpoint, LanguageMessage, LanguageToolResultContent } from '@cortx-ai/sdk';
import { recoveryCalls, type RecoveryCall } from '@cortx-ai/core';

export function reviewCheckpoint(checkpoint: AgentRunCheckpoint, id: string, runId: number): RecoveryCall[] | undefined {
  if (checkpoint.sessionId !== id || (checkpoint.runId !== undefined && checkpoint.runId !== runId))
    return [{ id: '?', tool: 'Checkpoint run mismatch', status: 'unknown' }];
  const calls = recoveryCalls(checkpoint);
  return calls.some(call => call.status !== 'completed') ? calls : undefined;
}

export function recoveredMessages(checkpoint: AgentRunCheckpoint): LanguageMessage[] {
  const messages = [...(checkpoint.state.messages ?? [])];
  const calls = recoveryCalls(checkpoint);
  if (!calls.length) return messages;
  if (calls.some(call => call.id === '?' && call.status === 'unknown')) {
    if (messages.at(-1)?.role === 'assistant') messages.pop();
    return messages;
  }
  const saved = new Map(checkpoint.state.pendingToolResults?.map(result => [result.toolCallId, result]));
  const content = calls.map((call): LanguageToolResultContent => saved.get(call.id) ?? {
    type: 'tool-result', toolName: call.tool, toolCallId: call.id, isError: true,
    output: { type: 'error-text', value: call.status === 'not_started' ? 'Not executed' : 'External outcome unknown. Do not repeat this action.' },
  });
  return [...messages, { role: 'tool', content }];
}
