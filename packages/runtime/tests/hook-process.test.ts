import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  matchHook,
  startHookProcess,
  type HookProcessHandle,
  type HookProcessOptions,
} from '../src/assets/hook-process.js';
const roots: string[] = [],
  handles: HookProcessHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.dispose();
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
async function run(script: string, options: Partial<HookProcessOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hook-process-'));
  roots.push(root);
  const handle = startHookProcess({
    root,
    cwd: root,
    env: {},
    shell: '/bin/sh',
    input: '{}',
    signal: new AbortController().signal,
    deadline: Date.now() + 1_000,
    maxOutputBytes: 4096,
    command: { command: process.execPath, args: ['-e', script], async: false },
    ...options,
  });
  handles.push(handle);
  return { handle, root };
}
test('argv retains empty arrays, whitespace, quotes, shell metacharacters and root placeholders', async () => {
  const empty = await run('', { command: { command: '/usr/bin/true', args: [], async: false } });
  expect((await empty.handle.completion).exitCode).toBe(0);
  const args = ['a b', "'quoted'", '$(touch forbidden)', '$HOME', '${PLUGIN_ROOT}/a b'];
  const f = await run('', {
    command: {
      command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args],
      async: false,
    },
  });
  expect(JSON.parse((await f.handle.completion).stdout)).toEqual([...args.slice(0, 4), `${f.root}/a b`]);
  expect(await readFile(join(f.root, 'forbidden')).catch(() => null)).toBeNull();
});
test('shell gets host-only environment, root variables and data exclusively on stdin', async () => {
  const input = '{"prompt":"$(touch forbidden); secret input"}';
  const f = await run('', {
    command: {
      command: '/bin/cat; /usr/bin/printf "\\n%s" "$HOST_ONLY:$CLAUDE_PLUGIN_ROOT:${HOME-unset}"',
      async: false,
    },
    input,
    env: { HOST_ONLY: 'allowed' },
  });
  expect((await f.handle.completion).stdout).toBe(`${input}\nallowed:${f.root}:unset`);
  expect(await readFile(join(f.root, 'forbidden')).catch(() => null)).toBeNull();
});
test('stdout and stderr share a strict combined byte cap', async () => {
  const f = await run(
    `process.stdout.write('a'.repeat(2500));process.stderr.write('b'.repeat(2500));setInterval(()=>{},1000);`,
  );
  await expect(f.handle.completion).rejects.toMatchObject({ code: 'output_limit' });
});
test('spawn failure is sanitized and does not leak command or environment', async () => {
  const f = await run('', {
    command: { command: '/missing/private-secret-command', args: [], async: false },
    env: { TOKEN: 'private-secret' },
  });
  await expect(f.handle.completion).rejects.toMatchObject({ code: 'process' });
  await f.handle.completion.catch((error) => expect(error.message).not.toContain('secret'));
});
test('non-reading stdin is bounded by the host deadline, not stream backpressure', async () => {
  const f = await run('setInterval(()=>{},1000)', { input: 'x'.repeat(512 * 1024), deadline: Date.now() + 120 });
  await expect(f.handle.completion).rejects.toMatchObject({ code: 'timeout' });
});
test('EPIPE rejects instead of producing successful authorization', async () => {
  const f = await run('', {
    // Exceed even a 1 MiB auto-grown Linux pipe: a fully buffered write need not hit EPIPE.
    input: 'x'.repeat(4 * 1024 * 1024),
    command: { command: '/bin/sh', args: ['-c', 'exec 0<&-; sleep 0.05'], async: false },
  });
  await expect(f.handle.completion).rejects.toMatchObject({ code: 'process' });
});
for (const mode of ['normal', 'abort', 'overflow', 'timeout'] as const)
  test(`real child/grandchild process tree is gone after ${mode}`, async () => {
    const abort = new AbortController();
    const f = await run(
      `const fs=require('fs'),{spawn}=require('child_process');
    const p=spawn('/bin/sh',['-c','sleep 30'],{stdio:'inherit'});fs.writeFileSync('pid',String(p.pid));
    ${mode === 'normal' ? 'process.exit(0)' : mode === 'overflow' ? "process.stdout.write('x'.repeat(10000));setInterval(()=>{},1000)" : 'setInterval(()=>{},1000)'};`,
      { signal: abort.signal, deadline: Date.now() + 150 },
    );
    if (mode === 'abort') {
      for (let i = 0; i < 100; i++) {
        if (await readFile(join(f.root, 'pid')).catch(() => null)) break;
        await Bun.sleep(2);
      }
      abort.abort();
    }
    if (mode === 'normal') expect((await f.handle.completion).exitCode).toBe(0);
    else
      await expect(f.handle.completion).rejects.toMatchObject({
        code: mode === 'abort' ? 'aborted' : mode === 'overflow' ? 'output_limit' : 'timeout',
      });
    const pid = Number(await readFile(join(f.root, 'pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  });
test('catastrophic regex runs in a terminable worker and leaves the main loop responsive', async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  try {
    await expect(
      matchHook('(a+)+$', 'a'.repeat(250) + '!', new AbortController().signal, Date.now() + 500),
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(ticks).toBeGreaterThan(3);
  } finally {
    clearInterval(timer);
  }
});
test('regex supports matching, syntax failures, input limits and cancellation', async () => {
  expect(await matchHook('^(echo|read)$', 'echo', new AbortController().signal, Date.now() + 1000)).toBe(true);
  expect(await matchHook('^write$', 'echo', new AbortController().signal, Date.now() + 1000)).toBe(false);
  await expect(matchHook('(', 'echo', new AbortController().signal, Date.now() + 1000)).rejects.toMatchObject({
    code: 'protocol',
  });
  await expect(
    matchHook('a', 'a'.repeat(17000), new AbortController().signal, Date.now() + 1000),
  ).rejects.toMatchObject({ code: 'unsupported' });
  const abort = new AbortController();
  const pending = matchHook('(a+)+$', 'a'.repeat(250) + '!', abort.signal, Date.now() + 1000);
  setTimeout(() => abort.abort(), 15);
  await expect(pending).rejects.toMatchObject({ code: 'aborted' });
});
