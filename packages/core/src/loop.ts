import { snapshotAgentData } from '@cortx-ai/sdk';
import type { AgentLanguageClient as LanguageClient } from '@cortx-ai/sdk';
import type { LanguageTokenUsage } from '@synax-ai/sdk';
import {
  createEmptyAgentRuntimeExtensions,
  noopLogger,
  AGENT_RUN_CHECKPOINT_SCHEMA_VERSION,
  DEFAULT_MAX_ITERATIONS,
  type AgentRunCheckpoint,
  type AgentCompaction,
  type AgentRuntimeExtensions,
  type LanguageMessage,
  type LanguageToolCallContent,
} from '@cortx-ai/sdk';
import type { CortxConfig, AgentController, AgentEvent } from './types.js';
import { AgentLoopController } from './types.js';
import { isToolCallContent } from './message-helpers.js';
import { recoveryCalls } from './recovery.js';
import { makeToolResult } from './loop/tool-phase.js';
import { submitInput } from './loop/input.js';
import { decide } from './loop/decisions.js';
import { normalizeAgentError } from './loop/errors.js';
import { runModelPhase } from './loop/model-phase.js';
import { runCompletionPhase } from './loop/completion-phase.js';
import { prepareToolPhase } from './loop/tool-prepare-phase.js';
import { executeToolPhase } from './loop/tool-execute-phase.js';
import { userAbortEvent, maxIterationsEvent } from './loop/control.js';
import {
  createTurnDeadline,
  emitPhaseEvent,
  runLoopPhaseGenerator,
  type AgentLoopPhaseName,
  type AgentLoopRuntime,
} from './loop/pipeline.js';
import { userAbortError } from './loop/errors.js';
import { cancellableStream } from './stream-control.js';

export interface AgentLoopOptions extends CortxConfig {
  language: LanguageClient;
  extensions?: AgentRuntimeExtensions;
  messages?: LanguageMessage[];
  controller?: AgentController;
  skipInitialLlm?: boolean;
  sessionId?: string;
  resumeCheckpoint?: AgentRunCheckpoint;
  inputId?: string;
  compaction?: AgentCompaction;
  isContextCurrent?: () => boolean;
  onCompaction?: (compaction: AgentCompaction) => void;
  onCheckpointCommitted?: () => void;
}

export function agentLoop(opts: AgentLoopOptions): AsyncGenerator<AgentEvent> {
  const abortController = new AbortController();
  return cancellableStream(runAgentLoop(opts, abortController), () => {
    abortController.abort(userAbortError('Agent iterator closed'));
    opts.controller?.rejectPendingQuestions('Agent iterator closed');
  });
}

