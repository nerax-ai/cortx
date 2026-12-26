import type { AgentEvent, InteractionPort, InteractionInput, InteractionOptions, InteractionResult } from '@cortx-ai/sdk';
import type { AgentController } from './types.js';

export function createInteractionPort(options: {
  controller?: AgentController;
  hasUI: boolean | (() => boolean);
  sessionId: string;
  runId?: number;
  signal?: AbortSignal;
  toolCallId?: string;
  owner?: string;
  generation?: number;
  /** Borrowed parent authority for a nested loop. Never creates a child pending entry. */
  parent?: InteractionPort;
  deadline?: number;
  publish(event: AgentEvent): void;
}): InteractionPort {
  return {
    get hasUI() { return (typeof options.hasUI === 'function' ? options.hasUI() : options.hasUI) && (options.parent?.hasUI ?? true); },
    interact(input: InteractionInput, requestOptions: InteractionOptions = {}): Promise<InteractionResult> {
      const signal = options.signal && requestOptions.signal ? AbortSignal.any([options.signal, requestOptions.signal]) : options.signal ?? requestOptions.signal;
      if (signal?.aborted || options.controller?.isAborted) return Promise.resolve({ status: 'aborted' });
      if (!(typeof options.hasUI === 'function' ? options.hasUI() : options.hasUI) || options.parent?.hasUI === false) return Promise.resolve({ status: 'unavailable' });
      if (requestOptions.timeoutMs !== undefined && (!Number.isFinite(requestOptions.timeoutMs) || requestOptions.timeoutMs < 1 || requestOptions.timeoutMs > 600_000)) return Promise.resolve({ status: 'failed', message: 'Invalid interaction timeout' });
      const remaining = options.deadline === undefined ? Infinity : options.deadline - Date.now();
      if (remaining <= 0) return Promise.resolve({ status: 'timeout' });
      const bounded = { ...requestOptions, signal, timeoutMs: Math.min(requestOptions.timeoutMs ?? 120_000, remaining) };
      if (options.parent) return options.parent.interact(input, bounded);
      if (!options.controller) return Promise.resolve({ status: 'unavailable' });
      return options.controller.requestInteraction({
        requestId: crypto.randomUUID(), kind: 'interaction', prompt: input.prompt, interaction: input,
        context: { sessionId: options.sessionId, runId: options.runId, toolCallId: options.toolCallId, owner: options.owner, generation: options.generation },
      }, options.publish, bounded);
    },
  };
}
