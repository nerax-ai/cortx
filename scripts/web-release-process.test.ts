import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runReleaseCommand } from './web-release-process';

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // A killed Linux grandchild can briefly remain a zombie awaiting init.
    if (process.platform === 'linux' && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false;
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH' || (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

test('release timeout kills only its owned process group, including TERM-resistant descendants', async () => {
  const unrelated = spawn('node', ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const unrelatedExit = new Promise(resolve => unrelated.once('close', resolve));
  try {
    const child = `process.on('SIGTERM',()=>{});setInterval(()=>{},1000);console.log('DESCENDANT='+process.pid)`;
    const parent = `process.on('SIGTERM',()=>{});console.log('PARENT='+process.pid);require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'inherit'});setInterval(()=>{},1000)`;
    const result = await runReleaseCommand('node', ['-e', parent], { timeoutMs: 1000, graceMs: 100 });
    expect(result.timedOut).toBe(true);
    const pids = [...result.stdout.matchAll(/(?:PARENT|DESCENDANT)=(\d+)/g)].map(match => Number(match[1]));
    expect(pids).toHaveLength(2);
    // The parent's close event can precede the OS reaping its descendants.
    const deadline = performance.now() + 1000;
    while (pids.some(running) && performance.now() < deadline) await Bun.sleep(10);
    for (const pid of pids) expect(running(pid)).toBe(false);
    expect(running(unrelated.pid!)).toBe(true);
  } finally { unrelated.kill('SIGKILL'); await unrelatedExit; }
});

test('release command preserves stdout, stderr and nonzero exit without claiming timeout', async () => {
  const result = await runReleaseCommand('node', ['-e', "console.log('out');console.error('err');process.exit(7)"], { timeoutMs: 1000 });
  expect(result).toMatchObject({ stdout: 'out\n', stderr: 'err\n', code: 7, timedOut: false });
});

test('a spawn failure reports the executable error promptly', async () => {
  await expect(runReleaseCommand('/cortx-test-nonexistent-executable', [], { timeoutMs: 1000 })).rejects.toThrow();
});
