import { expect, test } from 'bun:test';
import { CortxApiClient } from '../src/session/api-client';
import { SessionController } from '../src/session/controller';
import { FetchSseTransport } from '../src/session/sse-transport';
import type { WebAgentInfo, WebAgentPluginInfo, WebModelInfo } from '../src/session/contracts';

test('asset refresh includes model and tool catalogs, not only Plugin and Agent lists', async () => {
  const calls: string[] = [];
  class Api extends CortxApiClient {
    override async listModels() { calls.push('models'); return [{ id: 'current', name: 'Current' }]; }
    override async listToolProfiles() { calls.push('tools'); return []; }
    override async listAgents() { calls.push('agents'); return []; }
    override async listAgentPlugins() { calls.push('plugins'); return []; }
  }
  const controller = new SessionController({ api: new Api() });
  try {
    await controller.refreshAssets();
    expect(calls.sort()).toEqual(['agents', 'models', 'plugins', 'tools']);
    expect(controller.getSnapshot().models).toEqual([{ id: 'current', name: 'Current' }]);
  } finally { controller.close(); }
});

for (const close of [false, true]) test(`late asset refresh cannot overwrite ${close ? 'a closed controller' : 'a newer inventory'}`, async () => {
  const older = Promise.withResolvers<WebAgentInfo[]>();
  let calls = 0;
  class Api extends CortxApiClient {
    override async listModels(): Promise<WebModelInfo[]> { return []; }
    override async listToolProfiles() { return []; }
    override async listAgentPlugins(): Promise<WebAgentPluginInfo[]> { return []; }
    override async listAgents(): Promise<WebAgentInfo[]> {
      return ++calls === 1 ? older.promise : [{ plugin: 'current', id: 'current', name: 'current' }];
    }
  }
  const controller = new SessionController({ api: new Api() });
  try {
    const stale = controller.refreshAssets();
    await controller.refreshAssets();
    if (close) controller.close();
    const current = controller.getSnapshot();
    older.resolve([{ plugin: 'old', id: 'old', name: 'old' }]);
    await stale;
    expect(controller.getSnapshot()).toBe(current);
  } finally { older.resolve([]); controller.close(); }
});

test('startup still initializes Sessions without replacing a newer asset refresh', async () => {
  const startup = Promise.withResolvers<WebAgentInfo[]>();
  let calls = 0;
  class Api extends CortxApiClient {
    override async listSessions() { return []; }
    override async getSessionBaseline() { return { sessions: [], cursor: 'assets', runtimeIncarnation: 'assets' }; }
    override async listModels() { return []; }
    override async listToolProfiles() { return []; }
    override async listAgentPlugins() { return []; }
    override async listAgents() {
      return ++calls === 1 ? startup.promise : [{ plugin: 'current', id: 'current', name: 'current' }];
    }
  }
  class Transport extends FetchSseTransport { override connect() { return { close() {}, done: Promise.resolve() }; } }
  const controller = new SessionController({ api: new Api(), transport: new Transport(), createInitialSession: false });
  try {
    const started = controller.start();
    await controller.refreshAssets();
    startup.resolve([{ plugin: 'old', id: 'old', name: 'old' }]);
    await started;
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().agents[0]?.id).toBe('current');
  } finally { startup.resolve([]); controller.close(); }
});

test('a partial refresh preserves only failed catalogs and close rejects new reads', async () => {
  let failed = false;
  let calls = 0;
  class Api extends CortxApiClient {
    override async listModels() { calls++; return [{ id: failed ? 'partial' : 'current', name: 'Model' }]; }
    override async listToolProfiles() { return []; }
    override async listAgentPlugins() { return []; }
    override async listAgents() {
      if (failed) throw new Error('inventory unavailable');
      return [{ plugin: 'current', id: 'current', name: 'current' }];
    }
  }
  const controller = new SessionController({ api: new Api() });
  try {
    await controller.refreshAssets();
    const previous = controller.getSnapshot();
    failed = true;
    await expect(controller.refreshAssets()).rejects.toThrow('inventory unavailable');
    expect(controller.getSnapshot().agents).toEqual(previous.agents);
    expect(controller.getSnapshot().models[0]?.id).toBe('partial');
    controller.close();
    await expect(controller.refreshAssets()).rejects.toThrow('closed');
    expect(calls).toBe(2);
  } finally { controller.close(); }
});

test('a model outage cannot hide a successfully refreshed Plugin inventory', async () => {
  let outage = false;
  class Api extends CortxApiClient {
    override async listModels() { if (outage) throw new Error('model service unavailable'); return [{ id: 'model', name: 'Model' }]; }
    override async listToolProfiles() { return []; }
    override async listAgentPlugins(): Promise<WebAgentPluginInfo[]> {
      return [{ id: 'plugin', name: 'Plugin', enabled: !outage, installedAt: 1, status: 'available', resources: [], diagnostics: [] }];
    }
    override async listAgents(): Promise<WebAgentInfo[]> { return [{ plugin: outage ? 'updated' : 'old', id: 'agent', name: 'Agent' }]; }
  }
  const controller = new SessionController({ api: new Api() });
  try {
    await controller.refreshAssets();
    outage = true;
    await expect(controller.refreshAssets()).rejects.toThrow('model service unavailable');
    expect(controller.getSnapshot().agents[0]?.plugin).toBe('updated');
    expect(controller.getSnapshot().plugins[0]?.enabled).toBe(false);
    expect(controller.getSnapshot().models[0]?.id).toBe('model');
  } finally { controller.close(); }
});
