import { snapshotAgentData } from '@cortx-ai/sdk';
import type { AgentEvent, AgentInput, LanguageMessage } from '@cortx-ai/sdk';
import { applyInputDecisions, boundaryContext, decide } from './decisions.js';
import { emitPhaseEvent, type AgentLoopRuntime } from './pipeline.js';

export async function* submitInput(
  runtime: AgentLoopRuntime,
  messages: LanguageMessage[],
  input: Pick<AgentInput, 'message' | 'source' | 'inputId'>,
  iteration: number,
): AsyncGenerator<AgentEvent, boolean> {
  const decision = await decide(runtime, () =>
    applyInputDecisions(runtime.extensions, { ...boundaryContext(runtime), ...input }),
  );
  if (decision.action === 'deny') {
    if (input.inputId && input.source !== 'prompt') {
      yield await emitPhaseEvent(runtime, 'control', iteration, { type: 'input_rejected', inputId: input.inputId });
    }
    yield await emitPhaseEvent(runtime, 'control', iteration, {
      type: 'error',
      error: new Error(decision.reason ?? 'Input denied'),
      code: decision.code ?? 'client_error',
    });
    return false;
  }
  const message = snapshotAgentData(decision.action === 'rewrite' ? decision.message : input.message);
  if (input.inputId && input.source !== 'prompt' && JSON.stringify(message) === JSON.stringify(input.message)) {
    (runtime.pendingInputs ??= []).push({ id: input.inputId, index: messages.length, message: snapshotAgentData(message) });
  }
  messages.push(message);
  yield await emitPhaseEvent(runtime, 'control', iteration, {
    type: 'input_submitted',
    sessionId: runtime.sessionId,
    runId: runtime.runId,
    source: input.source,
    inputId: input.inputId,
    message: snapshotAgentData(message),
  });
  return true;
}
