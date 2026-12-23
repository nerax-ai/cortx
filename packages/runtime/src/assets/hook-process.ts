import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { isAbsolute } from 'node:path';
import { HookError, type CommandHook } from './hook-protocol.js';
import { cleanupPluginProcessGroup as cleanupGroup } from './process-group.js';

export interface HookProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
export interface HookProcessHandle {
  completion: Promise<HookProcessResult>;
  /** Idempotent; a failed cleanup remains retryable by the owning Effect. */
  dispose(): Promise<void>;
}
export interface HookProcessOptions {
  command: CommandHook;
  root: string;
  cwd: string;
  env: Record<string, string>;
  shell: string;
  input: string;
  signal: AbortSignal;
  deadline: number;
  maxOutputBytes: number;
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Synchronous spawn permits inventory admission + start under the same writer transaction. */
export function startHookProcess(options: HookProcessOptions): HookProcessHandle {
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    throw new HookError('unsupported', 'Hook process-tree cleanup is only supported on POSIX hosts');
  if (options.signal.aborted) throw new HookError('aborted', 'Hook execution cancelled');
  if (Date.now() >= options.deadline) throw new HookError('timeout', 'Hook execution deadline elapsed');
  const replaceRoot = (value: string) =>
    value.replace(/\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CODEX_PLUGIN_ROOT)\}/g, () => options.root);
  const argv =
    options.command.args === undefined
      ? [options.shell, '-c', options.command.command]
      : [replaceRoot(options.command.command), ...options.command.args.map(replaceRoot)];
  if (options.command.args === undefined && !isAbsolute(options.shell))
    throw new HookError('unsupported', 'Host must select an absolute POSIX shell');
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(argv[0]!, argv.slice(1), {
      cwd: options.cwd,
      env: {
        ...options.env,
        PLUGIN_ROOT: options.root,
        CLAUDE_PLUGIN_ROOT: options.root,
        CODEX_PLUGIN_ROOT: options.root,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
  } catch {
    throw new HookError('process', 'Hook process could not be started');
  }
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  let bytes = 0,
    exitCode: number | undefined,
    failure: HookError | undefined,
    inputDelivered = false;
  let finishing: Promise<void> | undefined, cleanup: Promise<void> | undefined;
  let resolve!: (value: HookProcessResult) => void, reject!: (error: HookError) => void;
  const completion = new Promise<HookProcessResult>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // The caller may be awaiting inventory release before observing completion.
  void completion.catch(() => undefined);
  let closed = false;
  const clear = () => {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', abort);
  };
  const dispose = async () => {
    if (!cleanup) {
      cleanup = child.pid ? cleanupGroup(child.pid) : Promise.resolve();
      cleanup = cleanup.catch((error) => {
        cleanup = undefined;
        throw error;
      });
    }
    await cleanup;
  };
  const finish = () => {
    if (finishing) return;
    finishing = (async () => {
      try {
        await dispose();
        // Background children inheriting pipe handles are also in this group.
        for (let i = 0; !closed && i < 50; i++) await pause(10);
        if (!closed) throw new HookError('cleanup', 'Hook stdio cleanup is incomplete');
        if (failure) reject(failure);
        else if (!inputDelivered) reject(new HookError('process', 'Hook stdin delivery was incomplete'));
        else if (exitCode === undefined) reject(new HookError('process', 'Hook terminated without an exit code'));
        else
          resolve({
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
            exitCode,
          });
      } catch {
        reject(new HookError('cleanup', 'Hook cleanup failed; scope retains ownership'));
      } finally {
        clear();
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    })();
  };
  const fail = (error: HookError) => {
    failure ??= error;
    finish();
  };
  const abort = () => fail(new HookError('aborted', 'Hook execution cancelled'));
  const timer = setTimeout(
    () => fail(new HookError('timeout', 'Hook execution timed out')),
    Math.max(1, options.deadline - Date.now()),
  );
  options.signal.addEventListener('abort', abort, { once: true });
  const receive = (target: Buffer[], chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > options.maxOutputBytes) fail(new HookError('output_limit', 'Hook output limit exceeded'));
    else target.push(buffer);
  };
  child.stdout?.on('data', (chunk) => receive(stdout, chunk));
  child.stderr?.on('data', (chunk) => receive(stderr, chunk));
  child.on('error', () => fail(new HookError('process', 'Hook process failed to start')));
  child.on('exit', (code) => {
    if (typeof code === 'number') exitCode = code;
    finish();
  });
  child.on('close', () => {
    closed = true;
    finish();
  });
  child.stdin?.on('error', () => fail(new HookError('process', 'Hook stdin delivery failed')));
  child.stdin?.on('finish', () => {
    inputDelivered = true;
  });
  child.stdout?.on('error', () => fail(new HookError('process', 'Hook stdout failed')));
  child.stderr?.on('error', () => fail(new HookError('process', 'Hook stderr failed')));
  child.stdin?.end(options.input);
  if (options.signal.aborted) abort();
  return { completion, dispose };
}

/** User regex never executes on the loop thread. No resident pool or worker file packaging. */
export async function matchHook(
  pattern: string | undefined,
  value: string | undefined,
  signal: AbortSignal,
  deadline: number,
): Promise<boolean> {
  if (signal.aborted) throw new HookError('aborted', 'Hook matching cancelled');
  if (Date.now() >= deadline) throw new HookError('timeout', 'Hook matching timed out');
  if (!pattern || pattern === '*') return true;
  if (pattern.length > 1_024 || value === undefined || Buffer.byteLength(value) > 16_384)
    throw new HookError('unsupported', 'Hook matcher is unsupported or exceeds limits');
  const worker = new Worker(
    `const {parentPort,workerData}=require('node:worker_threads');try{parentPort.postMessage({matched:new RegExp(workerData.pattern).test(workerData.value)});}catch{parentPort.postMessage({invalid:true});}`,
    { eval: true, workerData: { pattern, value } },
  );
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const abort = () => reject(new HookError('aborted', 'Hook matching cancelled'));
      const timer = setTimeout(
        () => reject(new HookError('timeout', 'Hook matching timed out')),
        Math.max(1, Math.min(100, deadline - Date.now())),
      );
      const clear = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      signal.addEventListener('abort', abort, { once: true });
      worker.once('message', (result) => {
        clear();
        result.invalid
          ? reject(new HookError('protocol', 'Invalid Hook regular expression'))
          : resolve(result.matched === true);
      });
      worker.once('error', () => {
        clear();
        reject(new HookError('process', 'Hook matcher worker failed'));
      });
      worker.once('exit', () => {
        clear();
        reject(new HookError('process', 'Hook matcher worker exited'));
      });
      // clear must also run on timer/abort rejection.
      worker.once('exit', clear);
      if (signal.aborted) abort();
    });
  } finally {
    await worker.terminate();
  }
}
