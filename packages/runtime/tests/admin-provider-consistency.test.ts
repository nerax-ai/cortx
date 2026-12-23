import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminDomainService, type AdminProviderAdapter } from '../src/admin/service';
import { MemoryAdminRepository } from '../src/admin/repository';
import { EncryptedSecretStore, EphemeralKeyCustodian } from '../src/admin/secret-store';
import { createActor, ACTION_CAPABILITIES } from '../src/actors';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const profile = { profileId: 'profile', canonicalOrigin: 'https://cortx.test' };
const owner = { ...profile, destination: 'https://provider.test/v1' };
const human = createActor({ actorId: 'admin', principalId: 'admin', kind: 'human', authenticated: true,
  capabilities: [ACTION_CAPABILITIES.serverAdmin, ACTION_CAPABILITIES.secretSubmit, ACTION_CAPABILITIES.secretUse] });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'admin-consistency-')); roots.push(root);
  const repository = new MemoryAdminRepository();
  const secrets = new EncryptedSecretStore({ root, namespace: profile.profileId, custodian: new EphemeralKeyCustodian() });
  const live = new Map<string, string>();
  const failures = { put: false, cas: 0, commit: false, remove: false, deleteSecret: false };
  let aborted = 0;
  let probes = 0;
  const put = secrets.put.bind(secrets);
  secrets.put = async (input) => { if (failures.put) throw Error('private persistence failure'); return put(input); };
  const deleteSecret = secrets.delete.bind(secrets);
  secrets.delete = async (...args) => { if (failures.deleteSecret) throw Error('secret deletion failed'); return deleteSecret(...args); };
  const cas = repository.compareAndSwap.bind(repository);
  repository.compareAndSwap = async (revision, next) => {
    if (failures.cas && --failures.cas === 0) return { applied: false, state: await repository.load(profile) };
    return cas(revision, next);
  };
  const adapter: AdminProviderAdapter = {
    async prepare(configuration) {
      probes++;
      if (configuration.options.apiKey === 'bad') throw Error('probe failure');
      return {
        health: { status: 'healthy', models: [{ id: 'model' }] },
        async commit() {
          const state = await repository.load(profile);
          const pending = state.operations.at(-1)!;
          expect(pending.state).toBe('running');
          expect(state.receipts[pending.operationId.slice('admin:'.length)]).toBeUndefined();
          if (failures.commit) throw Error('commit failed');
          live.set(configuration.id, configuration.options.apiKey);
        },
        async abort() { aborted++; },
      };
    },
    async remove(id) { live.delete(id); if (failures.remove) throw Error('cleanup failed'); },
  };
  const service = new AdminDomainService({ profile, repository, secrets, providerAdapter: adapter });
  let sequence = 0;
  const execute = async (action: Parameters<AdminDomainService['execute']>[0]['action'], input: Parameters<AdminDomainService['execute']>[0]['input'], commandId = `command-${++sequence}`) => service.execute({
    commandId, action, input, expectedRevision: (await repository.load(profile)).revision,
  }, human);
  const configure = (credential: string, commandId?: string) => execute('provider.configure', {
    id: 'p', use: '@fixture/provider/main', baseURL: owner.destination, credential, upstreamModel: 'model',
  }, commandId);
  return { service, repository, secrets, live, failures, configure, execute, aborts: () => aborted, probes: () => probes };
}

test('secret write failure aborts the candidate and preserves original live and committed secret', async () => {
  const f = fixture(); await f.configure('old'); f.failures.put = true;
  await expect(f.configure('new', 'failed')).rejects.toThrow();
  expect(f.live.get('p')).toBe('old');
  expect(await f.service.readSecretForUse('provider', 'p', owner)).toBe('old');
  expect(f.aborts()).toBe(1);
  expect((await f.repository.load(profile)).receipts.failed).toBeUndefined();
});