async function* runAgentLoop(opts: AgentLoopOptions, abortController: AbortController): AsyncGenerator<AgentEvent> {
  const {
    language,
    model,
    reasoning,
    system,
    tools = [],
    extensions = createEmptyAgentRuntimeExtensions(),
    messages: inputMessages = [],
    maxIterations = DEFAULT_MAX_ITERATIONS,
    maxOutputTokens,
    temperature,
    workingDirectory = process.cwd(),
    logger = noopLogger,
    askUser,
    controller,
    skipInitialLlm = false,
  } = opts;

  if (opts.resumeCheckpoint?.state.messages) {
    inputMessages.length = 0;
    inputMessages.push(...snapshotAgentData(opts.resumeCheckpoint.state.messages));
  }
  const messages = inputMessages;
  const pendingToolResults: import('@cortx-ai/sdk').LanguageToolResultContent[] =
    snapshotAgentData(opts.resumeCheckpoint?.state.pendingToolResults ?? []);
  const allTools = [...tools, ...extensions.tools];
  const toolNames = new Set<string>();
  for (const tool of allTools) {
    if (toolNames.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
    toolNames.add(tool.name);
  }
  const sessionId =
    opts.sessionId ??
    opts.resumeCheckpoint?.sessionId ??
    `sess_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const runtime: AgentLoopRuntime = {
    language,
    model,
    reasoning,
    maxOutputTokens,
    responseFormat: snapshotAgentData(opts.responseFormat),
    temperature,
    workingDirectory,
    extensions,
    logger,
    sessionId,
    abortController,
    controller,
    askUser,
    hasUI: opts.hasUI ?? Boolean(askUser),
    ui: opts.ui,
    autoContinueLimit: opts.autoContinueLimit,
    toolResultBudget: opts.toolResultBudget,
    maxConcurrentTools: opts.maxConcurrentTools,
    maxConcurrentAgents: opts.maxConcurrentAgents,
    tracer: opts.tracer,
    recorder: opts.recorder,
    durableStore: opts.durableStore,
    toolIntents: [],
    pendingToolResults,
    limits: opts.limits,
    runId: opts.runId,
    compaction: snapshotAgentData(opts.resumeCheckpoint?.state.compaction ?? opts.compaction),
    isContextCurrent: opts.isContextCurrent,
    onCompaction: opts.onCompaction,
    onCheckpointCommitted: opts.onCheckpointCommitted,
  };
  const removeAbortListener = controller?.onAbort?.((reason) => {
    if (!abortController.signal.aborted) abortController.abort(userAbortError(reason));
  });

  async function emitLoopEvent(
    event: AgentEvent,
    phase: AgentLoopPhaseName,
    currentIteration = iteration,
  ): Promise<AgentEvent> {
    return emitPhaseEvent(runtime, phase, currentIteration, event);
  }

  let iteration = 0;
  let resumeFromToolCalls: LanguageToolCallContent[] | undefined;
  let isResuming = false;
  runtime.checkpointState = {
    snapshot: () => ({
      messages: snapshotAgentData(messages),
      toolIntents: runtime.toolIntents?.slice(),
      compaction: snapshotAgentData(runtime.compaction),
      pendingToolResults: pendingToolResults.length ? snapshotAgentData(pendingToolResults) : undefined,
    }),
  };

  try {
    runtime.turnDeadline = createTurnDeadline(1, opts.limits?.turnTimeoutMs, abortController);
    let resolvedSystem = system ?? '';
    for (const contribution of extensions.systemTransforms) {
      resolvedSystem = (await decide(runtime, () => contribution.transformSystem({ system: resolvedSystem }))).system;
    }
    const systemMessages: LanguageMessage[] = resolvedSystem
      ? [{ role: 'system', content: [{ type: 'text', text: resolvedSystem }] }] : [];
    if (opts.resumeCheckpoint && opts.resumeCheckpoint.schemaVersion !== AGENT_RUN_CHECKPOINT_SCHEMA_VERSION) {
      const e: AgentEvent = {
        type: 'error',
        error: new Error(`Unsupported checkpoint schema version: ${opts.resumeCheckpoint.schemaVersion}`),
        code: 'client_error',
      };
      yield await emitLoopEvent(e, 'control', iteration);
      return;
    }

    if (opts.resumeCheckpoint && (opts.resumeCheckpoint.sessionId !== sessionId ||
      recoveryCalls(opts.resumeCheckpoint).some(call => call.status !== 'completed'))) {
      // Never overwrite the only durable evidence with an error checkpoint.
      yield { type: 'error', code: 'client_error', error: new Error('Review incomplete tool calls before starting a new run') };
      return;
    }
    if (pendingToolResults.length) {
      messages.push({ role: 'tool', content: pendingToolResults.splice(0) });
    }

    // If skipInitialLlm, extract tool calls from last assistant message
    if (skipInitialLlm) {
      const last = messages[messages.length - 1];
      if (last?.role === 'assistant' && Array.isArray(last.content)) {
        resumeFromToolCalls = Array.from(last.content as Iterable<unknown>).filter(isToolCallContent);
      }
      if (!resumeFromToolCalls?.length) {
        const e: AgentEvent = {
          type: 'error',
          error: new Error('continue() requires last message to be an assistant message with tool calls'),
          code: 'stream_error',
        };
        yield await emitLoopEvent(e, 'control', iteration);
        return;
      }
    }

    if (!opts.resumeCheckpoint && !skipInitialLlm && messages.at(-1)?.role === 'user') {
      const message = messages.pop()!;
      if (!(yield* submitInput(runtime, messages, { message, source: 'prompt', inputId: opts.inputId }, 0))) return;
    }
    const autoContinueLimit = opts.autoContinueLimit ?? 2;
    let autoContinueCount = 0;
    let answerPrefix = '';
    let totals: LanguageTokenUsage | undefined;
    let spentTokens = 0;
    let metered = true;
    let requestCount = 0;
    let retryCount = 0;
    const maxRetries = opts.limits?.maxRetries ?? 1;
    let overflowRecoveryCount = 0;
    const maxOverflowRecoveries = opts.limits?.maxOverflowRecoveries ?? 3;
    const maxIterationLimit = opts.limits?.maxIterations ?? maxIterations;

    mainLoop: while (true) {
      const ctrl = controller;
      if (ctrl?.isAborted || abortController.signal.aborted) {
        const e = abortController.signal.aborted ? normalizeAgentError(abortController.signal.reason) : userAbortEvent(ctrl?.abortReason);
        yield await emitLoopEvent(e, 'control');
        return;
      }
      if (iteration >= maxIterationLimit) {
        const e = maxIterationsEvent(maxIterationLimit);
        yield await emitLoopEvent(e, 'control');
        return;
      }
      iteration++;
      isResuming = false;
      if (iteration > 1) runtime.turnDeadline = createTurnDeadline(iteration, opts.limits?.turnTimeoutMs, abortController);
      const turnStart: AgentEvent = { type: 'turn_start', iteration };
      yield await emitLoopEvent(turnStart, 'turn');

      const toolCalls: LanguageToolCallContent[] = [];
      let turnTools = allTools;
      let textBuffer = '';
      let thinkingBuffer = '';
      let finishReason: string | undefined;
      let usage: LanguageTokenUsage | undefined;

      if (resumeFromToolCalls) {
        toolCalls.push(...resumeFromToolCalls);
        resumeFromToolCalls = undefined;
        isResuming = true;
        finishReason = 'tool-calls';
      } else {
        const modelOutcome = yield* runLoopPhaseGenerator(
          runtime,
          'model',
          { iteration },
          runModelPhase({
            answerPrefix,
            spentTokens,
            runtime,
            systemMessages,
            messages,
            tools: allTools,
            iteration,
            retryCount,
            maxRetries,
            overflowRecoveryCount,
            maxOverflowRecoveries,
          }),
          (outcome) =>
            outcome.action === 'terminal' && outcome.event.type === 'error' ? outcome.event.error : undefined,
        );
        retryCount = modelOutcome.retryCount;
        overflowRecoveryCount = modelOutcome.overflowRecoveryCount;
        if (modelOutcome.action === 'recoveredContext') continue mainLoop;
        if (modelOutcome.action === 'terminal') {
          yield await emitLoopEvent(modelOutcome.event, 'model');
          return;
        }

        textBuffer = modelOutcome.textBuffer;
        thinkingBuffer = modelOutcome.thinkingBuffer;
        toolCalls.push(...modelOutcome.toolCalls);
        turnTools = modelOutcome.tools;
        finishReason = modelOutcome.finishReason;
        usage = modelOutcome.usage;
        requestCount++;
        const inputCount = usage?.inputTokens.total;
        const outputCount = usage?.outputTokens.total;
        // Never report a partial sum as a measured total. For a configured hard
        // limit, fail closed if the provider cannot account for the request.
        metered &&= inputCount !== undefined && outputCount !== undefined;
        if (usage && metered) totals = accumulateUsage(totals, usage);
        spentTokens += (inputCount ?? 0) + (outputCount ?? 0);
        if (opts.limits?.tokenBudget !== undefined && (!metered || spentTokens > opts.limits.tokenBudget)) {
          const e: AgentEvent = {
            type: 'error',
            error: new Error(`Token budget exceeded (${opts.limits?.tokenBudget})`),
            code: 'budget_exceeded',
          };
          yield await emitLoopEvent(e, 'model');
          return;
        }
      }

      const isToolUse = toolCalls.length > 0;
      answerPrefix = !isToolUse && finishReason === 'length' ? answerPrefix + textBuffer : '';
      if (!isToolUse && finishReason === 'length' && autoContinueCount >= autoContinueLimit) {
        yield await emitLoopEvent(normalizeAgentError(new Error('Model continuation limit reached')), 'model');
        return;
      }
      logger.info(
        `[loop] iter=${iteration} finishReason=${finishReason} isToolUse=${isToolUse} toolCalls=${toolCalls.length} textLen=${textBuffer.length}`,
      );

      if (!isToolUse || !toolCalls.length) {
        const completionOutcome = yield* runLoopPhaseGenerator(
          runtime,
          'completion',
          { iteration, finishReason },
          runCompletionPhase({
            runtime,
            finishReason,
            thinkingBuffer,
            textBuffer,
            usage: metered ? totals : undefined,
            lastRequest: requestCount > 1 || !metered ? usage : undefined,
            autoContinueCount,
            autoContinueLimit,
            messages,
            iteration,
          }),
        );
        autoContinueCount = completionOutcome.autoContinueCount;
        if (completionOutcome.action === 'continue') continue mainLoop;
        return;
      }

      if (!isResuming) {
        messages.push({
          role: 'assistant',
          content: [
            ...(thinkingBuffer ? [{ type: 'reasoning' as const, reasoning: thinkingBuffer }] : []),
            ...(textBuffer ? [{ type: 'text' as const, text: textBuffer }] : []),
            ...toolCalls,
          ],
        });
      }

      const maxConcurrent = opts.maxConcurrentTools ?? 5;
      const budget = opts.toolResultBudget ?? 10240;
      const resolvedAskUser = askUser
        ? (q: string) => askUser(q)
        : controller instanceof AgentLoopController
          ? (_q: string, tcId: string) => {
            if (!(typeof opts.hasUI === 'function' ? opts.hasUI() : opts.hasUI)) return Promise.reject(new Error('UI interaction unavailable'));
            return controller.registerQuestion(tcId);
          }
          : async () => { throw new Error('UI interaction unavailable'); };
      runtime.askUserForTool = resolvedAskUser;
      const baseCtx = {
        sessionId,
        runId: opts.runId,
        workingDirectory,
        logger,
        signal: abortController.signal,
        toolTimeoutMs: opts.limits?.toolTimeoutMs,
        askUser: resolvedAskUser,
        hasUI: opts.hasUI ?? Boolean(askUser),
        ui: opts.ui,
        controller,
      };
      const agentCallCount = toolCalls.filter((tc) => tc.toolName === 'agent').length;
      if (agentCallCount > 0)
        logger.info(`[loop] agent tool_calls in this turn: ${agentCallCount} (concurrent batching requires >1)`);

      // Close the entire assistant call list before appending a correction.
      // Retain finished results; skipped calls are not successful executions.
      const closeForSteering = () => {
        runtime.toolIntents = [];
        const results = new Map(pendingToolResults.splice(0).map(result => [result.toolCallId, result]));
        messages.push({ role: 'tool', content: toolCalls.map(call => results.get(call.toolCallId)
          ?? makeToolResult(call, { progressMessages: [], finalOutput: 'Skipped due to user steering', isError: true })) });
      };
      const prepareOutcome = yield* runLoopPhaseGenerator(
        runtime,
        'tool.prepare',
        { iteration, toolCallCount: toolCalls.length },
        prepareToolPhase({
          runtime,
          toolCalls,
          toolMap: new Map(turnTools.map(tool => [tool.name, tool])),
          iteration,
        }),
        (outcome) => (outcome.action === 'interrupted' ? outcome.interruption.event : undefined),
      );
      if (prepareOutcome.action === 'interrupted') {
        yield await emitLoopEvent(prepareOutcome.interruption.event, 'control');
        if (prepareOutcome.interruption.action === 'steered') {
          closeForSteering();
          for (const delivery of prepareOutcome.interruption.deliveries) {
            if (!(yield* submitInput(runtime, messages, { ...delivery, source: 'steer' }, iteration))) return;
          }
          continue mainLoop;
        }
        return;
      }

      const maxConcurrentAgents = Math.max(1, opts.maxConcurrentAgents ?? 3);
      const executeOutcome = yield* runLoopPhaseGenerator(
        runtime,
        'tool.execute',
        { iteration, pendingToolCount: prepareOutcome.pendingTools.length },
        executeToolPhase({
          runtime,
          pendingTools: prepareOutcome.pendingTools,
          baseContext: baseCtx,
          checkpointToolResults: pendingToolResults,
          budget,
          maxConcurrentTools: maxConcurrent,
          maxConcurrentAgents,
          iteration,
        }),
        (outcome) => (outcome.action === 'interrupted' ? outcome.interruption.event : undefined),
      );
      if (executeOutcome.action === 'interrupted') {
        yield await emitLoopEvent(executeOutcome.interruption.event, 'control');
        if (executeOutcome.interruption.action === 'steered') {
          closeForSteering();
          for (const delivery of executeOutcome.interruption.deliveries) {
            if (!(yield* submitInput(runtime, messages, { ...delivery, source: 'steer' }, iteration))) return;
          }
          continue mainLoop;
        }
        return;
      }

      const toolResults = executeOutcome.toolResults;
      if (toolResults.length) messages.push({ role: 'tool', content: toolResults });
      pendingToolResults.length = 0;
      runtime.toolIntents = [];
      const turnEnd: AgentEvent = { type: 'turn_end', iteration, toolCallCount: toolCalls.length };
      yield await emitLoopEvent(turnEnd, 'turn');
    }
  } catch (error) {
    yield await emitLoopEvent(normalizeAgentError(error), 'control');
  } finally {
    abortController.abort(userAbortError('Agent iterator closed'));
    controller?.rejectPendingQuestions('Agent run closed');
    removeAbortListener?.();
  }
}

function accumulateUsage(previous: LanguageTokenUsage | undefined, next: LanguageTokenUsage): LanguageTokenUsage {
  const sum = (a?: number, b?: number) => a === undefined ? b : a + (b ?? 0);
  const input = previous?.inputTokens;
  const output = previous?.outputTokens;
  return {
    inputTokens: {
      total: sum(input?.total, next.inputTokens.total),
      noCache: sum(input?.noCache, next.inputTokens.noCache),
      cacheRead: sum(input?.cacheRead, next.inputTokens.cacheRead),
      cacheWrite: sum(input?.cacheWrite, next.inputTokens.cacheWrite),
    },
    outputTokens: {
      total: sum(output?.total, next.outputTokens.total),
      reasoning: sum(output?.reasoning, next.outputTokens.reasoning),
    },
  };
}
