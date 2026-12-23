import type { AgentController, AgentEvent, AgentInputDelivery } from '../types.js';
import { messageText } from '../message-helpers.js';

export type ControlInterruption =
  | { action: 'none' }
  | { action: 'steered'; event: AgentEvent; deliveries: AgentInputDelivery[] }
  | { action: 'aborted'; event: AgentEvent };

export function userAbortEvent(reason?: string): AgentEvent {
  return { type: 'error', error: new Error(reason ?? 'aborted'), code: 'user_abort' };
}

export function maxIterationsEvent(iteration: number): AgentEvent {
  return { type: 'error', error: new Error(`Max iterations (${iteration}) reached`), code: 'max_iterations' };
}

export function checkControlInterruption(controller?: AgentController): ControlInterruption {
  if (controller?.isAborted) return { action: 'aborted', event: userAbortEvent(controller.abortReason) };
  if (controller?.isSteered) {
    const deliveries = controller.consumeSteeringDeliveries?.() ?? controller.consumeSteering().map(message => ({ message }));
    const label = deliveries[0] ? messageText(deliveries[0].message) || 'steered' : 'steered';
    return { action: 'steered', event: { type: 'steered', message: label }, deliveries };
  }
  if (controller?.isAborted) {
    return { action: 'aborted', event: userAbortEvent(controller.abortReason) };
  }
  return { action: 'none' };
}
