import { expect, test } from 'bun:test';
import {
  decodeHookOutput,
  encodeHookInput,
  HOOK_EVENTS,
  type HookEvent,
  type HookInput,
} from '../src/assets/hook-protocol.js';
const json = (event: HookEvent, fields: object) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...fields } });
test('format/event codecs: allow, replacement, context, block and Stop are distinct', () => {
  expect(decodeHookOutput('codex', 'PreToolUse', '', '', 0)).toEqual({ action: 'allow' });
  expect(decodeHookOutput('claude', 'PreToolUse', json('PreToolUse', { permissionDecision: 'allow' }), '', 0)).toEqual({
    action: 'allow',
  });
  expect(
    decodeHookOutput(
      'codex',
      'PreToolUse',
      json('PreToolUse', { permissionDecision: 'allow', updatedInput: { x: 2 } }),
      '',
      0,
    ),
  ).toEqual({ action: 'rewrite', input: { x: 2 } });
  expect(decodeHookOutput('claude', 'UserPromptSubmit', 'local context', '', 0)).toEqual({
    action: 'allow',
    context: 'local context',
  });
  expect(
    decodeHookOutput(
      'claude',
      'PostToolUseFailure',
      json('PostToolUseFailure', { additionalContext: 'failed context' }),
      '',
      0,
    ),
  ).toEqual({ action: 'allow', context: 'failed context' });
  expect(decodeHookOutput('codex', 'UserPromptSubmit', '{"decision":"block","reason":"blocked"}', '', 0)).toEqual({
    action: 'deny',
    reason: 'blocked',
  });
  expect(decodeHookOutput('claude', 'Stop', '{"decision":"block","reason":"more"}', '', 0)).toEqual({
    action: 'continue',
    message: 'more',
  });
  expect(decodeHookOutput('claude', 'Stop', '{"decision":"block","reason":"more","continue":false}', '', 0)).toEqual({
    action: 'stop',
  });
});
test('exit 2 cannot be overridden by stdout allow and is event-specific', () => {
  const stdout = json('PreToolUse', { permissionDecision: 'allow' });
  expect(decodeHookOutput('codex', 'PreToolUse', stdout, 'no', 2)).toEqual({ action: 'deny', reason: 'no' });
  expect(decodeHookOutput('claude', 'Stop', 'bad json', 'continue reason', 2)).toEqual({
    action: 'continue',
    message: 'continue reason',
  });
  expect(() => decodeHookOutput('claude', 'PostToolUse', '{}', '', 2)).toThrow('Notification');
  expect(() => decodeHookOutput('codex', 'PreToolUse', stdout, '', 1)).toThrow('unsuccessfully');
});
for (const [event, value] of [
  ['PreToolUse', '{bad'],
  ['PreToolUse', '[]'],
  ['PreToolUse', 'true'],
  ['PreToolUse', json('Stop', {})],
  ['PreToolUse', json('PreToolUse', { permissionDecision: 'ask' })],
  ['PreToolUse', json('PreToolUse', { permissionDecision: 'deny', updatedInput: {} })],
  ['PreToolUse', json('PreToolUse', { updatedInput: [] })],
  ['UserPromptSubmit', json('UserPromptSubmit', { updatedInput: {} })],
  ['Stop', json('Stop', { additionalContext: 'ignored' })],
  ['Stop', '{"decision":"block"}'],
  ['Stop', '{"continue":"false"}'],
  ['PreToolUse', '{"async":true}'],
  ['PreToolUse', '{"suppressOutput":true}'],
  ['PostToolUse', '{"decision":"block","reason":"too late"}'],
  ['Notification', '{"continue":false}'],
  ['SessionEnd', json('SessionEnd', { additionalContext: 'late' })],
] as Array<[HookEvent, string]>) {
  test(`invalid or unsupported output is not silently allowed: ${event}/${value}`, () => {
    expect(() => decodeHookOutput('codex', event, value, '', 0)).toThrow();
  });
}
test('all finite event codecs accept empty successful output; no unknown event appears', () => {
  for (const event of Object.keys(HOOK_EVENTS) as HookEvent[])
    expect(decodeHookOutput('portable', event, '', '', 0)).toEqual({ action: 'allow' });
  expect(HOOK_EVENTS).not.toHaveProperty('PermissionRequest');
});
test('finite input projection strips arbitrary host fields and enforces data/size contracts', () => {
  const input = {
    session_id: 's',
    run_id: 3,
    cwd: 'forged',
    transcript_path: null,
    hook_event_name: 'PreToolUse' as const,
    tool_name: 'echo',
    tool_use_id: 't',
    tool_input: { value: 'candidate' },
    credentials: 'must-not-leak',
  };
  const encoded = encodeHookInput(input, '/host/cwd', 1024);
  expect(encoded.input.cwd).toBe('/host/cwd');
  expect(encoded.serialized).not.toContain('must-not-leak');
  expect(encoded.input).not.toHaveProperty('credentials');
  expect(() => encodeHookInput({ ...input, tool_input: { value: 'x'.repeat(2000) } }, '/host/cwd', 1024)).toThrow(
    'limit',
  );
  expect(() => encodeHookInput({ ...input, tool_name: 42 } as unknown as HookInput, '/host/cwd', 1024)).toThrow(
    'input',
  );
});
test('notification output is informational and contradictory permission output is rejected', () => {
  expect(decodeHookOutput('codex', 'Notification', 'status text', '', 0)).toEqual({
    action: 'allow',
    message: 'status text',
  });
  expect(decodeHookOutput('claude', 'Notification', '{"systemMessage":"status"}', '', 0)).toEqual({
    action: 'allow',
    message: 'status',
  });
  expect(() =>
    decodeHookOutput(
      'claude',
      'PreToolUse',
      '{"continue":false,"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}',
      '',
      0,
    ),
  ).toThrow('Contradictory');
  expect(() => decodeHookOutput('codex', 'PreToolUse', '{"hookSpecificOutput":{"updatedInput":{}}}', '', 0)).toThrow(
    'event',
  );
});
