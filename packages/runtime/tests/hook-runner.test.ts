import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CortxHostScope } from '../src/host-scope.js';
import {
  installAgentPlugin,
  manageAgentPlugin,
  updateAgentPlugin,
  uninstallAgentPlugin,
} from '../src/assets/agent-plugin-registry.js';
import type { HookInput } from '../src/assets/hook-protocol.js';

const roots: string[] = [];
const scopes: CortxHostScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(script: string, event = 'PreToolUse', extra: object = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cortx-hook-runner-'));
  roots.push(root);
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(
    join(source, 'plugin.json'),
    JSON.stringify({
      name: 'fixture',
      hooks: {
        hooks: {
          [event]: [
            { hooks: [{ type: 'command', command: process.execPath, args: ['${PLUGIN_ROOT}/hook.cjs'], ...extra }] },
          ],
        },
      },
    }),
  );
  await writeFile(join(source, 'hook.cjs'), script);
  const registryPath = join(root, 'inventory.json');
  const installed = await installAgentPlugin({ registryPath, sourcePath: source });
  const resourceId = installed.plugin.resources[0]!.id;
  const scope = new CortxHostScope('hook-test', 'session');
  scopes.push(scope);
  const input: HookInput = {
    hook_event_name: 'PreToolUse',
    session_id: 's',
    run_id: 1,
    cwd: root,
    transcript_path: null,
    tool_use_id: 't1',
    tool_name: 'echo',
    tool_input: { x: 'original' },
  };
  return {
    root,
    source,
    installed,
    registryPath,
    resourceId,
    scope,
    input,
    request: {
      installId: installed.id,
      resourceId,
      contentKey: installed.contentKey!,
      fingerprint: installed.fingerprint!,
    },
    trust: () =>
      manageAgentPlugin({
        registryPath,
        id: installed.id,
        change: { trust: { granted: true, fingerprint: installed.fingerprint! } },
      }),
  };
}
test('runner requires current selected trusted installation and delivers stdin JSON to argv command', async () => {
  const { createCommandHookRunner } = await import('../src/assets/hook-runner.js');
  const f = await fixture(
    `let input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',()=>{const x=JSON.parse(input);process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:x.hook_event_name,updatedInput:{echo:x.tool_input.x}}}));});`,
  );
  const runner = createCommandHookRunner({
    registryPath: f.registryPath,
    scope: f.scope,
    cwd: f.root,
    env: {},
    shell: '/bin/sh',
    authorize: () => true,
  });
  await expect(runner.run(f.request, f.input)).rejects.toMatchObject({ code: 'unauthorized' });
  await f.trust();
  expect(await runner.run(f.request, f.input)).toEqual({ action: 'rewrite', input: { echo: 'original' } });
  await manageAgentPlugin({ registryPath: f.registryPath, id: f.installed.id, change: { selection: [] } });
  await expect(runner.run(f.request, f.input)).rejects.toMatchObject({ code: 'unauthorized' });
});
test('running output cannot authorize after trust revocation', async () => {
  const { createCommandHookRunner } = await import('../src/assets/hook-runner.js');
  const f = await fixture(
    `const fs=require('fs');fs.writeFileSync('started','yes');setTimeout(()=>console.log('{}'),250);`,
  );
  await f.trust();
  const runner = createCommandHookRunner({
    registryPath: f.registryPath,
    scope: f.scope,
    cwd: f.root,
    env: {},
    shell: '/bin/sh',
    authorize: () => true,
  });
  const running = runner.run(f.request, f.input);
  for (let i = 0; i < 100; i++) {
    if (await readFile(join(f.root, 'started'), 'utf8').catch(() => '')) break;
    await Bun.sleep(5);
  }
  await manageAgentPlugin({
    registryPath: f.registryPath,
    id: f.installed.id,
    change: { trust: { granted: false, fingerprint: f.installed.fingerprint! } },
  });
  await expect(running).rejects.toMatchObject({ code: 'unauthorized' });
});
test('timeout ends an actual process group including its grandchild', async () => {
  const { createCommandHookRunner } = await import('../src/assets/hook-runner.js');
  const f = await fixture(
    `const {spawn}=require('child_process'); const fs=require('fs'); const p=spawn('/bin/sh',['-c','sleep 30'],{stdio:'inherit'});fs.writeFileSync('pid',String(p.pid));setInterval(()=>{},1000);`,
    'PreToolUse',
    { timeout: 0.15 },
  );
  await f.trust();
  const runner = createCommandHookRunner({
    registryPath: f.registryPath,
    scope: f.scope,
    cwd: f.root,
    env: {},
    shell: '/bin/sh',
    authorize: () => true,
  });
  await expect(runner.run(f.request, f.input)).rejects.toMatchObject({ code: 'timeout' });
  const pid = Number(await readFile(join(f.root, 'pid'), 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
});
for (const mutation of ['disable', 'unselect', 'uninstall', 'update', 'tamper', 'revoke-regrant'] as const)
  test(`current inventory rejects ${mutation} before starting or accepting output`, async () => {
    const { createCommandHookRunner } = await import('../src/assets/hook-runner.js');
    const f = await fixture(`require('fs').writeFileSync('started','yes');setTimeout(()=>console.log('{}'),150);`);
    await f.trust();
    const runner = createCommandHookRunner({
      registryPath: f.registryPath,
      scope: f.scope,
      cwd: f.root,
      env: {},
      shell: '/bin/sh',
      authorize: () => true,
    });
    const pending = runner.run(f.request, f.input);
    void pending.catch(() => undefined);
    for (let i = 0; i < 100; i++) {
      if (await readFile(join(f.root, 'started')).catch(() => null)) break;
      await Bun.sleep(3);
    }
    if (mutation === 'disable')
      await manageAgentPlugin({ registryPath: f.registryPath, id: f.installed.id, change: { enabled: false } });
    if (mutation === 'unselect')
      await manageAgentPlugin({ registryPath: f.registryPath, id: f.installed.id, change: { selection: [] } });
    if (mutation === 'uninstall') await uninstallAgentPlugin({ registryPath: f.registryPath, id: f.installed.id });
    if (mutation === 'update') {
      await writeFile(join(f.source, 'hook.cjs'), "console.log('{}')");
      await updateAgentPlugin({ registryPath: f.registryPath, id: f.installed.id });
    }
    if (mutation === 'tamper') await writeFile(join(f.installed.plugin.path, 'hook.cjs'), "console.log('{}')");
    if (mutation === 'revoke-regrant') {
      await manageAgentPlugin({
        registryPath: f.registryPath,
        id: f.installed.id,
        change: { trust: { granted: false, fingerprint: f.installed.fingerprint! } },
      });
      await f.trust();
    }
    await expect(pending).rejects.toMatchObject({ code: 'unauthorized' });
    if (mutation !== 'revoke-regrant')
      await expect(runner.run(f.request, f.input)).rejects.toMatchObject({ code: 'unauthorized' });
  });
test('scope cancellation releases actual notification and synchronous jobs; no execution after close', async () => {
  const { createCommandHookRunner } = await import('../src/assets/hook-runner.js');
  const f = await fixture(
    `require('fs').writeFileSync('pid',String(process.pid));setInterval(()=>{},1000);`,
    'Notification',
    { async: true },
  );
  await f.trust();
  const diagnostics: string[] = [];
  const runner = createCommandHookRunner({
    registryPath: f.registryPath,
    scope: f.scope,
    cwd: f.root,
    env: {},
    shell: '/bin/sh',
    authorize: () => true,
    onDiagnostic: (d) => diagnostics.push(d.code),
  });
  const input: HookInput = {
    ...f.input,
    hook_event_name: 'Notification',
    notification_type: 'status',
    message: 'working',
  };
  const { completion } = runner.notify(f.request, input);
  for (let i = 0; i < 100; i++) {
    if (await readFile(join(f.root, 'pid')).catch(() => null)) break;
    await Bun.sleep(3);
  }
  const pid = Number(await readFile(join(f.root, 'pid'), 'utf8'));
  await f.scope.close();
  await expect(completion).rejects.toMatchObject({ code: 'aborted' });
  expect(() => process.kill(pid, 0)).toThrow();
  await expect(runner.notify(f.request, input).completion).rejects.toMatchObject({ code: 'aborted' });
  expect(diagnostics).toEqual(['aborted']);
});
test('host permission is checked on admission and before decision return; callbacks receive no command secrets', async () => {
  const { createCommandHookRunner } = await import('../src/assets/hook-runner.js');
  const f = await fixture(`console.log('{}')`);
  await f.trust();
  let grants = 0;
  const payloads: unknown[] = [];
  const runner = createCommandHookRunner({
    registryPath: f.registryPath,
    scope: f.scope,
    cwd: f.root,
    env: { TOKEN: 'secret' },
    shell: '/bin/sh',
    authorize: (request) => {
      payloads.push(request);
      return ++grants === 1;
    },
  });
  await expect(runner.run(f.request, f.input)).rejects.toMatchObject({ code: 'unauthorized' });
  expect(grants).toBe(2);
  expect(JSON.stringify(payloads)).not.toContain('secret');
  await expect(runner.run({ ...f.request, installId: f.installed.plugin.path }, f.input)).rejects.toMatchObject({
    code: 'unauthorized',
  });
});
test('input/output limits, bounded concurrency, expired deadline and pre-abort prevent hidden work', async () => {
  const { createCommandHookRunner } = await import('../src/assets/hook-runner.js');
  const f = await fixture(`setTimeout(()=>console.log('{}'),100)`);
  await f.trust();
  const runner = createCommandHookRunner({
    registryPath: f.registryPath,
    scope: f.scope,
    cwd: f.root,
    env: {},
    shell: '/bin/sh',
    authorize: () => true,
    maxInputBytes: 1024,
    maxConcurrent: 1,
  });
  await expect(runner.run(f.request, { ...f.input, tool_input: { x: 'a'.repeat(2000) } })).rejects.toMatchObject({
    code: 'input_limit',
  });
  await expect(runner.run(f.request, f.input, { deadline: Date.now() - 1 })).rejects.toMatchObject({ code: 'timeout' });
  await expect(runner.run(f.request, f.input, { signal: AbortSignal.abort() })).rejects.toMatchObject({
    code: 'aborted',
  });
  const pending = runner.run(f.request, f.input);
  await expect(runner.run(f.request, f.input)).rejects.toMatchObject({ code: 'busy' });
  expect(await pending).toEqual({ action: 'allow' });
});
test('async command accepts only explicit notification execution and rejects late decisions', async () => {
  const { createCommandHookRunner } = await import('../src/assets/hook-runner.js');
  const f = await fixture(`console.log('{"continue":false}')`, 'Notification', { async: true });
  await f.trust();
  const runner = createCommandHookRunner({
    registryPath: f.registryPath,
    scope: f.scope,
    cwd: f.root,
    env: {},
    shell: '/bin/sh',
    authorize: () => true,
  });
  const input: HookInput = {
    ...f.input,
    hook_event_name: 'Notification',
    notification_type: 'status',
    message: 'done',
  };
  await expect(runner.run(f.request, input)).rejects.toMatchObject({ code: 'unsupported' });
  await expect(runner.notify(f.request, input).completion).rejects.toMatchObject({ code: 'protocol' });
});
