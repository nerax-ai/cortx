import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandRecoveryNotice } from '../src/components/CommandRecoveryNotice';

test('unknown-result notice separates receipt probing from explicit new execution', () => {
  const markup = renderToStaticMarkup(<CommandRecoveryNotice pending={{ sessionId: 'original-session', generation: 1,
    command: { action: 'prompt', message: 'original input' } }} onChoose={async () => { throw new Error('Rendering must not send'); }} />);
  for (const text of ['Unknown command result', 'original-session', 'original input', 'Check conversation history and external effects',
    'Check original receipt (no new execution)', 'Execute again as a new intent', 'Dismiss without sending']) expect(markup).toContain(text);
  // A fresh notice is not already confirmed: the execution button is a second step.
  expect(markup).not.toContain('I checked the effects');
});
