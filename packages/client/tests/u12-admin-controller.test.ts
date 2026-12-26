import { describe, expect, test } from 'bun:test';
import type {
  PortableAdminActionCatalog,
  PortableAdminCommandResult,
  PortableAdminDiagnostics,
  PortableAdminInventory,
  PortableCommandEnvelope,
  PortableQueryEnvelope,
  PortableAdminScope,
} from '@cortx-ai/sdk';
import { AdminController } from '../src';
import type { PortableTransport } from '../src/transport';

describe('U12 AdminController', () => {
  for (const failure of [false, true]) test(`late command ${failure ? 'failure' : 'success'} cannot overwrite another profile or closed state`, async () => {
    const first = new FakeAdminTransport('profile-1');
    const controller = new AdminController({ transport: first, actor: { principalId: 'human-1', delegationChain: [] } });
    await controller.start();
    const gate = Promise.withResolvers<void>();
    const command = first.command.bind(first);
    first.command = async envelope => { await gate.promise; if (failure) throw new Error('old profile failed'); return command(envelope); };
    const pending = controller.execute('setting.set', { section: 'general', key: 'old', scope: { type: 'global' }, value: 'old' });
    const outcome = pending.then(value => ({ value }), error => ({ error }));
    await controller.switchProfile({ profileId: 'profile-2', canonicalOrigin: 'https://profile-2.test' }, new FakeAdminTransport('profile-2'));
    const current = controller.getSnapshot();
    gate.resolve(); await outcome;
    expect(controller.getSnapshot()).toBe(current);
    expect(current.inventory?.profileId).toBe('profile-2');

    const closeGate = Promise.withResolvers<void>();
    const second = new FakeAdminTransport('profile-3');
    await controller.switchProfile({ profileId: 'profile-3', canonicalOrigin: 'https://profile-3.test' }, second);
    const secondCommand = second.command.bind(second);
    second.command = async envelope => { await closeGate.promise; return secondCommand(envelope); };
    const closing = controller.execute('setting.set', { section: 'general', key: 'closing', scope: { type: 'global' }, value: 'x' });
    await controller.close();
    const closed = controller.getSnapshot();
    closeGate.resolve(); await closing;
    expect(controller.getSnapshot()).toBe(closed);
  });

  test('switching effective scope clears old controls and fences accepted command completion', async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({ transport, actor: { principalId: 'human-1', delegationChain: [] } });
    await controller.start({ type: 'project', projectId: 'project-1' });
    const gate = Promise.withResolvers<void>();
    const command = transport.command.bind(transport);
    transport.command = async envelope => { await gate.promise; return command(envelope); };
    const accepted = controller.execute('setting.set', { section: 'general', key: 'old', scope: { type: 'project', projectId: 'project-1' }, value: 'old' });
    const switching = controller.start({ type: 'project', projectId: 'project-2' });
    expect(controller.getSnapshot()).toMatchObject({ phase: 'loading', inventory: null, catalog: null, diagnostics: null });
    await expect(controller.execute('setting.set', { section: 'general', key: 'bad', value: 'bad' })).rejects.toThrow('inventory');
    await switching;
    const current = controller.getSnapshot();
    gate.resolve(); await accepted;
    expect(controller.getSnapshot()).toBe(current);
    expect(current.inventory?.effectiveScope).toEqual({ type: 'project', projectId: 'project-2' });
  });

  test('a result for another profile is rejected instead of publishing its inventory', async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({ transport, actor: { principalId: 'human-1', delegationChain: [] } });
    await controller.start();
    const other = new FakeAdminTransport('wrong-profile');
    transport.command = other.command.bind(other);
    await expect(controller.execute('setting.set', { section: 'general', key: 'x', value: 'x' })).rejects.toThrow('another profile');
    expect(controller.getSnapshot().inventory?.profileId).toBe('profile-1');
  });
  test('same-scope refresh retains the projection but fences commands until it finishes', async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({ transport, actor: { principalId: 'human', delegationChain: [] } });
    await controller.start();
    const inventory = controller.getSnapshot().inventory;
    const gate = Promise.withResolvers<void>();
    const query = transport.query.bind(transport);
    transport.query = async envelope => { await gate.promise; return query(envelope); };
    const refreshing = controller.refresh();
    try {
      expect(controller.getSnapshot().inventory).toEqual(inventory);
      expect(controller.getSnapshot().phase).toBe('loading');
      await expect(controller.execute('setting.set', { key: 'x', value: 'x' })).rejects.toThrow('loaded');
      expect(transport.commands).toHaveLength(0);
    } finally { gate.resolve(); await refreshing; }
  });
  for (const failure of [false, true]) test(`refresh before an accepted command settles handles late ${failure ? 'failure' : 'success'}`, async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({ transport, actor: { principalId: 'human', delegationChain: [] } });
    await controller.start();
    const gate = Promise.withResolvers<void>();
    const command = transport.command.bind(transport);
    transport.command = async envelope => { await gate.promise; if (failure) throw new Error('command failed'); return command(envelope); };
    const pending = controller.execute('setting.set', { key: 'committed-later', value: 1 }).catch(error => error);
    await controller.refresh();
    const refreshed = controller.getSnapshot();
    gate.resolve(); await pending;
    if (failure) expect(controller.getSnapshot()).toBe(refreshed);
    else expect(controller.getSnapshot().inventory?.settings[0]?.key).toBe('committed-later');
    expect(controller.getSnapshot().phase).toBe('ready');
  });
  test('a committed action remains successful when refreshing its scoped projection fails', async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({ transport, actor: { principalId: 'human', delegationChain: [] } });
    await controller.start({ type: 'project', projectId: 'project-1' });
    const command = transport.command.bind(transport);
    transport.command = async envelope => { transport.scope = { type: 'global' }; return command(envelope); };
    transport.query = async () => { throw new Error('inventory unavailable'); };
    const result = await controller.execute('provider.validate', { id: 'fixture' });
    expect(result.kind).toBe('completed');
    expect(controller.getSnapshot().phase).toBe('failed');
    expect(controller.getSnapshot().error?.message).toBe('inventory unavailable');
    expect(transport.commands).toHaveLength(1);
  });
  for (const failure of [false, true]) test(`a superseded command ${failure ? 'error' : 'result'} cannot overwrite the latest projection`, async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({ transport, actor: { principalId: 'human', delegationChain: [] } });
    await controller.start();
    const gate = Promise.withResolvers<void>();
    const command = transport.command.bind(transport);
    let count = 0;
    transport.command = async envelope => {
      const response = await command(envelope);
      if (++count === 1) { await gate.promise; if (failure) throw new Error('old failure'); }
      return response;
    };
    const old = controller.execute('setting.set', { key: 'old', value: 1 }).catch(error => error);
    await controller.execute('setting.set', { key: 'new', value: 2 });
    const current = controller.getSnapshot();
    gate.resolve(); await old;
    expect(controller.getSnapshot()).toBe(current);
    expect(current.inventory?.settings[0]?.key).toBe('new');
  });

  test('a global command result refreshes the actual selected scope', async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({ transport, actor: { principalId: 'human', delegationChain: [] } });
    const scope = { type: 'project' as const, projectId: 'project-1' };
    await controller.start(scope);
    const command = transport.command.bind(transport);
    transport.command = async envelope => { transport.scope = { type: 'global' }; return command(envelope); };
    await controller.execute('provider.validate', { id: 'provider-1' });
    expect(controller.getSnapshot().inventory?.effectiveScope).toEqual(scope);
    expect(transport.queries.filter(query => query.useCaseId === 'uc.admin.inventory.read')).toHaveLength(2);
  });

  for (const delayed of ['dispose', 'reset'] as const) test(`a superseded profile switch stops after delayed ${delayed}`, async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const initial = new FakeAdminTransport('profile-1');
    const second = new FakeAdminTransport('profile-2');
    const third = new FakeAdminTransport('profile-3');
    const controller = new AdminController({ transport: initial, actor: { principalId: 'human', delegationChain: [] },
      disposeTransport: async value => { if (delayed === 'dispose' && value === initial) { entered.resolve(); await gate.promise; } },
      onProfileReset: async profile => { if (delayed === 'reset' && profile.profileId === 'profile-2') { entered.resolve(); await gate.promise; } },
    });
    await controller.start();
    const old = controller.switchProfile({ profileId: 'profile-2', canonicalOrigin: second.canonicalOrigin }, second);
    await entered.promise;
    await controller.switchProfile({ profileId: 'profile-3', canonicalOrigin: third.canonicalOrigin }, third);
    const current = controller.getSnapshot();
    gate.resolve(); await old;
    expect(controller.getSnapshot()).toBe(current);
    expect(second.queries).toHaveLength(0);
  });
  test('is a remote projection and forwards real typed admin actions without inventing state', async () => {
    const transport = new FakeAdminTransport('profile-1', 'https://cortx.test');
    const controller = new AdminController({
      transport,
      actor: { principalId: 'human-1', delegationChain: [] },
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.test' },
      createCommandId: sequence(),
    });
    expect(controller.getSnapshot()).toMatchObject({ phase: 'idle', inventory: null, catalog: null, diagnostics: null });

    await controller.start({ type: 'project', projectId: 'project-1' });
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      inventory: { profileId: 'profile-1', effectiveScope: { type: 'project', projectId: 'project-1' }, revision: 1 },
      diagnostics: { compatibility: { supported: true } },
    });
    const result = await controller.execute('setting.set', {
      section: 'language', key: 'locale', scope: { type: 'project', projectId: 'project-1' }, value: 'zh-CN',
    });
    expect(result.kind).toBe('completed');
    expect(transport.commands[0]).toMatchObject({
      useCaseId: 'uc.admin.setting.set',
      commandId: 'admin-command-1',
      expected: { kind: 'resource-revision', value: '1' },
    });
    expect(transport.commands[0]?.scopes[0]).toEqual({ type: 'server-profile', id: 'profile-1', revision: '1' });
    expect(controller.getSnapshot()).toMatchObject({ inventory: { revision: 2, settings: [{ key: 'locale', value: 'zh-CN' }] } });
  });

  test('discovers the immutable Server profile before loading first-run administration state', async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({
      transport,
      actor: { principalId: 'human-1', delegationChain: [] },
    });

    expect(controller.getSnapshot()).toMatchObject({ phase: 'idle', profile: null });
    await controller.start({ type: 'global' });

    expect(transport.queries.map((query) => query.useCaseId)).toEqual([
      'uc.admin.profile.read',
      'uc.admin.inventory.read',
      'uc.admin.action-catalog',
      'uc.admin.diagnostics.read',
    ]);
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://profile-1.test' },
      inventory: { profileId: 'profile-1' },
    });
  });

  test('stops and restarts cleanly after StrictMode effect cleanup', async () => {
    const transport = new FakeAdminTransport('profile-1');
    const controller = new AdminController({
      transport,
      actor: { principalId: 'human-1', delegationChain: [] },
    });

    const first = controller.start({ type: 'global' });
    controller.stop();
    await first;
    expect(controller.getSnapshot()).toMatchObject({ phase: 'idle', profile: null });

    await controller.start({ type: 'global' });
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://profile-1.test' },
      inventory: { profileId: 'profile-1' },
    });
  });

  test('reuses command identity after a lost response and profile switching disposes transport and clears projections', async () => {
    const first = new FakeAdminTransport('profile-1', 'https://one.test');
    first.loseNextCommand = true;
    let disposed = 0;
    const resets: string[] = [];
    const controller = new AdminController({
      transport: first,
      actor: { principalId: 'human-1', delegationChain: [] },
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://one.test' },
      createCommandId: sequence(),
      disposeTransport: () => { disposed += 1; },
      onProfileReset: (profile) => resets.push(profile.profileId),
    });
    await controller.start({ type: 'global' });
    await expect(controller.execute('setting.set', { section: 'general', key: 'density', scope: { type: 'global' }, value: 'compact' })).rejects.toThrow('lost response');
    await controller.execute('setting.set', { section: 'general', key: 'density', scope: { type: 'global' }, value: 'compact' });
    expect(first.commands.map((command) => command.commandId)).toEqual(['admin-command-1', 'admin-command-1']);

    const second = new FakeAdminTransport('profile-2', 'https://two.test');
    const switching = controller.switchProfile(
      { profileId: 'profile-2', canonicalOrigin: 'https://two.test' },
      second,
      { type: 'global' },
    );
    expect(controller.getSnapshot()).toMatchObject({ phase: 'loading', inventory: null, catalog: null, diagnostics: null, profile: { profileId: 'profile-2' } });
    await switching;
    expect(disposed).toBe(1);
    expect(resets).toEqual(['profile-2']);
    expect(controller.getSnapshot()).toMatchObject({ phase: 'ready', inventory: { profileId: 'profile-2' } });
  });
});