test('configuration updates without a model field preserve the committed upstream model', async () => {
  const f = fixture(); await f.configure('old');
  await f.execute('provider.configure', { id: 'p', use: '@fixture/provider/main', baseURL: owner.destination, name: 'renamed' });
  expect((await f.repository.load(profile)).items.find((item) => item.kind === 'provider')?.effectiveConfiguration.upstreamModel).toBe('model');
});

test('first CAS rejection discards only the staged version, preserving restart credentials', async () => {
  const f = fixture(); await f.configure('old'); f.failures.cas = 1;
  await expect(f.configure('new', 'failed')).rejects.toMatchObject({ code: 'revision_conflict' });
  expect(f.live.get('p')).toBe('old');
  expect(await f.service.readSecretForUse('provider', 'p', owner)).toBe('old');
  await expect(f.secrets.get('provider:p', owner, 2)).rejects.toThrow();
  expect(f.aborts()).toBe(1);
});

test('destination change plus CAS rejection preserves the old exact owner and credential', async () => {
  const f = fixture(); await f.configure('old'); f.failures.cas = 1;
  await expect(f.execute('provider.configure', { id: 'p', use: '@fixture/provider/main', baseURL: 'https://replacement.test/v1', confirmedSecretReuse: true })).rejects.toThrow();
  expect(f.live.get('p')).toBe('old');
  expect(await f.service.readSecretForUse('provider', 'p', owner)).toBe('old');
  await expect(f.service.readSecretForUse('provider', 'p', { ...owner, destination: 'https://replacement.test/v1' })).rejects.toMatchObject({ code: 'profile_mismatch' });
});

for (const failure of ['commit', 'final-cas'] as const) {
  test(`${failure} failure never stores success; durable desired version stays explicit and live is withdrawn`, async () => {
    const f = fixture(); await f.configure('old');
    if (failure === 'commit') f.failures.commit = true;
    else f.failures.cas = 2;
    await expect(f.configure('new', 'failed')).rejects.toThrow();
    const state = await f.repository.load(profile);
    expect(f.live.has('p')).toBe(false);
    expect(state.receipts.failed).toBeUndefined();
    expect(state.operations.find((operation) => operation.operationId === 'admin:failed')?.state).toBe('attention_required');
    expect(await f.service.readSecretForUse('provider', 'p', owner)).toBe('new');
    await expect(f.configure('another', 'failed')).rejects.toThrow('incomplete');
  });
}

test('disable, validate and rotate do not implicitly enable; explicit enable and revoke control live use', async () => {
  const f = fixture(); await f.configure('old');
  await f.execute('capability.disable', { kind: 'provider', id: 'p' });
  expect(f.live.has('p')).toBe(false);
  await expect(f.service.readSecretForUse('provider', 'p', owner)).rejects.toThrow();
  await f.execute('provider.validate', { id: 'p' });
  await f.execute('provider.secret.rotate', { id: 'p', credential: 'rotated' });
  expect(f.live.has('p')).toBe(false);
  expect((await f.repository.load(profile)).items.find((item) => item.kind === 'provider')?.enabled).toBe(false);
  await f.execute('capability.enable', { kind: 'provider', id: 'p' });
  expect(f.live.get('p')).toBe('rotated');
  await f.execute('provider.secret.revoke', { id: 'p' });
  expect(f.live.has('p')).toBe(false);
  await expect(f.service.readSecretForUse('provider', 'p', owner)).rejects.toThrow();
  await expect(f.execute('capability.enable', { kind: 'provider', id: 'p' })).rejects.toThrow();
});

test('removal cleanup failure is fail-closed and does not persist a successful receipt', async () => {
  const f = fixture(); await f.configure('old'); f.failures.remove = true;
  await expect(f.execute('provider.secret.revoke', { id: 'p' }, 'failed')).rejects.toThrow();
  expect(f.live.has('p')).toBe(false);
  await expect(f.service.readSecretForUse('provider', 'p', owner)).rejects.toThrow();
  expect((await f.repository.load(profile)).receipts.failed).toBeUndefined();
  f.failures.remove = false;
  await f.execute('provider.secret.revoke', { id: 'p' });
  await expect(f.secrets.get('provider:p', owner)).rejects.toThrow();
});

