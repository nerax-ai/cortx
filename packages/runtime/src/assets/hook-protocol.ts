import type { AgentPluginFormat, PluginHookResource } from './agent-plugin.js';

/** Finite protocol subset. A codec does not imply a production lifecycle trigger. */
export const HOOK_EVENTS = {
  UserPromptSubmit: { boundary: 'input', match: null },
  PreToolUse: { boundary: 'tool', match: 'tool_name' },
  PostToolUse: { boundary: 'result', match: 'tool_name' },
  PostToolUseFailure: { boundary: 'result', match: 'tool_name' },
  Stop: { boundary: 'stop', match: null },
  Notification: { boundary: 'observe', match: 'notification_type' },
  SessionStart: { boundary: 'observe', match: 'source' },
  SessionEnd: { boundary: 'observe', match: 'reason' },
  SubagentStart: { boundary: 'observe', match: 'agent_type' },
  SubagentStop: { boundary: 'observe', match: 'agent_type' },
  PreCompact: { boundary: 'observe', match: 'trigger' },
  PostCompact: { boundary: 'observe', match: 'trigger' },
} as const;
export type HookEvent = keyof typeof HOOK_EVENTS;
export type HookInput = {
  session_id: string;
  run_id?: number;
  transcript_path: string | null;
  cwd: string;
} & (
  | { hook_event_name: 'UserPromptSubmit'; prompt: string; input_id?: string }
  | { hook_event_name: 'PreToolUse'; tool_name: string; tool_use_id: string; tool_input: Record<string, unknown> }
  | { hook_event_name: 'PostToolUse'; tool_name: string; tool_use_id: string; tool_response: unknown }
  | {
      hook_event_name: 'PostToolUseFailure';
      tool_name: string;
      tool_use_id: string;
      error: unknown;
      is_interrupt: boolean;
    }
  | { hook_event_name: 'Stop'; stop_hook_active: boolean }
  | { hook_event_name: 'Notification'; notification_type: string; message: string }
  | { hook_event_name: 'SessionStart'; source: string }
  | { hook_event_name: 'SessionEnd'; reason: string }
  | { hook_event_name: 'SubagentStart' | 'SubagentStop'; agent_id: string; agent_type: string }
  | { hook_event_name: 'PreCompact' | 'PostCompact'; trigger: string }
);
export type HookOutput =
  | { action: 'allow'; context?: string; message?: string }
  | { action: 'deny'; reason: string }
  | { action: 'rewrite'; input: Record<string, unknown> }
  | { action: 'continue'; message: string }
  | { action: 'stop' };
