import { expect, test } from 'bun:test';
import { TuiRegistry } from '../tui-registry.js';
import { commandPlugin } from '../plugins/command-plugin.js';
import type { AgentPluginCatalogEntry } from '@cortx/sdk';

test('CLI/TUI commands invoke shared management APIs with explicit fingerprint confirmation', async () => {
  const calls: unknown[] = [];
  const notices: string[] = [];
  const entry: AgentPluginCatalogEntry = { id: 'ops', name: 'ops', status: 'available', resources: [], diagnostics: [], installedAt: 1 };
  const registry = new TuiRegistry();
  await registry.registerPlugin(commandPlugin({
    exit() {}, clear() {}, getConfig: () => ({}), showNotice: (message) => notices.push(message), showError: (message) => notices.push(`error:${message}`),
    manageAgentPlugin: async (id, change) => { calls.push({ id, change }); return entry; },
    updateAgentPlugin: async (id) => { calls.push({ update: id }); return entry; },
    uninstallAgentPlugin: async (id) => { calls.push({ uninstall: id }); return { id, cleanupPending: true }; },
  }));
  for (const args of ['disable ops', 'enable ops', 'select ops none', 'select ops all', 'select ops ops:agent:inspect', 'trust ops sha256:confirmed', 'revoke ops sha256:confirmed', 'update ops', 'uninstall ops', 'trust ops'])
    await registry.executeCommand('/plugin', args, { abort() {} });
  expect(calls).toEqual([
    { id: 'ops', change: { enabled: false } }, { id: 'ops', change: { enabled: true } },
    { id: 'ops', change: { selection: [] } }, { id: 'ops', change: { selection: null } },
    { id: 'ops', change: { selection: ['ops:agent:inspect'] } },
    { id: 'ops', change: { trust: { fingerprint: 'sha256:confirmed', granted: true } } },
    { id: 'ops', change: { trust: { fingerprint: 'sha256:confirmed', granted: false } } },
    { update: 'ops' }, { uninstall: 'ops' },
  ]);
  expect(notices).toContain('Uninstalled Plugin: ops (cleanup pending)');
  expect(notices.at(-1)).toContain('fingerprint');
});

test('localized command errors retain the original cause and plugin arguments', async () => {
  const { zhCN } = await import('../display-locale.js');
  const errors: string[] = [];
  const calls: string[] = [];
  const registry = new TuiRegistry();
  await registry.registerPlugin(commandPlugin({
    getLocale: () => 'zh-CN',
    installAgentPlugin: async path => { calls.push(path); throw new Error('E123 original'); },
    showError: message => errors.push(message),
  }));
  await registry.executeCommand('/plugin', 'install original-path', { abort() {} });
  expect(calls).toEqual(['original-path']);
  expect(errors).toEqual([zhCN['error.pluginInstallFailed'].replace('{reason}', 'E123 original')]);
  await registry.close();
});
