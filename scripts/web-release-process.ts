import { spawn } from 'node:child_process';

/** POSIX-only release runner. Each invocation owns one isolated process group. */
export async function runReleaseCommand(executable: string, args: string[], options: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  graceMs?: number;
}): Promise<{ stdout: string; stderr: string; code: number; timedOut: boolean }> {
  if (process.platform === 'win32') throw Error('Web release process isolation requires Linux or macOS');
  const child = spawn(executable, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', timedOut = false;
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const terminate = (signal: NodeJS.Signals) => {
    if (!child.pid || child.pid <= 1) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  };
  let cleanup: Promise<void> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const exit = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? -1));
  });
  const timeout = setTimeout(() => {
    timedOut = true;
    // Even if the parent exits on TERM, finish the group cleanup: a browser
    // descendant may ignore TERM or have already closed its inherited pipes.
    cleanup = new Promise<void>((resolve, reject) => {
      try { terminate('SIGTERM'); } catch (error) { reject(error); return; }
      escalation = setTimeout(() => {
        try { terminate('SIGKILL'); resolve(); } catch (error) { reject(error); }
      }, options.graceMs ?? 2000);
    });
    // Keep rejection handled while the process close event is still pending.
    void cleanup.catch(() => {});
  }, options.timeoutMs);
  try {
    const code = await exit;
    await cleanup;
    return { stdout, stderr, code, timedOut };
  } finally {
    clearTimeout(timeout);
    clearTimeout(escalation);
  }
}
