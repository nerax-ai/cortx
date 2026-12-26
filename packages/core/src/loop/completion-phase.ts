import type { LanguageTokenUsage } from '@synax-ai/sdk';
import type { AgentDoneUsage, AgentEvent, AgentInputDelivery } from '../types.js';
import type { LanguageMessage } from '@cortx-ai/sdk';
import { boundaryContext, decide } from './decisions.js';
import { submitInput } from './input.js';
import { messageText } from '../message-helpers.js';
import { emitPhaseEvent, type AgentLoopPhaseInput } from './pipeline.js';

export type CompletionPhaseOutcome =
  | { action: 'continue'; autoContinueCount: number }
  | { action: 'done'; autoContinueCount: number };

export interface CompletionPhaseInput extends AgentLoopPhaseInput {
  finishReason?: string;
  thinkingBuffer: string;
  textBuffer: string;
  usage?: LanguageTokenUsage;
  lastRequest?: LanguageTokenUsage;
  autoContinueCount: number;
  autoContinueLimit: number;
  messages: LanguageMessage[];
  iteration: number;
}

function normalizeLanguageTokenUsage(usage: LanguageTokenUsage): AgentDoneUsage {
  const result: AgentDoneUsage = {
    inputTokens: usage.inputTokens.total ?? 0,
    outputTokens: usage.outputTokens.total ?? 0,
  };
  if (usage.inputTokens.noCache !== undefined) result.noCacheInputTokens = usage.inputTokens.noCache;
  if (usage.inputTokens.cacheRead !== undefined) result.cacheReadTokens = usage.inputTokens.cacheRead;
  if (usage.inputTokens.cacheWrite !== undefined) result.cacheCreationTokens = usage.inputTokens.cacheWrite;
  if (usage.outputTokens.reasoning !== undefined) result.reasoningTokens = usage.outputTokens.reasoning;
  return result;
}

export async function* runCompletionPhase(
  input: CompletionPhaseInput,
): AsyncGenerator<AgentEvent, CompletionPhaseOutcome> {
  const { runtime, finishReason, thinkingBuffer, textBuffer, usage, autoContinueLimit, messages, iteration } = input;
  const { controller } = runtime;
  let autoContinueCount = input.autoContinueCount;
  const isTruncated = finishReason === 'length';

  if (isTruncated && autoContinueCount < autoContinueLimit) {
    autoContinueCount++;
    messages.push({
      role: 'assistant',
      content: [
        ...(thinkingBuffer ? [{ type: 'reasoning' as const, reasoning: thinkingBuffer }] : []),
        ...(textBuffer ? [{ type: 'text' as const, text: textBuffer }] : []),
      ],
    });
    messages.push({ role: 'user', content: [{ type: 'text' as const, text: 'Continue where you left off.' }] });
    const event: AgentEvent = { type: 'follow_up', message: 'auto-continue (output truncated)' };
    yield await emitPhaseEvent(runtime, 'completion', iteration, event);
    const turnEnd: AgentEvent = { type: 'turn_end', iteration, toolCallCount: 0 };
    yield await emitPhaseEvent(runtime, 'turn', iteration, turnEnd);
    return { action: 'continue', autoContinueCount };
  }

  if (!isTruncated) autoContinueCount = 0;
  if (thinkingBuffer || textBuffer) {
    messages.push({
      role: 'assistant',
      content: [
        ...(thinkingBuffer ? [{ type: 'reasoning' as const, reasoning: thinkingBuffer }] : []),
        ...(textBuffer ? [{ type: 'text' as const, text: textBuffer }] : []),
      ],
    });
  }

  // A text-only model response has no tool boundary at which to steer.
  // Consume pending steering here before considering ordinary follow-ups.
  if (controller?.isSteered) {
    const inputs: AgentInputDelivery[] = controller.consumeSteeringDeliveries?.()
      ?? controller.consumeSteering().map(message => ({ message }));
    for (const input of inputs) {
      if (!(yield* submitInput(runtime, messages, { ...input, source: 'steer' }, iteration)))
        return { action: 'done', autoContinueCount };
      yield await emitPhaseEvent(runtime, 'control', iteration, { type: 'steered', message: messageText(input.message) });
    }
    if (inputs.length) {
      yield await emitPhaseEvent(runtime, 'turn', iteration, { type: 'turn_end', iteration, toolCallCount: 0 });
      return { action: 'continue', autoContinueCount };
    }
  }

  if (controller?.hasFollowUps) {
    const deliveries: AgentInputDelivery[] = controller.consumeFollowUpDeliveries?.() ??
      controller.consumeFollowUps().map((message) => ({ message }));
    for (const delivery of deliveries) {
      const message = delivery.message;
      if (!(yield* submitInput(runtime, messages, { message, source: 'follow_up', inputId: delivery.inputId }, iteration))) return { action: 'done', autoContinueCount };
      const event: AgentEvent = {
        type: 'follow_up',
        message: messageText(message) || 'follow-up',
        ...(delivery.inputId ? { inputId: delivery.inputId } : {}),
      };
      yield await emitPhaseEvent(runtime, 'completion', iteration, event);
    }
    const turnEnd: AgentEvent = { type: 'turn_end', iteration, toolCallCount: 0 };
    yield await emitPhaseEvent(runtime, 'turn', iteration, turnEnd);
    return { action: 'continue', autoContinueCount };
  }

  const continuationCount = runtime.stopContinuationCount ?? 0;
  if (continuationCount < autoContinueLimit) {
    for (const contribution of runtime.extensions.lifecycle) {
      if (!contribution.beforeStop) continue;
      const decision = await decide(runtime, () => contribution.beforeStop!({ ...boundaryContext(runtime), iteration, continuationCount }));
      if (decision.action === 'continue') {
        runtime.stopContinuationCount = continuationCount + 1;
        messages.push({ role: 'user', content: [{ type: 'text', text: decision.message }] });
        yield await emitPhaseEvent(runtime, 'turn', iteration, { type: 'turn_end', iteration, toolCallCount: 0 });
        return { action: 'continue', autoContinueCount };
      }
    }
  }
  const turnEnd: AgentEvent = { type: 'turn_end', iteration, toolCallCount: 0 };
  yield await emitPhaseEvent(runtime, 'turn', iteration, turnEnd);
  const measured = usage ? normalizeLanguageTokenUsage(usage) : undefined;
  if (measured && input.lastRequest) measured.lastRequest = normalizeLanguageTokenUsage(input.lastRequest);
  const done: AgentEvent = { type: 'done', usage: measured };
  // A partial run cannot be billed as a total, but its latest prompt can
  // still be measured independently of earlier tool calls or continuations.
  const last = input.lastRequest;
  if (!measured && last?.inputTokens.total !== undefined) {
    done.context = {
      requestInputTokens: last.inputTokens.total,
      requestOutputTokens: last.outputTokens.total,
      requestNoCacheInputTokens: last.inputTokens.noCache,
      requestCacheReadTokens: last.inputTokens.cacheRead,
      requestCacheCreationTokens: last.inputTokens.cacheWrite,
      breakdown: [],
    };
  }
  yield await emitPhaseEvent(runtime, 'completion', iteration, done);
  return { action: 'done', autoContinueCount };
}
