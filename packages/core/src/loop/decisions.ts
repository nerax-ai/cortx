import { snapshotAgentData } from '@cortx-ai/sdk';
import type {
  AgentBoundaryContext,
  AgentInput,
  AgentInputDecision,
  AgentRuntimeExtensions,
  AgentModelRequestInput,
  AgentToolInput,
} from '@cortx-ai/sdk';
import { assertTurnDeadline, withAbortSignal, withTurnDeadline, type AgentLoopRuntime } from './pipeline.js';
import { parseToolInput, parseToolInputError, toolDecisionOutput } from './tool-phase.js';

export function boundaryContext(runtime: AgentLoopRuntime): AgentBoundaryContext {
  return { sessionId: runtime.sessionId, runId: runtime.runId, signal: runtime.abortController.signal, deadline: runtime.turnDeadline?.expiresAt };
}

export function decide<T>(runtime: AgentLoopRuntime, operation: () => T | Promise<T>): Promise<T> {
  if (runtime.abortController.signal.aborted) return Promise.reject(runtime.abortController.signal.reason);
  assertTurnDeadline(runtime.turnDeadline);
  return withAbortSignal(
    runtime.abortController.signal,
    withTurnDeadline(runtime.turnDeadline, Promise.resolve().then(operation)),
  );
}

export async function applyInputDecisions(
  extensions: AgentRuntimeExtensions,
  input: AgentInput,
): Promise<AgentInputDecision> {
  let message = snapshotAgentData(input.message);
  for (const contribution of extensions.lifecycle) {
    if (!contribution.beforeInput) continue;
    const result = await withAbortSignal(
      input.signal,
      Promise.resolve().then(() => contribution.beforeInput!({ ...input, message: snapshotAgentData(message) })),
    );
    if (result.action === 'deny') return result;
    if (result.action === 'rewrite') message = snapshotAgentData(result.message);
  }
  return { action: 'rewrite', message };
}

export async function applyModelRequestDecisions(extensions: AgentRuntimeExtensions, input: AgentModelRequestInput) {
  let messages = snapshotAgentData(input.messages);
  let tools = input.tools.slice();
  for (const contribution of extensions.lifecycle) {
    if (!contribution.beforeModelRequest) continue;
    const decision = await withAbortSignal(
      input.signal,
      Promise.resolve().then(() =>
        contribution.beforeModelRequest!({ ...input, messages: snapshotAgentData(messages), tools: tools.slice() }),
      ),
    );
    if (decision.action === 'deny')
      return { action: 'deny' as const, reason: decision.reason ?? 'Model request denied', code: decision.code };
    if (decision.action === 'rewriteMessages') messages = snapshotAgentData(decision.messages);
    if (decision.action === 'rewriteTools') tools = decision.tools.slice();
  }
  return { action: 'allow' as const, messages, tools };
}

export async function applyToolDecisions(extensions: AgentRuntimeExtensions, input: AgentToolInput) {
  let parsedInput = snapshotAgentData(input.input);
  let rewritten = false;
  for (const contribution of extensions.lifecycle) {
    if (!contribution.beforeToolCall) continue;
    const decision = await withAbortSignal(
      input.signal,
      Promise.resolve().then(() =>
        contribution.beforeToolCall!({
          ...input,
          toolCall: snapshotAgentData(input.toolCall),
          input: snapshotAgentData(parsedInput),
        }),
      ),
    );
    if (decision.action === 'rewrite') {
      const error = parseToolInputError(decision.input);
      if (error) return { action: 'invalidInput' as const, message: error };
      parsedInput = snapshotAgentData(parseToolInput(decision.input));
      rewritten = true;
    }
    if (decision.action === 'deny' || decision.action === 'shortCircuit')
      return {
        action: 'readyOutput' as const,
        input: parsedInput,
        rewritten,
        output: {
          ...toolDecisionOutput(
            decision.action,
            decision.result,
            decision.action === 'deny' ? decision.reason : undefined,
            decision.action === 'shortCircuit' ? decision.isError : true,
          ),
          disposition: decision.action === 'deny' ? ('denied' as const) : ('short_circuit' as const),
        },
      };
  }
  return { action: 'allow' as const, input: parsedInput, rewritten };
}

export async function authorizeTool(
  extensions: AgentRuntimeExtensions,
  input: AgentToolInput,
): Promise<string | undefined> {
  for (const contribution of extensions.lifecycle) {
    if (!contribution.authorizeToolCall) continue;
    const decision = await withAbortSignal(
      input.signal,
      Promise.resolve().then(() =>
        contribution.authorizeToolCall!({
          ...input,
          toolCall: snapshotAgentData(input.toolCall),
          input: snapshotAgentData(input.input),
        }),
      ),
    );
    if (decision.action === 'deny') return decision.reason ?? 'Tool authorization denied';
  }
}