class FakeAdminTransport implements PortableTransport {
  commands: PortableCommandEnvelope[] = [];
  queries: PortableQueryEnvelope[] = [];
  loseNextCommand = false;
  revision = 1;
  settings: any[] = [];
  scope: PortableAdminScope = { type: 'global' };

  constructor(
    readonly profileId: string,
    readonly canonicalOrigin = `https://${profileId}.test`,
  ) {}

  async query<TOutput>(envelope: PortableQueryEnvelope) {
    this.queries.push(structuredClone(envelope));
    if (envelope.useCaseId === 'uc.admin.profile.read') return {
      ok: true as const,
      value: { schemaVersion: 1, profileId: this.profileId, canonicalOrigin: this.canonicalOrigin } as TOutput,
    };
    if (envelope.useCaseId === 'uc.admin.inventory.read') {
      this.scope = envelope.input.scope as unknown as PortableAdminScope;
      return { ok: true as const, value: this.inventory() as TOutput };
    }
    if (envelope.useCaseId === 'uc.admin.action-catalog') return { ok: true as const, value: catalog() as TOutput };
    if (envelope.useCaseId === 'uc.admin.diagnostics.read') return { ok: true as const, value: diagnostics(this.profileId) as TOutput };
    throw new Error(`unexpected query ${envelope.useCaseId}`);
  }

