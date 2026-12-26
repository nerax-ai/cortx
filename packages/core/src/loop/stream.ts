import type { AgentLanguageClient as LanguageClient } from '@cortx-ai/sdk';
import type { LanguageTokenUsage } from '@synax-ai/sdk';
import type { AgentEvent, LanguageMessage, LanguageToolCallContent, Tool } from '@cortx-ai/sdk';
import { emitPhaseEvent, withAbortSignal, withTurnDeadline, type AgentLoopRuntime } from './pipeline.js';
import {
  budgetExceededError,
  classifyAgentError,
  toError,
  modelRequestTimeoutError,
} from './errors.js';

export interface StreamModelInput {
  inputIds?: string[];
  reduced?: Extract<AgentEvent, { type: 'context_reduced' }>;
  runtime: AgentLoopRuntime;
  language: LanguageClient;
  model: string;
  messages: LanguageMessage[];
  tools: Tool[];
  spentTokens: number;
  maxOutputTokens?: number;
  temperature?: number;
  iteration: number;
}

export interface StreamModelOutput {
  textBuffer: string;
  thinkingBuffer: string;
  toolCalls: LanguageToolCallContent[];
  finishReason?: string;
  usage?: LanguageTokenUsage;
}

export class StreamIntegrityError extends Error {
  readonly retryable = false;
}
export const classifyError = (error: unknown) => classifyAgentError(
  error instanceof StreamIntegrityError && error.cause ? error.cause : error,
);

const CHARS_PER_ESTIMATED_TOKEN = 4;

function estimateOutputTokens(text: string, thinking: string): number {
  const visibleChars = text.length + thinking.length;
  return visibleChars === 0 ? 0 : Math.ceil(visibleChars / CHARS_PER_ESTIMATED_TOKEN);
}

function assertWithinStreamingBudget(runtime: AgentLoopRuntime, spentTokens: number, nextText: string, nextThinking: string): void {
  const tokenBudget = runtime.limits?.tokenBudget;
  if (tokenBudget === undefined) return;
  if (spentTokens + estimateOutputTokens(nextText, nextThinking) <= tokenBudget) return;
  const error = budgetExceededError(tokenBudget);
  if (!runtime.abortController.signal.aborted) runtime.abortController.abort(error);
  throw error;
}