export interface CommandHook {
  command: string;
  args?: string[];
  timeoutMs?: number;
  async: boolean;
}
export class HookError extends Error {
  constructor(
    readonly code:
      | 'unsupported'
      | 'protocol'
      | 'unauthorized'
      | 'timeout'
      | 'aborted'
      | 'output_limit'
      | 'input_limit'
      | 'process'
      | 'cleanup'
      | 'busy',
    message: string,
  ) {
    super(message);
    this.name = 'HookError';
  }
}
export function hookDeclarationProblems(
  event: string,
  declaration: Record<string, unknown>,
  matcher?: string,
): string[] {
  const problems: string[] = [];
  if (!Object.hasOwn(HOOK_EVENTS, event)) problems.push('event');
  if (declaration.type !== 'command') problems.push('type');
  const allowed = new Set(['type', 'command', 'args', 'timeout', 'async', 'statusMessage', 'description']);
  for (const key of Object.keys(declaration)) if (!allowed.has(key)) problems.push(key);
  const spec = HOOK_EVENTS[event as HookEvent];
  if (declaration.async === true && spec?.boundary !== 'observe') problems.push('async');
  if (matcher && matcher !== '*' && !spec?.match) problems.push('matcher');
  // Only root placeholders have defined argv semantics; unknown shell variables
  // remain ordinary shell/environment behavior supplied by the trusted host.
  if (Array.isArray(declaration.args)) {
    for (const part of [declaration.command, ...declaration.args]) {
      if (
        typeof part === 'string' &&
        /\$\{(?!PLUGIN_ROOT\}|CLAUDE_PLUGIN_ROOT\}|CODEX_PLUGIN_ROOT\})[^}]+\}/.test(part)
      )
        problems.push('placeholder');
    }
  }
  return [...new Set(problems)];
}
export function compileCommandHook(hook: PluginHookResource): CommandHook {
  if (!hook.executable || hookDeclarationProblems(hook.event, hook.declaration, hook.matcher).length)
    throw new HookError('unsupported', 'Hook declaration is not executable');
  const d = hook.declaration;
  if (
    typeof d.command !== 'string' ||
    !d.command.trim() ||
    d.command.includes('\0') ||
    (d.args !== undefined &&
      (!Array.isArray(d.args) || d.args.some((arg) => typeof arg !== 'string' || arg.includes('\0')))) ||
    (d.async !== undefined && typeof d.async !== 'boolean') ||
    (d.timeout !== undefined && (typeof d.timeout !== 'number' || !Number.isFinite(d.timeout) || d.timeout <= 0))
  )
    throw new HookError('unsupported', 'Invalid command Hook declaration');
  return {
    command: d.command,
    ...(d.args === undefined ? {} : { args: [...(d.args as string[])] }),
    ...(d.timeout === undefined ? {} : { timeoutMs: Math.min(Number.MAX_SAFE_INTEGER, Number(d.timeout) * 1_000) }),
    async: d.async === true,
  };
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HookError('protocol', 'Hook output must be an object');
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new HookError('protocol', 'Unsupported Hook output field');
}
function text(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new HookError('protocol', 'Hook output text must be a string');
  return value;
}
/** Project only the documented input fields; never stringify arbitrary host context. */
export function encodeHookInput(
  supplied: HookInput,
  cwd: string,
  maximum: number,
): { input: HookInput; serialized: string } {
  if (
    !Object.hasOwn(HOOK_EVENTS, supplied.hook_event_name) ||
    typeof supplied.session_id !== 'string' ||
    !supplied.session_id ||
    (supplied.run_id !== undefined && (!Number.isSafeInteger(supplied.run_id) || supplied.run_id < 0)) ||
    (supplied.transcript_path !== null && typeof supplied.transcript_path !== 'string')
  )
    throw new HookError('protocol', 'Invalid common Hook input');
  const fieldNames: Record<HookEvent, string[]> = {
    UserPromptSubmit: ['prompt', 'input_id'],
    PreToolUse: ['tool_name', 'tool_use_id', 'tool_input'],
    PostToolUse: ['tool_name', 'tool_use_id', 'tool_response'],
    PostToolUseFailure: ['tool_name', 'tool_use_id', 'error', 'is_interrupt'],
    Stop: ['stop_hook_active'],
    Notification: ['notification_type', 'message'],
    SessionStart: ['source'],
    SessionEnd: ['reason'],
    SubagentStart: ['agent_id', 'agent_type'],
    SubagentStop: ['agent_id', 'agent_type'],
    PreCompact: ['trigger'],
    PostCompact: ['trigger'],
  };
  const value: Record<string, unknown> = {
    session_id: supplied.session_id,
    run_id: supplied.run_id,
    transcript_path: supplied.transcript_path,
    cwd,
    hook_event_name: supplied.hook_event_name,
  };
  for (const key of fieldNames[supplied.hook_event_name]) {
    const field = (supplied as unknown as Record<string, unknown>)[key];
    if (key === 'tool_input') object(field);
    else if (key === 'is_interrupt' || key === 'stop_hook_active') {
      if (typeof field !== 'boolean') throw new HookError('protocol', 'Invalid Hook input boolean');
    } else if (
      key !== 'tool_response' &&
      key !== 'error' &&
      !(key === 'input_id' && field === undefined) &&
      typeof field !== 'string'
    )
      throw new HookError('protocol', 'Invalid Hook input field');
    value[key] = field;
  }
  let serialized: string;
  try {
    let bytes = 0;
    serialized = JSON.stringify(value, (key, entry) => {
      bytes += Buffer.byteLength(key) + 2;
      if (typeof entry === 'string') bytes += Buffer.byteLength(entry);
      if (bytes > maximum) throw new HookError('input_limit', 'Hook input limit exceeded');
      return entry;
    });
  } catch (error) {
    if (error instanceof HookError) throw error;
    throw new HookError('protocol', 'Hook input is not serializable');
  }
  if (Buffer.byteLength(serialized) > maximum) throw new HookError('input_limit', 'Hook input limit exceeded');
  // This value is our own finite-field, JSON-safe snapshot, not an authorization token.
  return { input: JSON.parse(serialized) as HookInput, serialized };
}
/** Pure, event-specific parsing. Never interpret stdout as shell or model instructions globally. */
export function decodeHookOutput(
  format: AgentPluginFormat,
  event: HookEvent,
  stdout: string,
  stderr: string,
  exitCode: number,
): HookOutput {
  const boundary = HOOK_EVENTS[event].boundary;
  if (exitCode === 2) {
    if (boundary === 'stop')
      return { action: 'continue', message: stderr.trim() || 'Stop Hook requested continuation' };
    if (boundary === 'input' || boundary === 'tool')
      return { action: 'deny', reason: stderr.trim() || 'Hook denied the operation' };
    throw new HookError('process', 'Notification Hook failed');
  }
  if (exitCode !== 0) throw new HookError('process', 'Hook process exited unsuccessfully');
  const raw = stdout.trim();
  if (!raw) return { action: 'allow' };
  if (!raw.startsWith('{') && !raw.startsWith('[')) {
    // Claude documents plain stdout context on these two input boundaries.
    if (format === 'claude' && (event === 'UserPromptSubmit' || event === 'SessionStart'))
      return { action: 'allow', context: raw };
    if (boundary === 'observe') return { action: 'allow', message: raw };
    throw new HookError('protocol', 'Plain-text output is unsupported for this Hook event');
  }
  let value: Record<string, unknown>;
  try {
    value = object(JSON.parse(raw));
  } catch {
    throw new HookError('protocol', 'Invalid Hook JSON output');
  }
  fields(value, [
    'continue',
    'stopReason',
    'suppressOutput',
    'systemMessage',
    'decision',
    'reason',
    'hookSpecificOutput',
  ]);
  if (value.continue !== undefined && typeof value.continue !== 'boolean')
    throw new HookError('protocol', 'Hook continue must be boolean');
  if (value.suppressOutput !== undefined && typeof value.suppressOutput !== 'boolean')
    throw new HookError('protocol', 'Hook suppressOutput must be boolean');
  const reason = text(value.reason) ?? text(value.stopReason);
  const systemMessage = text(value.systemMessage);
  // No global system prompt mutation or hidden suppression. These UI-only output
  // controls have no equivalent in the runner and must not silently disappear.
  if ((systemMessage !== undefined && boundary !== 'observe') || value.suppressOutput === true)
    throw new HookError('protocol', 'Hook UI output is not supported by this host boundary');
  const specific = value.hookSpecificOutput === undefined ? {} : object(value.hookSpecificOutput);
  fields(specific, [
    'hookEventName',
    'permissionDecision',
    'permissionDecisionReason',
    'updatedInput',
    'additionalContext',
  ]);
  if (value.hookSpecificOutput !== undefined && specific.hookEventName !== event)
    throw new HookError('protocol', 'Hook output event does not match input');
  const context = text(specific.additionalContext);
  const permissionReason = text(specific.permissionDecisionReason);
  const permission = specific.permissionDecision;
  if (permission !== undefined && permission !== 'allow' && permission !== 'deny')
    throw new HookError('protocol', 'Unsupported Hook permission decision');
  if (value.decision !== undefined && value.decision !== 'block')
    throw new HookError('protocol', 'Unsupported Hook decision');
  if (value.reason !== undefined && value.decision !== 'block')
    throw new HookError('protocol', 'Hook reason requires a block decision');
  if (value.stopReason !== undefined && value.continue !== false)
    throw new HookError('protocol', 'Hook stopReason requires continue false');
  if (permissionReason !== undefined && permission === undefined)
    throw new HookError('protocol', 'Hook permission reason requires a permission decision');
  if (
    boundary !== 'tool' &&
    (permission !== undefined || permissionReason !== undefined || specific.updatedInput !== undefined)
  )
    throw new HookError('protocol', 'Tool output at a non-tool Hook boundary');
  if (boundary === 'tool' && value.decision !== undefined)
    throw new HookError('protocol', 'Use permissionDecision for PreToolUse');
  if (context !== undefined && boundary !== 'input' && boundary !== 'result' && event !== 'SessionStart')
    throw new HookError('protocol', 'Context is unsupported for this Hook event');
  if (specific.updatedInput !== undefined && (permission === 'deny' || value.continue === false))
    throw new HookError('protocol', 'Contradictory Hook decisions');
  if (permission === 'allow' && value.continue === false)
    throw new HookError('protocol', 'Contradictory Hook permission decisions');
  if (context !== undefined && (value.decision === 'block' || permission === 'deny' || value.continue === false))
    throw new HookError('protocol', 'Contradictory Hook context and decision');
  if (boundary === 'observe' || boundary === 'result') {
    if (value.decision !== undefined || value.continue !== undefined)
      throw new HookError('protocol', 'Notification cannot retroactively decide an operation');
    return {
      action: 'allow',
      ...(context === undefined ? {} : { context }),
      ...(systemMessage === undefined ? {} : { message: systemMessage }),
    };
  }
  if (boundary === 'stop') {
    if (value.continue === false) return { action: 'stop' };
    if (value.decision === 'block') {
      if (!reason?.trim()) throw new HookError('protocol', 'Stop block requires a reason');
      return { action: 'continue', message: reason };
    }
    return { action: 'stop' };
  }
  if (permission === 'deny' || value.decision === 'block' || value.continue === false)
    return { action: 'deny', reason: permissionReason ?? reason ?? 'Hook denied the operation' };
  if (specific.updatedInput !== undefined) return { action: 'rewrite', input: object(specific.updatedInput) };
  return { action: 'allow', ...(context === undefined ? {} : { context }) };
}
