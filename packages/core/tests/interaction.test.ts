import { expect, test } from 'bun:test';
import { AgentLoopController } from '../src/types.js';
import { createInteractionPort } from '../src/interaction.js';
import type { AgentEvent } from '@cortx-ai/sdk';

test('typed request is registered before synchronous host reply and cannot approve a legacy question', async () => {
  const controller = new AgentLoopController();
  const events: AgentEvent[] = [];
  const ui = createInteractionPort({ controller, hasUI: true, sessionId: 'one', publish(event) {
    events.push(event);
    if (event.type === 'user_request') {
      expect(controller.answerUser(event.request.requestId, 'yes')).toBe(false);
      expect(controller.answerInteraction(event.request.requestId, { status: 'answered', value: true })).toBe(true);
      expect(controller.answerInteraction(event.request.requestId, { status: 'answered', value: false })).toBe(false);
    }
  } });
  expect(await ui.interact({ kind: 'confirm', prompt: 'Confirm?' })).toEqual({ status: 'answered', value: true });
  expect(events.map(event => event.type)).toEqual(['user_request', 'interaction_result']);
  const question = controller.registerQuestion('approval');
  expect(controller.answerInteraction('approval', { status: 'answered', value: true })).toBe(false);
  expect(controller.answerUser('approval', 'no')).toBe(true);
  expect(await question).toBe('no');
});

test('finite responses distinguish cancel, timeout, abort, unavailable and failure; concurrent IDs stay isolated', async () => {
  const controller = new AgentLoopController();
  const signal = new AbortController();
  const ui = createInteractionPort({ controller, hasUI: true, sessionId: 'one', publish() {} });
  const selected = ui.interact({ kind: 'select', prompt: 'Select', options: [{ id: 'ok', label: 'Okay' }] });
  const cancelled = ui.interact({ kind: 'input', prompt: 'Input' });
  const [first, second] = controller.getPendingInteractions();
  expect(controller.answerInteraction(first.requestId, { status: 'answered', value: 'wrong' })).toBe(false);
  expect(controller.answerInteraction(second.requestId, { status: 'cancelled' })).toBe(true);
  expect(controller.answerInteraction(first.requestId, { status: 'answered', value: 'ok' })).toBe(true);
  expect(await selected).toEqual({ status: 'answered', value: 'ok' });
  expect(await cancelled).toEqual({ status: 'cancelled' });
  expect(await ui.interact({ kind: 'confirm', prompt: 'Timeout' }, { timeoutMs: 1 })).toEqual({ status: 'timeout' });
  const aborted = ui.interact({ kind: 'notify', prompt: 'Abort' }, { signal: signal.signal });
  signal.abort();
  expect(await aborted).toEqual({ status: 'aborted' });
  expect(controller.getPendingInteractions()).toEqual([]);
  expect(await createInteractionPort({ hasUI: false, sessionId: 'headless', publish() {} }).interact({ kind: 'confirm', prompt: 'Unavailable' })).toEqual({ status: 'unavailable' });
  expect(await ui.interact({ kind: 'input', prompt: '' })).toEqual({ status: 'failed', message: 'Invalid interaction request' });
});

test('pending select and settled answer are snapshots, not caller-owned mutable objects', async () => {
  const controller = new AgentLoopController();
  const request: import('@cortx-ai/sdk').InteractionRequest = { requestId: 'snapshot', kind: 'interaction', prompt: 'Pick', interaction: { kind: 'select', prompt: 'Pick', options: [{ id: 'original', label: 'Original' }] }, context: { sessionId: 'one' } };
  const result = controller.requestInteraction(request, event => {
    if (event.type === 'user_request' && event.request.interaction?.kind === 'select') event.request.interaction.options[0].id = 'published-mutation';
  });
  if (request.interaction.kind === 'select') request.interaction.options[0].id = 'caller-mutation';
  expect(controller.answerInteraction('snapshot', { status: 'answered', value: 'caller-mutation' })).toBe(false);
  const answer: import('@cortx-ai/sdk').InteractionAnswer = { status: 'answered', value: 'original' };
  expect(controller.answerInteraction('snapshot', answer)).toBe(true);
  answer.value = 'late-mutation';
  expect(await result).toEqual({ status: 'answered', value: 'original' });
});
