import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { SubAgentSessionStore } from '@cortx-ai/runtime';
import App from '../app.js';
import { createTuiHost } from '../tui-host.js';
import { loadDisplayLocale, zhCN } from '../display-locale.js';
import type { TuiSessionAdapter } from '../runtime-session.js';
import { sessionInfo } from './helpers/session-info.js';

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test('keyboard language switch persists across an App restart without sending a prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-display-'));
  const previousConfig = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  const prompts: string[] = [];
  const info = sessionInfo({ id: 'display-session', workingDirectory: root });
  const session = {
    mode: 'remote', agentSessions: new SubAgentSessionStore(),
    getInfo: () => info, subscribe: () => ({ close: async () => {} }),
    prompt: async (value: string) => { prompts.push(value); }, close: async () => {},
  } as unknown as TuiSessionAdapter;
  const host = await createTuiHost({ session });
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, callback) { output += String(chunk); callback(); } });
  Object.assign(stdout, { columns: 120, rows: 40, isTTY: false });
  const options = { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream, stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false };
  let instance = render(<App host={host} />, options);
  try {
    await until(() => output.includes('Start a conversation below.'));
    stdin.write('/');
    await until(() => output.includes('Enter select | Esc close'));
    stdin.write('locale zh-CN');
    await until(() => output.includes('/locale zh-CN_'));
    stdin.write('\r');
    await until(() => output.includes(zhCN['locale.changed']));
    expect(await loadDisplayLocale()).toBe('zh-CN');
    expect(prompts).toEqual([]);
    instance.unmount();
    output = '';
    instance = render(<App host={host} initialDisplayLocale={await loadDisplayLocale()} />, options);
    await until(() => output.includes(zhCN['output.empty']));
    expect(output).toContain(zhCN['status.ready']);
  } finally {
    instance.unmount(); await host.close(); stdin.destroy(); stdout.destroy();
    if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousConfig;
    await rm(root, { recursive: true, force: true });
  }
});
