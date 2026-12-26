import { snapshotAgentData } from '@cortx-ai/sdk';
import type { LanguageTokenUsage } from '@synax-ai/sdk';
import type { AgentEvent, ErrorCode, LanguageMessage, LanguageToolCallContent, Tool } from '@cortx-ai/sdk';
import { applyModelRequestDecisions, boundaryContext, decide } from './decisions.js';
import { classifyError, streamModel } from './stream.js';
import { commitCompaction, emitPhaseEvent, withTurnDeadline, type AgentLoopPhaseInput, type AgentLoopRuntime } from './pipeline.js';
import { activeMessages, validateCompaction, reduceRepeatedOutputs } from '../context.js';
import { isRetryableModelRequestTimeoutError, normalizeAgentError, toError } from './errors.js';

const DEFAULT_RETRY_DELAY_MS = 1_000;

export interface ModelPhaseInput extends AgentLoopPhaseInput {
  answerPrefix: string;
  spentTokens: number;
  systemMessages: LanguageMessage[];
  messages: LanguageMessage[];
  tools: Tool[];
  iteration: number;
  retryCount: number;
  maxRetries: number;
  overflowRecoveryCount: number;
  maxOverflowRecoveries: number;
}

export type ModelPhaseOutcome =
  | {
      action: 'complete';
      textBuffer: string;
      thinkingBuffer: string;
      toolCalls: LanguageToolCallContent[];
      tools: Tool[];
      finishReason?: string;
      usage?: LanguageTokenUsage;
      retryCount: number;
      overflowRecoveryCount: number;
    }
  | { action: 'recoveredContext'; retryCount: number; overflowRecoveryCount: number }
  | { action: 'terminal'; event: AgentEvent; retryCount: number; overflowRecoveryCount: number };

