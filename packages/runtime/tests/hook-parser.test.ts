import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveAgentPlugin } from '../src/assets/agent-plugin.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function put(root: string, path: string, value: unknown) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), JSON.stringify(value));
}
const hooks = (command: string) => ({ Stop: [{ hooks: [{ type: 'command', command }] }] });
async function fixture(format: 'codex' | 'claude', override?: unknown) {
  const root = await mkdtemp(join(tmpdir(), 'cortx-hooks-'));
  roots.push(root);
  await put(root, `.${format}-plugin/plugin.json`, {
    name: 'hooks',
    ...(override === undefined ? {} : { hooks: override }),
  });
  await put(root, 'hooks/hooks.json', { hooks: hooks('default') });
  await put(root, 'custom.json', { hooks: hooks('custom') });
  return root;
}
test('Codex explicit hooks override default, including empty arrays', async () => {
  for (const override of ['./custom.json', []]) {
    const plugin = await resolveAgentPlugin(await fixture('codex', override));
    expect(plugin.resources.filter((r) => r.kind === 'hook').map((r) => r.declaration.command)).toEqual(
      override.length ? ['custom'] : [],
    );
  }
});
test('Claude event-map inline hooks merge with defaults; duplicate file references execute once', async () => {
  const plugin = await resolveAgentPlugin(
    await fixture('claude', [hooks('inline'), './hooks/hooks.json', './custom.json', './custom.json']),
  );
  expect(
    plugin.resources
      .filter((r) => r.kind === 'hook')
      .sort((a, b) => a.order - b.order)
      .map((r) => r.declaration.command),
  ).toEqual(['default', 'inline', 'custom']);
});
test('unsupported control fields, events, types and async decisions remain visibly non-executable', async () => {
  const root = await fixture('codex', {
    hooks: {
      PreToolUse: [{ if: 'hidden', hooks: [{ type: 'command', command: 'secret', once: true }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'secret', async: true }] }],
      Unknown: [{ hooks: [{ type: 'http', url: 'https://secret.invalid' }] }],
    },
  });
  const plugin = await resolveAgentPlugin(root);
  expect(plugin.resources.every((r) => r.kind === 'hook' && r.executable === false)).toBe(true);
  expect(plugin.diagnostics.some((d) => d.code === 'unsupported_hook_control')).toBe(true);
  expect(JSON.stringify(plugin.diagnostics)).not.toContain('secret');
});
