/** POSIX group ownership shared by one-shot Hooks and persistent MCP stdio. */
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function exists(pid: number): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return false;
      // Darwin can report EPERM for a group whose last child is a zombie.
      // Give its owner a bounded chance to reap; EPERM itself never proves exit.
      if (process.platform === 'darwin' && code === 'EPERM' && attempt < 5) {
        await pause(10);
        continue;
      }
      throw new Error('Cannot inspect Plugin process group');
    }
  }
}
function kill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('Cannot terminate Plugin process group');
  }
}
export async function cleanupPluginProcessGroup(pid: number): Promise<void> {
  if (!(await exists(pid))) return;
  kill(pid, 'SIGTERM');
  for (let i = 0; i < 10 && (await exists(pid)); i++) await pause(10);
  if (await exists(pid)) kill(pid, 'SIGKILL');
  for (let i = 0; i < 50 && (await exists(pid)); i++) await pause(10);
  if (await exists(pid)) throw new Error('Plugin process group cleanup remains incomplete');
}
