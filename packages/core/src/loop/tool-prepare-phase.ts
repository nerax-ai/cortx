import type { AgentEvent, LanguageToolCallContent, Tool, ToolContext } from '@cortx-ai/sdk';
import { AgentEventQueue, drainQueuedEvents } from './events.js';
import { checkControlInterruption, type ControlInterruption } from './control.js';
import { applyToolDecisions, authorizeTool, boundaryContext, decide } from './decisions.js';
import { parseToolInput, parseToolInputError, type PendingToolExecution } from './tool-phase.js';
import { emitPhaseEvent, type AgentLoopPhaseInput } from './pipeline.js';
import { validateToolInput } from './tool-schema.js';
import { createInteractionPort } from '../interaction.js';

export type ToolPrepareOutcome =
  | { action: 'prepared'; pendingTools: PendingToolExecution[] }
  | { action: 'interrupted'; interruption: Exclude<ControlInterruption, { action: 'none' }>; pendingTools: PendingToolExecution[] };
export interface ToolPreparePhaseInput extends AgentLoopPhaseInput {
  toolCalls: LanguageToolCallContent[];
  toolMap: Map<string, Tool>;
  iteration: number;
}

export async function* prepareToolPhase({ toolCalls, toolMap, runtime, iteration }: ToolPreparePhaseInput): AsyncGenerator<AgentEvent, ToolPrepareOutcome> {
  const { sessionId, runId, workingDirectory = process.cwd(), logger, extensions, controller } = runtime;
  const pendingTools: PendingToolExecution[] = [];
  for (const original of toolCalls) {
    const interruption = checkControlInterruption(controller);
    if (interruption.action !== 'none') return { action: 'interrupted', interruption, pendingTools };
    const toolCall = structuredClone(original);
    yield await emitPhaseEvent(runtime, 'tool.prepare', iteration, { type: 'tool_use', toolCall: structuredClone(toolCall) });
    const tool = toolMap.get(toolCall.toolName);
    const beforeProgress: string[] = [];
    const item: PendingToolExecution = { tc: toolCall, tool, beforeProgress };
    const reject = (message: string, disposition: 'denied' | 'invalid_input' = 'invalid_input') => {
      item.readyOutput = { progressMessages: beforeProgress, finalOutput: message, isError: true, disposition };
    };
    const queue = new AgentEventQueue();
    const toolContext: ToolContext = {
      sessionId, runId, toolCallId: toolCall.toolCallId, workingDirectory, logger,
      signal: runtime.abortController.signal,
      ui: createInteractionPort({ controller, hasUI: runtime.hasUI ?? false, sessionId, runId,
        owner: tool?.contribution?.owner, generation: tool?.contribution?.generation, parent: runtime.ui,
        deadline: runtime.turnDeadline?.expiresAt,
        toolCallId: toolCall.toolCallId, signal: runtime.abortController.signal, publish: event => queue.push(event) }),
      deadline: runtime.turnDeadline?.expiresAt,
      reportProgress: text => beforeProgress.push(text),
      askUser: runtime.askUserForTool ? question => {
        const pending = runtime.askUserForTool!(question, toolCall.toolCallId);
        if (!(typeof runtime.hasUI === 'function' ? runtime.hasUI() : runtime.hasUI)) return pending;
        queue.push({ type: 'user_request', request: { requestId: toolCall.toolCallId, kind: 'tool_approval', prompt: question,
          context: { toolCallId: toolCall.toolCallId, toolName: toolCall.toolName, sideEffects: tool?.sideEffects, inputPreview: JSON.stringify(toolCall.input).slice(0, 800), workingDirectory }, allowedResponses: ['yes', 'no'] } });
        queue.push({ type: 'user_question', question, toolCallId: toolCall.toolCallId });
        return pending;
      } : undefined,
    };
    const prepare = async () => {
      if (!tool) { reject('Unknown tool: ' + toolCall.toolName); return; }
      const parseError = parseToolInputError(toolCall.input);
      const context = { ...boundaryContext(runtime), toolCall, tool, input: parseError ? {} : parseToolInput(toolCall.input), toolContext };
      const decision = await decide(runtime, () => applyToolDecisions(extensions, context));
      if (decision.action === 'invalidInput') { reject(decision.message); return; }
      const shortCircuit = decision.action === 'readyOutput' ? decision.output : undefined;
      if (shortCircuit?.disposition === 'denied') { item.readyOutput = { ...shortCircuit, progressMessages: [...beforeProgress, ...shortCircuit.progressMessages] }; return; }
      if (parseError && !decision.rewritten) { reject(parseError); return; }
      const finalInput = structuredClone(decision.input);
      const schemaError = validateToolInput(tool.inputSchema, finalInput);
      if (schemaError) { reject(schemaError); return; }
      toolCall.input = finalInput;
      const denied = await decide(runtime, () => authorizeTool(extensions, { ...context, toolCall, input: finalInput }));
      if (denied) reject(denied, 'denied');
      else if (shortCircuit) item.readyOutput = { ...shortCircuit, progressMessages: [...beforeProgress, ...shortCircuit.progressMessages] };
    };
    try {
      yield* drainQueuedEvents(prepare(), queue, extensions, logger, runtime, 'tool.prepare', iteration);
    } catch (error) {
      reject(error instanceof Error ? error.message : String(error), 'denied');
    }
    pendingTools.push(item);
  }
  return { action: 'prepared', pendingTools };
}