  async command<TOutput>(envelope: PortableCommandEnvelope) {
    this.commands.push(structuredClone(envelope));
    if (this.loseNextCommand) {
      this.loseNextCommand = false;
      return { ok: false as const, error: { kind: 'error' as const, protocolVersion: 1 as const, code: 'client_transport_error', message: 'lost response', retryable: true } };
    }
    this.revision += 1;
    const input = envelope.input as any;
    this.settings = [{ section: input.section, key: input.key, scope: input.scope, value: input.value, inherited: false, revision: 1 }];
    const result: PortableAdminCommandResult = {
      kind: 'completed', inventory: this.inventory(), resources: [],
      operation: {
        schemaVersion: 1, operationId: `operation-${this.revision}`, kind: envelope.useCaseId,
        revision: 1, state: 'succeeded', owner: { type: 'server-profile', id: this.profileId },
        createdAt: 1, updatedAt: 1, resultArtifacts: [],
      },
    };
    return { ok: true as const, value: result as TOutput };
  }

  subscribe(): never { throw new Error('not used'); }

  inventory(): PortableAdminInventory {
    return {
      schemaVersion: 1, profileId: this.profileId, canonicalOrigin: this.canonicalOrigin, revision: this.revision,
      effectiveScope: this.scope, items: [], settings: this.settings, operations: [],
    };
  }
}

function catalog(): PortableAdminActionCatalog { return { schemaVersion: 1, actions: [], operationKinds: [] }; }
function diagnostics(profileId: string): PortableAdminDiagnostics {
  return { schemaVersion: 1, profileId, generatedAt: 1, compatibility: { protocolVersion: 1, supported: true, message: 'ok' }, diagnostics: [] };
}
function sequence() { let value = 0; return () => `admin-command-${++value}`; }