test('Provider deletion can retry secret cleanup after its durable inventory item has been removed', async () => {
  const f = fixture(); await f.configure('old'); f.failures.deleteSecret = true;
  await expect(f.execute('capability.delete', { kind: 'provider', id: 'p' }, 'failed-delete')).rejects.toThrow();
  expect(f.live.has('p')).toBe(false);
  const state = await f.repository.load(profile);
  expect(state.items.some((item) => item.kind === 'provider' && item.id === 'p')).toBe(false);
  expect(state.receipts['failed-delete']).toBeUndefined();
  expect(await f.secrets.get('provider:p', owner)).toBe('old');
  f.failures.deleteSecret = false;
  await f.execute('capability.delete', { kind: 'provider', id: 'p' });
  await expect(f.secrets.get('provider:p', owner)).rejects.toThrow();
  expect((await f.repository.load(profile)).operations.some((operation) => operation.state === 'running' || operation.state === 'attention_required')).toBe(false);
  await expect(f.execute('capability.delete', { kind: 'provider', id: 'p' })).rejects.toMatchObject({ code: 'not_found' });
  await expect(f.execute('capability.delete', { kind: 'provider', id: 'unknown' })).rejects.toMatchObject({ code: 'not_found' });
});

test('agent validation and enabling only propose a human-approved external probe', async () => {
  const f = fixture(); await f.configure('old');
  await f.execute('capability.disable', { kind: 'provider', id: 'p' });
  const agent = createActor({ actorId: 'agent', principalId: 'agent', kind: 'agent', authenticated: true, capabilities: [ACTION_CAPABILITIES.permissionManage] });
  const before = f.probes();
  for (const action of ['provider.validate', 'capability.enable'] as const) {
    const result = await f.service.execute({ commandId: `agent-${action}`, action, input: { kind: 'provider', id: 'p' },
      expectedRevision: (await f.repository.load(profile)).revision }, agent);
    expect(result.kind).toBe('proposal');
    expect(f.probes()).toBe(before);
    expect(f.live.has('p')).toBe(false);
  }
  const reader = createActor({ actorId: 'reader', principalId: 'reader', kind: 'human', authenticated: true, capabilities: [] });
  await expect(f.service.execute({ commandId: 'reader-probe', action: 'provider.validate', input: { id: 'p' },
    expectedRevision: (await f.repository.load(profile)).revision }, reader)).rejects.toMatchObject({ code: 'forbidden' });
  expect(f.probes()).toBe(before);
  await expect(f.service.execute({ commandId: 'reader-reconfigure', action: 'provider.configure',
    input: { id: 'p', use: '@fixture/provider/main', baseURL: owner.destination },
    expectedRevision: (await f.repository.load(profile)).revision }, reader)).rejects.toMatchObject({ code: 'forbidden' });
  expect(f.probes()).toBe(before);
  await f.execute('provider.validate', { id: 'p' });
  expect(f.probes()).toBe(before + 1);
});

test('profile cleanup attempts all Providers, remains disabled after failure, and can be retried', async () => {
  const f = fixture(); await f.configure('old');
  await f.execute('provider.configure', { id: 'q', use: '@fixture/provider/main', baseURL: owner.destination, credential: 'second', upstreamModel: 'model' });
  f.failures.remove = true;
  await expect(f.service.deleteProfile(human)).rejects.toThrow();
  expect(f.live.size).toBe(0);
  expect((await f.repository.load(profile)).items.every((item) => !item.enabled)).toBe(true);
  f.failures.remove = false;
  await f.service.deleteProfile(human);
  expect((await f.repository.load(profile)).items).toEqual([]);
  await expect(f.secrets.get('provider:p', owner)).rejects.toThrow();
  await expect(f.secrets.get('provider:q', owner)).rejects.toThrow();
});