export async function* streamModel(input: StreamModelInput): AsyncGenerator<AgentEvent, StreamModelOutput> {
  const { runtime, language, model, messages, maxOutputTokens, temperature, tools, iteration } = input;
  const toolCalls: LanguageToolCallContent[] = [];
  const seenCalls = new Set<string>();
  const toolInputBuffers = new Map<string, { name: string; buf: string }>();
  let textBuffer = '';
  let thinkingBuffer = '';
  let finishReason: string | undefined;
  let usage: LanguageTokenUsage | undefined;
  let visibleOutputEmitted = false;

  const requestScope = createModelRequestScope(
    runtime.abortController.signal,
    runtime.limits?.modelRequestTimeoutMs,
  );
  let iterator: AsyncIterator<import('@synax-ai/sdk').LanguageStreamPart> | undefined;
  let completed = false;
  try {
    const request = {
      model,
      messages,
      abortSignal: requestScope.signal,
      maxOutputTokens,
      temperature,
      reasoning: runtime.reasoning,
      responseFormat: runtime.responseFormat,
      tools: tools.length
        ? tools.map((tool) => ({
            type: 'function' as const,
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          }))
        : undefined,
    };
    const stream = language.stream(request);
    iterator = stream[Symbol.asyncIterator]();
    let awaitingFirstPart = true;
    while (true) {
      const next = await withTurnDeadline(runtime.turnDeadline, requestScope.waitForNext(iterator.next()));
      if (next.done) {
        completed = true;
        if (!finishReason) throw new StreamIntegrityError('Missing model finish');
        break;
      }
      const part = next.value;
      if (finishReason) throw new StreamIntegrityError('Unexpected data after model finish');
      if (part.type === 'error') throw new StreamIntegrityError('Model stream reported an error', { cause: part.error });
      if (awaitingFirstPart && input.reduced) yield await emitPhaseEvent(runtime, 'model', iteration, input.reduced);
      if (awaitingFirstPart && input.inputIds?.length) {
        runtime.pendingInputs = undefined;
        yield await emitPhaseEvent(runtime, 'model', iteration, {
          type: 'input_included', inputIds: input.inputIds, iteration,
        });
      }
      awaitingFirstPart = false;
      if (part.type === 'text-delta') {
        visibleOutputEmitted = true;
        const nextText = textBuffer + part.delta;
        assertWithinStreamingBudget(runtime, input.spentTokens, nextText, thinkingBuffer);
        textBuffer = nextText;
        const event: AgentEvent = { type: 'text_delta', delta: part.delta };
        yield await emitPhaseEvent(runtime, 'model', iteration, event);
      } else if (part.type === 'reasoning-delta') {
        visibleOutputEmitted = true;
        const nextThinking = thinkingBuffer + part.delta;
        assertWithinStreamingBudget(runtime, input.spentTokens, textBuffer, nextThinking);
        thinkingBuffer = nextThinking;
        const event: AgentEvent = { type: 'thinking_delta', delta: part.delta };
        yield await emitPhaseEvent(runtime, 'model', iteration, event);
      } else if (part.type === 'tool-input-start') {
        if (!part.id || !part.toolName || seenCalls.has(part.id)) throw new StreamIntegrityError('Invalid tool start');
        seenCalls.add(part.id);
        toolInputBuffers.set(part.id, { name: part.toolName, buf: '' });
      } else if (part.type === 'tool-input-delta') {
        const entry = toolInputBuffers.get(part.id);
        if (!entry) throw new StreamIntegrityError('Unexpected tool delta');
        entry.buf += part.delta;
      } else if (part.type === 'tool-input-end') {
        const entry = toolInputBuffers.get(part.id);
        if (!entry) throw new StreamIntegrityError('Unexpected tool end');
        toolCalls.push({ type: 'tool-call', toolCallId: part.id, toolName: entry.name, input: entry.buf });
        toolInputBuffers.delete(part.id);
      } else if (part.type === 'finish') {
        if (part.finishReason !== 'stop' && part.finishReason !== 'length' && part.finishReason !== 'tool-calls') {
          throw new StreamIntegrityError(`Invalid model finish: ${part.finishReason}`);
        }
        if (toolInputBuffers.size || (part.finishReason === 'tool-calls' && !toolCalls.length)) {
          throw new StreamIntegrityError('Incomplete model tool call');
        }
        for (const count of [part.usage?.inputTokens.total, part.usage?.outputTokens.total]) {
          if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) throw new StreamIntegrityError('Invalid model usage');
        }
        finishReason = part.finishReason;
        usage = part.usage;
      }
    }
  } catch (error) {
    if (visibleOutputEmitted) {
      // Never mutate provider errors (they may be frozen or reused across requests).
      throw new StreamIntegrityError(toError(error).message, { cause: error });
    }
    throw error;
  } finally {
    requestScope.dispose();
    if (!completed && iterator?.return) {
      // Signal first. An uncooperative iterator must not make cancellation unbounded.
      const closing = Promise.resolve().then(() => iterator!.return!()).catch(error => runtime.logger.warn('Provider stream cleanup failed', error));
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([closing, new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })]);
      if (timer) clearTimeout(timer);
    }
  }

  return { textBuffer, thinkingBuffer, toolCalls, finishReason, usage };
}

function createModelRequestScope(parent: AbortSignal, timeoutMs: number | undefined): {
  signal: AbortSignal;
  waitForNext<T>(operation: Promise<T>): Promise<T>;
  dispose(): void;
} {
  const timeoutController = new AbortController();
  const signal = AbortSignal.any([parent, timeoutController.signal]);
  return {
    signal,
    async waitForNext<T>(operation: Promise<T>): Promise<T> {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        if (timeoutMs === undefined) return await withAbortSignal(signal, operation);
        return await Promise.race([
          withAbortSignal(signal, operation),
          new Promise<T>((_, reject) => {
            timeout = setTimeout(() => {
              const error = modelRequestTimeoutError(timeoutMs);
              timeoutController.abort(error);
              reject(error);
            }, timeoutMs);
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    },
    dispose() { timeoutController.abort(new Error('Model request closed')); },
  };
}