export async function* runModelPhase(input: ModelPhaseInput): AsyncGenerator<AgentEvent, ModelPhaseOutcome> {
  const { runtime, systemMessages, messages, tools, iteration, maxRetries, maxOverflowRecoveries } = input;
  const { language, model, maxOutputTokens, temperature, extensions, sessionId } = runtime;

  let retryCount = input.retryCount;
  let overflowRecoveryCount = input.overflowRecoveryCount;
  const context = activeMessages(messages, runtime.compaction);
  // activeMessages is already detached; do not clone the full archive again.
  let transformedMessages: LanguageMessage[] = extensions.messagesTransforms.length
    ? snapshotAgentData([...systemMessages, ...context]) : [...systemMessages, ...context];
  for (const contribution of extensions.messagesTransforms) {
    const result = await decide(runtime, () => contribution.transformMessages({ messages: transformedMessages }));
    transformedMessages = result.messages;
  }
  while (true) {
    // Every actual provider attempt crosses this boundary, but retries are not
    // new user submissions and do not accumulate temporary request transforms.
    const modelPolicy = await decide(runtime, () =>
      applyModelRequestDecisions(extensions, {
        ...boundaryContext(runtime),
        sessionId,
        iteration,
        messages: transformedMessages,
        tools,
      }),
    );
    if (modelPolicy.action === 'deny') {
      return {
        action: 'terminal',
        event: { type: 'error', error: new Error(modelPolicy.reason), code: modelPolicy.code ?? 'client_error' },
        retryCount,
        overflowRecoveryCount,
      };
    }
    try {
      if (new Set(modelPolicy.tools.map(tool => tool.name)).size !== modelPolicy.tools.length)
        throw new Error('Model request contains duplicate tool names');
      // Don't infer inclusion from admission or a matching string elsewhere
      // in history. A rewritten or compacted input stays unconfirmed.
      const inputIds = runtime.pendingInputs?.filter(item => {
        const through = runtime.compaction?.through ?? 0;
        if (item.index < through || modelPolicy.messages.length !== systemMessages.length + context.length) return false;
        const index = systemMessages.length + context.length - (messages.length - item.index);
        return JSON.stringify(modelPolicy.messages[index]) === JSON.stringify(item.message);
      }).map(item => item.id);
      // Only exact duplicates in the final, authorized request qualify.
      const reduced = reduceRepeatedOutputs(modelPolicy.messages, iteration);
      const streamResult = yield* streamModel({
        inputIds, reduced,
        runtime,
        spentTokens: input.spentTokens,
        language,
        model,
        messages: modelPolicy.messages,
        maxOutputTokens,
        temperature,
        tools: modelPolicy.tools,
        iteration,
      });

      if (streamResult.thinkingBuffer) {
        const event: AgentEvent = { type: 'thinking', content: streamResult.thinkingBuffer };
        yield await emitPhaseEvent(runtime, 'model', iteration, event);
      }
      if (streamResult.textBuffer) {
        const event: AgentEvent = { type: 'text', content: input.answerPrefix + streamResult.textBuffer };
        yield await emitPhaseEvent(runtime, 'model', iteration, event);
      }

      return {
        action: 'complete',
        textBuffer: streamResult.textBuffer,
        thinkingBuffer: streamResult.thinkingBuffer,
        toolCalls: streamResult.toolCalls,
        tools: modelPolicy.tools.slice(),
        finishReason: streamResult.finishReason,
        usage: streamResult.usage,
        retryCount: 0,
        overflowRecoveryCount,
      };
    } catch (caught) {
      const error = toError(caught);
      const code = classifyError(caught);
      if (('retryable' in error && error.retryable === false) || runtime.abortController.signal.aborted) {
        return { action: 'terminal', event: { type: 'error', error, code }, retryCount, overflowRecoveryCount };
      }

      if (code === 'context_overflow') {
        overflowRecoveryCount++;
        const overflowEvent: AgentEvent = { type: 'context_overflow', messages: snapshotAgentData(context) };
        yield await emitPhaseEvent(runtime, 'model', iteration, overflowEvent);

        if (
          extensions.lifecycle.filter((item) => item.handleContextOverflow).length &&
          overflowRecoveryCount <= maxOverflowRecoveries
        ) {
          for (const item of extensions.lifecycle) {
            if (item.beforeCompaction) await decide(runtime, () => item.beforeCompaction!(boundaryContext(runtime)));
          }
          for (const contribution of extensions.lifecycle.filter((item) => item.handleContextOverflow)) {
            const result = await decide(runtime, () =>
              contribution.handleContextOverflow!({ ...boundaryContext(runtime), messages: snapshotAgentData(context), history: snapshotAgentData(messages), compaction: snapshotAgentData(runtime.compaction) }),
            ).catch(error => {
              if (runtime.abortController.signal.aborted || classifyError(error) === 'timeout') throw error;
              return { action: 'decline' as const };
            });
            if (result.action === 'recover') {
              const beforeCount = context.length;
              const compacted = snapshotAgentData({ through: result.through, summary: result.summary });
              const latest = messages.map(message => message.role).lastIndexOf('user');
              if ((latest >= 0 && compacted.through > latest) ||
                messages.slice(0, compacted.through).some(message => message.role === 'system')) {
                return { action: 'terminal', retryCount, overflowRecoveryCount, event: { type: 'error', code: 'context_overflow',
                  error: new Error('Summary would remove a protected instruction. Shorten the input or fork earlier.') } };
              }
              try { validateCompaction(messages, compacted, runtime.compaction); }
              catch {
                return { action: 'terminal', retryCount, overflowRecoveryCount, event: { type: 'error', code: 'context_overflow',
                  error: new Error('Unsafe summary boundary. History preserved; shorten the input or fork earlier.') } };
              }
              yield await emitPhaseEvent(runtime, 'model', iteration, {
                type: 'compaction',
                phase: 'start',
                sessionId,
                runId: runtime.runId,
                beforeCount,
              });
              const end: AgentEvent = {
                type: 'compaction',
                phase: 'end',
                sessionId,
                runId: runtime.runId,
                beforeCount,
                through: compacted.through,
                afterCount: compacted.summary.length + messages.length - compacted.through,
              };
              await commitCompaction(runtime, iteration, compacted, end);
              for (const item of extensions.lifecycle) {
                if (item.afterCompaction) await decide(runtime, () => item.afterCompaction!(boundaryContext(runtime)));
              }
              yield await emitPhaseEvent(runtime, 'model', iteration, end);
              return { action: 'recoveredContext', retryCount, overflowRecoveryCount };
            }
          }
        }

        return {
          action: 'terminal',
          event: { type: 'error', error: new Error('Context window exceeded. Shorten the input or fork earlier.', { cause: error }), code: 'context_overflow' },
          retryCount,
          overflowRecoveryCount,
        };
      }

      const retryDelay = await resolveRetryDelay(runtime, error, code, retryCount, maxRetries);
      if (retryDelay !== undefined) {
        retryCount++;
        await withTurnDeadline(runtime.turnDeadline, delay(retryDelay, runtime.abortController.signal));
        continue;
      }

      return {
        action: 'terminal',
        event: { type: 'error', error, code },
        retryCount,
        overflowRecoveryCount,
      };
    }
  }
}

async function resolveRetryDelay(
  runtime: AgentLoopRuntime,
  error: Error,
  code: ErrorCode,
  retryCount: number,
  maxRetries: number,
): Promise<number | undefined> {
  if (
    retryCount >= maxRetries ||
    runtime.abortController.signal.aborted ||
    code === 'user_abort' ||
    code === 'budget_exceeded' ||
    code === 'max_iterations' ||
    (code === 'timeout' && !isRetryableModelRequestTimeoutError(error))
  )
    return undefined;

  if (!runtime.extensions.lifecycle.filter((item) => item.recoverError).length) {
    return code === 'rate_limited' || code === 'stream_error' || isRetryableModelRequestTimeoutError(error)
      ? DEFAULT_RETRY_DELAY_MS
      : undefined;
  }

  const errorEvent = normalizeAgentError(error, code);
  for (const contribution of runtime.extensions.lifecycle.filter((item) => item.recoverError)) {
    const result = await decide(runtime, () =>
      contribution.recoverError!({ ...boundaryContext(runtime), event: errorEvent, error, code }),
    );
    if (result.action === 'retry') return result.delayMs ?? DEFAULT_RETRY_DELAY_MS;
  }
  return undefined;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
