import { afterEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AdminDomainService,
  EncryptedSecretStore,
  EphemeralKeyCustodian,
  MemoryAdminRepository,
} from '@cortx-ai/runtime';
import { createAuthMiddleware } from '../src/auth';
import { mountAdminRoutes } from '../src/routes/admin-routes';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('U12 admin HTTP routes', () => {
  test('grants the default root administrator the human-only Provider onboarding authority', async () => {
    const { app } = fixture();
    const response = await request(app, 'root-key', '/admin/commands', {
      method: 'POST',
      body: JSON.stringify({
        commandId: 'root-provider-onboarding', expectedRevision: 1, action: 'provider.configure',
        input: {
          id: 'root-provider', use: '@synax-ai/provider-openai-responses/openai-responses',
          baseURL: 'https://api.openai.com/v1', credential: 'root-private-secret',
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toContain('root-private-secret');
  });

  test('projects redacted inventory and replays the same durable command receipt', async () => {
    const { app } = fixture();
    const command = {
      commandId: 'provider-onboarding', expectedRevision: 1, action: 'provider.configure',
      input: {
        id: 'openai-primary', use: '@synax-ai/provider-openai-responses/openai-responses',
        baseURL: 'https://api.openai.com/v1', credential: 'route-private-secret',
      },
    };
    const first = await request(app, 'human-key', '/admin/commands', { method: 'POST', body: JSON.stringify(command) });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as any;
    expect(firstBody.result).toMatchObject({ kind: 'completed', inventory: { revision: 3 } });
    expect(firstBody.result.inventory.items.some((item: any) => item.kind === 'provider')).toBe(true);
    expect(JSON.stringify(firstBody)).not.toContain('route-private-secret');

    const replay = await request(app, 'human-key', '/admin/commands', { method: 'POST', body: JSON.stringify(command) });
    expect((await replay.json() as any).result.operation.operationId).toBe(firstBody.result.operation.operationId);
    const inventory = await request(app, 'human-key', '/admin/inventory?scope=global');
    expect(await inventory.json()).toMatchObject({ inventory: { profileId: 'profile-1', revision: 3 } });
  });

  test('keeps credential entry human-only and returns typed stale-revision and diagnostics errors', async () => {
    const { app } = fixture();
    const denied = await request(app, 'agent-key', '/admin/commands', {
      method: 'POST',
      body: JSON.stringify({
        commandId: 'agent-secret', expectedRevision: 1, action: 'provider.configure',
        input: {
          id: 'openai-primary', use: '@synax-ai/provider-openai-responses/openai-responses',
          baseURL: 'https://api.openai.com/v1', credential: 'must-not-be-accepted',
        },
      }),
    });
    expect(denied.status).toBe(403);
    expect(JSON.stringify(await denied.json())).not.toContain('must-not-be-accepted');

    const stale = await request(app, 'human-key', '/admin/commands', {
      method: 'POST',
      body: JSON.stringify({ commandId: 'stale-setting', expectedRevision: 99, action: 'setting.set', input: { section: 'language', key: 'locale', scope: { type: 'global' }, value: 'en-US' } }),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'revision_conflict', retryable: true } });

    const diagnostics = await request(app, 'human-key', '/admin/diagnostics');
    expect(await diagnostics.json()).toMatchObject({ diagnostics: { compatibility: { supported: true }, diagnostics: [{ id: 'secret-custodian-ephemeral' }] } });
    const actions = await request(app, 'agent-key', '/admin/actions');
    const actionBody = await actions.json() as any;
    expect(actionBody.catalog.actions.some((action: any) => action.useCaseId === 'uc.admin.inventory.read')).toBe(true);
    expect(actionBody.catalog.actions).toContainEqual(expect.objectContaining({
      useCaseId: 'uc.admin.profile.delete', agentClass: 'human-only', approval: 'authenticated-human', effect: 'destructive',
    }));
  });

  test('authenticates profile reads and restricts profile deletion to a human administrator', async () => {
    const { app } = fixture();

    const unauthenticated = await app.request('/admin/profile');
    expect(unauthenticated.status).toBe(401);

    const profile = await request(app, 'human-key', '/admin/profile');
    expect(profile.status).toBe(200);
    expect(await profile.json()).toMatchObject({
      profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.test' },
    });

    const agentDeletion = await request(app, 'agent-key', '/admin/profile', { method: 'DELETE' });
    expect(agentDeletion.status).toBe(403);
    expect(await agentDeletion.json()).toMatchObject({ error: { code: 'forbidden' } });

    const humanDeletion = await request(app, 'human-key', '/admin/profile', { method: 'DELETE' });
    expect(humanDeletion.status).toBe(200);
    expect(await humanDeletion.json()).toEqual({ deleted: true });
  });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cortx-u12-server-'));
  roots.push(root);
  const service = new AdminDomainService({
    profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.test' },
    repository: new MemoryAdminRepository(),
    secrets: new EncryptedSecretStore({ root, namespace: 'profile-1', custodian: new EphemeralKeyCustodian() }),
    providerAdapter: adminProviderFixture(async () => ({ status: 'healthy', checkedAt: 1, models: [{ id: 'gpt-fixture' }] })),
    now: () => 1,
    createId: sequence(),
  });
  const app = new Hono();
  app.use('*', createAuthMiddleware({
    apiKey: 'root-key',
    apiKeys: [
      { id: 'human', key: 'human-key', admin: true, actionCapabilities: ['server.admin', 'secret.submit', 'permission.manage'] },
      { id: 'agent', key: 'agent-key', actorKind: 'agent', actionCapabilities: ['permission.manage'] },
    ],
  }));
  mountAdminRoutes(app, { service });
  return { app, service };
}

function request(app: Hono, key: string, path: string, init: RequestInit = {}) {
  return app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', ...Object.fromEntries(new Headers(init.headers)) },
  });
}

function sequence() {
  let value = 0;
  return () => `admin-operation-${++value}`;
}
import { adminProviderFixture } from '../../../tests/fixtures/admin-provider';
