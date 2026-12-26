import type { AgentLifecycleContribution, ToolResult } from '@cortx-ai/sdk';
import { snapshotAgentData } from '@cortx-ai/sdk';
import type { EffectScope } from '@nerax-ai/plugin';
import { withInstalledHook, installedAuthorizationRevision, type InstalledHookReference, type InstalledAgentPlugin } from './agent-plugin-registry.js';
import {
  HOOK_EVENTS,
  HookError,
  compileCommandHook,
  decodeHookOutput,
  encodeHookInput,
  type HookEvent,
  type HookInput,
  type HookOutput,
} from './hook-protocol.js';
import { matchHook, startHookProcess, type HookProcessHandle } from './hook-process.js';

export type CommandHookReference = InstalledHookReference;
export interface CommandHookRunnerOptions {
  registryPath: string;
  scope: Pick<EffectScope, 'signal' | 'defer'>;
  cwd: string;
  /** Deliberately no process.env inheritance. Host owns the environment allowlist. */
  env: Record<string, string>;
  shell: string;
  /** Synchronous host permission check inside admission; must not mutate inventory. */
  authorize(reference: Readonly<CommandHookReference> & { event: HookEvent }): boolean;
  timeoutMs?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  maxConcurrent?: number;
  onDiagnostic?(diagnostic: { code: HookError['code']; installId: string; resourceId: string; event: HookEvent }): void;
}
export interface HookInvocationOptions {
  signal?: AbortSignal;
  deadline?: number;
}
export interface CommandHookRunner {
  run(reference: CommandHookReference, input: HookInput, options?: HookInvocationOptions): Promise<HookOutput>;
  /** Immediately returns an observable completion; bounded, no hidden fire-and-forget queue. */
  notify(
    reference: CommandHookReference,
    input: HookInput,
    options?: HookInvocationOptions,
  ): { completion: Promise<HookOutput> };
}
function positive(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new HookError('unsupported', 'Invalid host Hook limit');
  return value;
}
/** One scope disposer owns all transient matches/processes. No persisted inventory or decision chain. */
export function createCommandHookRunner(options: CommandHookRunnerOptions): CommandHookRunner {
  const timeout = positive(options.timeoutMs, 10_000, 300_000);
  const maxInput = positive(options.maxInputBytes, 256 * 1024, 1024 * 1024);
  const maxOutput = positive(options.maxOutputBytes, 256 * 1024, 1024 * 1024);
  const concurrency = positive(options.maxConcurrent, 4, 32);
  const env = { ...options.env };
  const jobs = new Set<Promise<unknown>>();
  const processes = new Set<HookProcessHandle>();
  let closed = false;
  options.scope.defer(async () => {
    closed = true;
    await Promise.allSettled([...jobs]);
    const failures: unknown[] = [];
    for (const process of processes) {
      try {
        await process.dispose();
        processes.delete(process);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Hook cleanup remains incomplete');
  }, 'command-hooks');
  const invoke = (
    reference: CommandHookReference,
    supplied: HookInput,
    invocation: HookInvocationOptions = {},
    notification = false,
  ): Promise<HookOutput> => {
    if (closed || options.scope.signal.aborted) return Promise.reject(new HookError('aborted', 'Hook scope is closed'));
    if (jobs.size >= concurrency) return Promise.reject(new HookError('busy', 'Hook concurrency limit exceeded'));
    // Capture before asynchronous admission; callers cannot replace IDs or candidate arguments in flight.
    reference = { ...reference };
    let snapshot: ReturnType<typeof encodeHookInput>;
    try {
      snapshot = encodeHookInput(supplied, options.cwd, maxInput);
    } catch (error) {
      return Promise.reject(error);
    }
    const { input, serialized } = snapshot;
    const signal = invocation.signal
      ? AbortSignal.any([options.scope.signal, invocation.signal])
      : options.scope.signal;
    const started = Date.now();
    const deadline = Math.min(started + timeout, invocation.deadline ?? Infinity);
    const permission = () => options.authorize(Object.freeze({ ...reference, event: input.hook_event_name })) === true;
    const execute = async (): Promise<HookOutput> => {
      if (!Object.hasOwn(HOOK_EVENTS, input.hook_event_name))
        throw new HookError('unsupported', 'Unsupported Hook event');
      const admission = await withInstalledHook(options.registryPath, reference, (value) => value, undefined, {
        signal,
        deadline,
      });
      if (admission.hook.event !== input.hook_event_name)
        throw new HookError('unsupported', 'Hook event does not match invocation');
      const command = compileCommandHook(admission.hook);
      if (notification && (!command.async || HOOK_EVENTS[input.hook_event_name].boundary !== 'observe'))
        throw new HookError('unsupported', 'Only async notification Hooks can be notified');
      if (!notification && command.async)
        throw new HookError('unsupported', 'Async Hook requires the notification API');
      const until = Math.min(deadline, started + (command.timeoutMs ?? timeout));
      const matchField = HOOK_EVENTS[input.hook_event_name].match;
      const matchValue =
        matchField && matchField in input ? String(input[matchField as keyof typeof input]) : undefined;
      if (!(await matchHook(admission.hook.matcher, matchValue, signal, until))) return { action: 'allow' };
      const handle = await withInstalledHook(
        options.registryPath,
        reference,
        (current) => {
          if (!permission()) throw new HookError('unauthorized', 'Host denied Hook execution');
          const handle = startHookProcess({
            command,
            root: current.plugin.path,
            cwd: options.cwd,
            env,
            shell: options.shell,
            input: serialized,
            signal,
            deadline: until,
            maxOutputBytes: maxOutput,
          });
          processes.add(handle);
          return handle;
        },
        admission.revision,
        { signal, deadline: until },
      );
      try {
        const result = await handle.completion;
        if (signal.aborted) throw new HookError('aborted', 'Hook execution cancelled');
        return await withInstalledHook(
          options.registryPath,
          reference,
          () => {
            if (!permission()) throw new HookError('unauthorized', 'Host revoked Hook execution');
            const output = decodeHookOutput(
              admission.plugin.format,
              input.hook_event_name,
              result.stdout,
              result.stderr,
              result.exitCode,
            );
            if (notification && (output.action !== 'allow' || output.context !== undefined))
              throw new HookError('protocol', 'Async notification output cannot alter agent context or decisions');
            return output;
          },
          admission.revision,
          { signal, deadline: until },
        );
      } finally {
        // Failed cleanup stays reachable for the original scope's retry path.
        try {
          await handle.dispose();
          processes.delete(handle);
        } catch {
          /* completion already reports cleanup failure */
        }
      }
    };
    const job = execute().catch((error) => {
      const failure = error instanceof HookError ? error : new HookError('process', 'Hook invocation failed');
      try {
        options.onDiagnostic?.({
          code: failure.code,
          installId: reference.installId,
          resourceId: reference.resourceId,
          event: input.hook_event_name,
        });
      } catch {
        /* diagnostics are not a decision boundary */
      }
      throw failure;
    });
    jobs.add(job);
    void job.then(
      () => jobs.delete(job),
      () => jobs.delete(job),
    );
    return job;
  };
  return {
    run: (reference, input, invocation) => invoke(reference, input, invocation),
    notify: (reference, input, invocation) => ({ completion: invoke(reference, input, invocation, true) }),
  };
}

/** One handler becomes one existing lifecycle contribution; Core owns order, denial and budgets. */
export function commandHookLifecycle(
  runner: CommandHookRunner,
  reference: CommandHookReference,
  event: HookEvent,
): AgentLifecycleContribution {
  const base = (input: { sessionId: string; runId?: number }) => ({
    session_id: input.sessionId,
    run_id: input.runId,
    cwd: '',
    transcript_path: null,
  });
  if (event === 'UserPromptSubmit')
    return {
      async beforeInput(input) {
        const prompt = input.message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n');
        const output = await runner.run(
          reference,
          { ...base(input), hook_event_name: event, prompt, input_id: input.inputId },
          { signal: input.signal, deadline: input.deadline },
        );
        if (output.action === 'deny') return output;
        if (output.action === 'allow' && output.context !== undefined) {
          const message = snapshotAgentData(input.message);
          if (message.role !== 'user') throw new HookError('unsupported', 'UserPromptSubmit requires a user message');
          message.content.push({ type: 'text', text: output.context });
          return { action: 'rewrite', message };
        }
        return { action: 'allow' };
      },
    };
  if (event === 'PreToolUse')
    return {
      async beforeToolCall(input) {
        const output = await runner.run(
          reference,
          {
            ...base(input),
            hook_event_name: event,
            tool_name: input.toolCall.toolName,
            tool_use_id: input.toolCall.toolCallId,
            tool_input: input.input,
          },
          { signal: input.signal, deadline: input.deadline },
        );
        if (output.action === 'deny' || output.action === 'rewrite') return output;
        return { action: 'allow' };
      },
    };
  if (event === 'PostToolUse' || event === 'PostToolUseFailure')
    return {
      async afterToolExecute(input) {
        if ((event === 'PostToolUse') !== (input.outcome === 'success')) return { result: input.result };
        try {
          const data = { ...base(input), tool_name: input.toolCall.toolName, tool_use_id: input.toolCall.toolCallId };
          const result = { success: input.result.success, output: input.result.output, error: input.result.error };
          const output = await runner.run(
            reference,
            event === 'PostToolUse'
              ? { ...data, hook_event_name: event, tool_response: result }
              : { ...data, hook_event_name: event, error: result, is_interrupt: input.outcome === 'aborted' },
            { signal: input.signal, deadline: Math.min(input.deadline ?? Infinity, Date.now() + 1_000) },
          );
          if (output.action === 'allow' && output.context !== undefined)
            return { result: appendResultContext(input.result, output.context) };
        } catch {
          /* A notification cannot undo an already committed external tool effect. */
        }
        return { result: input.result };
      },
    };
  if (event === 'Stop')
    return {
      async beforeStop(input) {
        const output = await runner.run(
          reference,
          { ...base(input), hook_event_name: event, stop_hook_active: input.continuationCount > 0 },
          { signal: input.signal, deadline: input.deadline },
        );
        return output.action === 'continue' ? output : { action: 'stop' };
      },
    };
  throw new HookError('unsupported', 'This Hook event requires explicit host notification wiring');
}
function appendResultContext(result: ToolResult, context: string): ToolResult {
  return {
    ...result,
    output: `${typeof result.output === 'string' ? result.output : (JSON.stringify(result.output) ?? '')}\n${context}`,
  };
}

/** Caller selection order, then declaration order; never resource-id or completion order.
 * Observer-only events deliberately require explicit host wiring via run/notify.
 */
export function commandHookLifecycles(
  runner: CommandHookRunner,
  installations: readonly InstalledAgentPlugin[],
): AgentLifecycleContribution[] {
  return installations.flatMap((installation) => {
    if (installation.enabled === false) return [];
    if (installation.status !== 'available' || !installation.contentKey || !installation.fingerprint)
      throw new HookError('unauthorized', 'Hook installation is unavailable');
    return installation.plugin.resources
      .filter((resource) => resource.kind === 'hook')
      .filter((resource) => !installation.selection || installation.selection.includes(resource.id))
      .filter((resource) =>
        ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop'].includes(resource.event),
      )
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map((resource) => {
        compileCommandHook(resource);
        return commandHookLifecycle(
          runner,
          {
            installId: installation.id,
            resourceId: resource.id,
            contentKey: installation.contentKey!,
            fingerprint: installation.fingerprint!,
            authorizationRevision: installedAuthorizationRevision(installation),
          },
          resource.event as HookEvent,
        );
      });
  });
}
