import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EncryptedSecretStore, EphemeralKeyCustodian } from '../src/admin/secret-store';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test('staged secret versions preserve the committed version and exact destination until retirement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'admin-secret-versions-')); roots.push(root);
  const store = new EncryptedSecretStore({ root, namespace: 'profile', custodian: new EphemeralKeyCustodian() });
  const owner = { profileId: 'profile', canonicalOrigin: 'https://cortx.test', destination: 'https://original.test/v1' };
  const input = { secretId: 'provider:p', capabilityKind: 'provider', capabilityId: 'p', owner };
  const old = await store.put({ ...input, plaintext: 'old' });
  const nextOwner = { ...owner, destination: 'https://new.test/v1' };
  const candidate = await store.put({ ...input, owner: nextOwner, plaintext: 'candidate' });
  expect(await store.get(input.secretId, owner, old.version)).toBe('old');
  await expect(store.put({ ...input, owner: { ...owner, canonicalOrigin: 'https://other.test' }, plaintext: 'wrong' })).rejects.toMatchObject({ code: 'profile_mismatch' });
  await expect(store.get(input.secretId, owner, candidate.version)).rejects.toMatchObject({ code: 'profile_mismatch' });
  await store.delete(input.secretId, owner, candidate.version);
  expect(await store.get(input.secretId, owner, old.version)).toBe('old');
  const replacement = await store.put({ ...input, plaintext: 'replacement' });
  expect(replacement.version).toBeGreaterThan(candidate.version);
  await store.retainVersion(input.secretId, owner, replacement.version);
  await expect(store.get(input.secretId, owner, old.version)).rejects.toMatchObject({ code: 'secret_not_found' });
  expect(await store.get(input.secretId, owner, replacement.version)).toBe('replacement');
  await store.delete(input.secretId, owner);
  await expect(store.get(input.secretId, owner, replacement.version)).rejects.toMatchObject({ code: 'secret_not_found' });
  const restored = await store.put({ ...input, plaintext: 'restored' });
  expect(restored.version).toBeGreaterThan(replacement.version);
  await expect(store.get(input.secretId, owner, replacement.version)).rejects.toThrow();
});

test('schema 1 ciphertext remains decryptable with its exact version and upgrades on mutation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'admin-secret-migration-')); roots.push(root);
  const custodian = new EphemeralKeyCustodian();
  const store = new EncryptedSecretStore({ root, namespace: 'profile', custodian });
  const owner = { profileId: 'profile', canonicalOrigin: 'https://cortx.test', destination: 'https://provider.test/v1' };
  await store.put({ secretId: 'provider:p', capabilityKind: 'provider', capabilityId: 'p', owner, plaintext: 'old' });
  const path = join(root, 'profile', 'secrets.json');
  const document = JSON.parse(readFileSync(path, 'utf8'));
  const record = document.secrets['provider:p'].records['1'];
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, namespace: 'profile', secrets: { 'provider:p': record } }));
  const reopened = new EncryptedSecretStore({ root, namespace: 'profile', custodian });
  expect(await reopened.get('provider:p', owner, 1)).toBe('old');
  const next = await reopened.put({ secretId: 'provider:p', capabilityKind: 'provider', capabilityId: 'p', owner, plaintext: 'new' });
  expect(next.version).toBe(2);
  expect(await reopened.get('provider:p', owner, 1)).toBe('old');
  expect(JSON.parse(readFileSync(path, 'utf8')).schemaVersion).toBe(2);
  expect(readFileSync(path, 'utf8')).not.toContain('"old"');
});
