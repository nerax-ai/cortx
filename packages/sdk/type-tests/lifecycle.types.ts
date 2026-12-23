import type { AgentLifecycleContribution, AgentEventObserverContribution } from '../src/index.js';

const lifecycle: AgentLifecycleContribution = {
  beforeInput(input) {
    input.signal.throwIfAborted();
    return { action: 'rewrite', message: input.message };
  },
  authorizeToolCall: () => ({ action: 'deny', reason: 'blocked' }),
  beforeStop: () => ({ action: 'continue', message: 'one bounded step' }),
  recoverError: () => ({ action: 'decline' }),
};
void lifecycle;
const invalid: AgentLifecycleContribution = {
  // @ts-expect-error final authorization cannot rewrite already validated parameters.
  authorizeToolCall: () => ({ action: 'rewrite', input: {} }),
  // @ts-expect-error input boundary cannot create provider retry decisions.
  beforeInput: () => ({ action: 'retry' }),
  // @ts-expect-error continuation needs an explicit message.
  beforeStop: () => ({ action: 'continue' }),
};
void invalid;
const observer: AgentEventObserverContribution = {
  onAgentEvent(event) {
    if (event.type === 'text_delta') {
      // @ts-expect-error observations cannot rewrite committed event values.
      event.delta = 'rewritten';
    }
  },
};
void observer;
