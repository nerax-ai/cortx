import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { isNodeError, writeAtomicJson } from '../durable/files.js';
import { AdminDomainError } from './errors.js';

const SECRET_STORE_SCHEMA_VERSION = 2 as const;
const KEY_BYTES = 32;
const IV_BYTES = 12;

export interface SecretOwner {
  profileId: string;
  canonicalOrigin: string;
  destination: string;
}

export interface SecretMetadata extends SecretOwner {
  secretId: string;
  capabilityKind: string;
  capabilityId: string;
  version: number;
  updatedAt: number;
}

export interface AdminSecretStore {
  put(input: {
    secretId: string;
    capabilityKind: string;
    capabilityId: string;
    owner: SecretOwner;
    plaintext: string;
    now?: number;
  }): Promise<SecretMetadata>;
  get(secretId: string, owner: SecretOwner, version?: number): Promise<string>;
  metadata(secretId: string): Promise<SecretMetadata | undefined>;
  delete(secretId: string, owner: Pick<SecretOwner, 'profileId' | 'canonicalOrigin'>, version?: number): Promise<boolean>;
  retainVersion(secretId: string, owner: SecretOwner, version: number): Promise<void>;
  deleteNamespace(owner: Pick<SecretOwner, 'profileId' | 'canonicalOrigin'>): Promise<void>;
  diagnostics(): { custodian: string; ephemeral: boolean; exportable: false };
}

export interface KeyCustodian {
  readonly supported: boolean;
  readonly description: string;
  readonly ephemeral: boolean;
  getOrCreateKey(namespace: string): Promise<Uint8Array>;
  deleteKey(namespace: string): Promise<void>;
}

export class EphemeralKeyCustodian implements KeyCustodian {
  readonly supported = true;
  readonly description = 'ephemeral loopback development key';
  readonly ephemeral = true;
  readonly #keys = new Map<string, Uint8Array>();

  async getOrCreateKey(namespace: string): Promise<Uint8Array> {
    const existing = this.#keys.get(namespace);
    if (existing) return new Uint8Array(existing);
    const key = randomBytes(KEY_BYTES);
    this.#keys.set(namespace, key);
    return new Uint8Array(key);
  }

  async deleteKey(namespace: string): Promise<void> {
    const key = this.#keys.get(namespace);
    key?.fill(0);
    this.#keys.delete(namespace);
  }
}

export class UnsupportedKeyCustodian implements KeyCustodian {
  readonly supported = false;
  readonly ephemeral = false;

  constructor(readonly description = 'unsupported OS key custodian') {}

  async getOrCreateKey(): Promise<Uint8Array> {
    throw unavailable(this.description);
  }

  async deleteKey(): Promise<void> {}
}

interface EncryptedSecretRecord extends SecretMetadata {
  ciphertext: string;
  iv: string;
  authTag: string;
  wrappedDek: string;
  wrapIv: string;
  wrapAuthTag: string;
}

interface EncryptedSecretDocument {
  schemaVersion: typeof SECRET_STORE_SCHEMA_VERSION;
  namespace: string;
  secrets: Record<string, { lastVersion: number; records: Record<string, EncryptedSecretRecord> }>;
}

export class EncryptedSecretStore implements AdminSecretStore {
  readonly #path: string;
  readonly #namespace: string;
  readonly #custodian: KeyCustodian;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: { root: string; namespace: string; custodian: KeyCustodian }) {
    if (!options.custodian.supported) throw unavailable(options.custodian.description);
    this.#namespace = identifier(options.namespace, 'namespace');
    this.#path = join(resolve(options.root), encodeURIComponent(this.#namespace), 'secrets.json');
    this.#custodian = options.custodian;
  }

  diagnostics(): { custodian: string; ephemeral: boolean; exportable: false } {
    return { custodian: this.#custodian.description, ephemeral: this.#custodian.ephemeral, exportable: false };
  }

  async put(input: {
    secretId: string;
    capabilityKind: string;
    capabilityId: string;
    owner: SecretOwner;
    plaintext: string;
    now?: number;
  }): Promise<SecretMetadata> {
    const plaintext = input.plaintext.trim();
    if (!plaintext) throw new AdminDomainError('invalid_request', 'Credential must be non-empty');
    return this.#mutate(async (document) => {
      assertOwner(input.owner, this.#namespace);
      const secretId = identifier(input.secretId, 'secretId');
      const previous = document.secrets[secretId];
      if (previous && Object.values(previous.records).some((record) => record.profileId !== input.owner.profileId
        || record.canonicalOrigin !== canonicalOrigin(input.owner.canonicalOrigin))) {
        throw new AdminDomainError('profile_mismatch', 'Credential series belongs to another profile or Server origin');
      }
      const metadata: SecretMetadata = {
        secretId,
        capabilityKind: identifier(input.capabilityKind, 'capabilityKind'),
        capabilityId: identifier(input.capabilityId, 'capabilityId'),
        profileId: input.owner.profileId,
        canonicalOrigin: canonicalOrigin(input.owner.canonicalOrigin),
        destination: canonicalDestination(input.owner.destination),
        version: (previous?.lastVersion ?? 0) + 1,
        updatedAt: input.now ?? Date.now(),
      };
      const kek = await this.#key();
      const dek = randomBytes(KEY_BYTES);
      try {
        const encrypted = encrypt(Buffer.from(plaintext, 'utf8'), dek, associatedData(metadata));
        const wrapped = encrypt(dek, kek, associatedData({ ...metadata, purpose: 'dek-wrap' }));
        const record: EncryptedSecretRecord = {
          ...metadata,
          ciphertext: encrypted.ciphertext.toString('base64'),
          iv: encrypted.iv.toString('base64'),
          authTag: encrypted.authTag.toString('base64'),
          wrappedDek: wrapped.ciphertext.toString('base64'),
          wrapIv: wrapped.iv.toString('base64'),
          wrapAuthTag: wrapped.authTag.toString('base64'),
        };
        document.secrets[secretId] = {
          lastVersion: metadata.version,
          records: { ...previous?.records, [metadata.version]: record },
        };
      } finally {
        dek.fill(0);
        kek.fill(0);
      }
      return structuredClone(metadata);
    });
  }

  async get(secretId: string, owner: SecretOwner, version?: number): Promise<string> {
    assertOwner(owner, this.#namespace);
    const record = secretRecord((await this.#read()).secrets[identifier(secretId, 'secretId')], version);
    if (!record) throw new AdminDomainError('secret_not_found', 'Credential is not configured');
    assertExactOwner(record, owner);
    const kek = await this.#key();
    let dek: Buffer | undefined;
    try {
      dek = decrypt({
        ciphertext: Buffer.from(record.wrappedDek, 'base64'),
        iv: Buffer.from(record.wrapIv, 'base64'),
        authTag: Buffer.from(record.wrapAuthTag, 'base64'),
      }, kek, associatedData({ ...metadataOf(record), purpose: 'dek-wrap' }));
      return decrypt({
        ciphertext: Buffer.from(record.ciphertext, 'base64'),
        iv: Buffer.from(record.iv, 'base64'),
        authTag: Buffer.from(record.authTag, 'base64'),
      }, dek, associatedData(metadataOf(record))).toString('utf8');
    } catch (error) {
      if (error instanceof AdminDomainError) throw error;
      throw new AdminDomainError('secret_not_found', 'Credential could not be decrypted for this exact owner');
    } finally {
      dek?.fill(0);
      kek.fill(0);
    }
  }

  async metadata(secretId: string): Promise<SecretMetadata | undefined> {
    const record = secretRecord((await this.#read()).secrets[identifier(secretId, 'secretId')]);
    return record ? metadataOf(record) : undefined;
  }

  async delete(secretId: string, owner: Pick<SecretOwner, 'profileId' | 'canonicalOrigin'>, version?: number): Promise<boolean> {
    return this.#mutate(async (document) => {
      assertOwner({ ...owner, destination: owner.canonicalOrigin }, this.#namespace);
      const id = identifier(secretId, 'secretId');
      const series = document.secrets[id];
      const record = secretRecord(series, version);
      if (!record) return false;
      if (record.profileId !== owner.profileId || record.canonicalOrigin !== canonicalOrigin(owner.canonicalOrigin)) {
        throw new AdminDomainError('profile_mismatch', 'Credential owner does not match the active Server profile');
      }
      if (version === undefined) series!.records = {};
      else delete series!.records[version];
      return true;
    });
  }

  async retainVersion(secretId: string, owner: SecretOwner, version: number): Promise<void> {
    await this.#mutate(async (document) => {
      assertOwner(owner, this.#namespace);
      const series = document.secrets[identifier(secretId, 'secretId')];
      const record = secretRecord(series, version);
      if (!record) throw new AdminDomainError('secret_not_found', 'Committed credential version is unavailable');
      assertExactOwner(record, owner);
      series!.records = { [version]: record };
    });
  }

  async deleteNamespace(owner: Pick<SecretOwner, 'profileId' | 'canonicalOrigin'>): Promise<void> {
    assertOwner({ ...owner, destination: owner.canonicalOrigin }, this.#namespace);
    const document = await this.#read();
    for (const record of Object.values(document.secrets).flatMap((series) => Object.values(series.records))) {
      if (record.profileId !== owner.profileId || record.canonicalOrigin !== canonicalOrigin(owner.canonicalOrigin)) {
        throw new AdminDomainError('profile_mismatch', 'Secret namespace contains a different profile owner');
      }
    }
    await rm(this.#path, { force: true });
    await this.#custodian.deleteKey(this.#namespace);
  }

  async #key(): Promise<Buffer> {
    const key = Buffer.from(await this.#custodian.getOrCreateKey(this.#namespace));
    if (key.byteLength !== KEY_BYTES) {
      key.fill(0);
      throw unavailable('OS custodian returned an invalid key');
    }
    return key;
  }

  async #read(): Promise<EncryptedSecretDocument> {
    try {
      const parsed = JSON.parse(await readFile(this.#path, 'utf8'));
      // Existing single-value records already carry authenticated version metadata.
      // Wrap them without re-encrypting or changing that metadata.
      const document: EncryptedSecretDocument = parsed.schemaVersion === 1 ? {
        ...parsed, schemaVersion: SECRET_STORE_SCHEMA_VERSION,
        secrets: Object.fromEntries(Object.entries(parsed.secrets as Record<string, EncryptedSecretRecord>)
          .map(([id, record]) => [id, { lastVersion: record.version, records: { [record.version]: record } }])),
      } : parsed;
      if (document.schemaVersion !== SECRET_STORE_SCHEMA_VERSION || document.namespace !== this.#namespace) {
        throw new AdminDomainError('validation_failed', 'Unsupported encrypted secret store document');
      }
      return document;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return { schemaVersion: SECRET_STORE_SCHEMA_VERSION, namespace: this.#namespace, secrets: {} };
      }
      throw error;
    }
  }

  async #mutate<T>(mutator: (document: EncryptedSecretDocument) => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release = () => {};
    this.#tail = new Promise<void>((resolveTail) => { release = resolveTail; });
    await previous;
    try {
      const document = await this.#read();
      const result = await mutator(document);
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      await writeAtomicJson(this.#path, document);
      return result;
    } finally {
      release();
    }
  }
}

export function createProductionSecretStore(options: {
  root: string;
  namespace: string;
  host: string;
  allowEphemeralLoopback?: boolean;
  custodian?: KeyCustodian;
}): EncryptedSecretStore {
  let custodian = options.custodian ?? platformKeyCustodian();
  if (!custodian.supported) {
    if (options.allowEphemeralLoopback === true && isLoopbackHost(options.host)) {
      custodian = new EphemeralKeyCustodian();
    } else {
      throw unavailable(`${custodian.description}; production startup requires a supported OS key custodian`);
    }
  }
  return new EncryptedSecretStore({ root: options.root, namespace: options.namespace, custodian });
}

function platformKeyCustodian(): KeyCustodian {
  if (process.platform === 'darwin') {
    return existsSync('/usr/bin/security')
      ? new CommandKeyCustodian('macOS Keychain', '/usr/bin/security', 'macos')
      : new UnsupportedKeyCustodian('macOS Keychain command is unavailable');
  }
  if (process.platform === 'linux') {
    const executable = ['/usr/bin/secret-tool', '/usr/local/bin/secret-tool'].find(existsSync);
    return executable
      ? new CommandKeyCustodian('Linux Secret Service', executable, 'linux')
      : new UnsupportedKeyCustodian('Linux Secret Service secret-tool is unavailable');
  }
  if (process.platform === 'win32') {
    return new WindowsDpapiKeyCustodian();
  }
  return new UnsupportedKeyCustodian(`No supported key custodian for ${process.platform}`);
}

class CommandKeyCustodian implements KeyCustodian {
  readonly supported = true;
  readonly ephemeral = false;
  readonly #executable: string;
  readonly #kind: 'macos' | 'linux';

  constructor(
    readonly description: string,
    executable: string,
    kind: 'macos' | 'linux',
  ) {
    this.#executable = executable;
    this.#kind = kind;
  }

  async getOrCreateKey(namespace: string): Promise<Uint8Array> {
    const account = `cortx:${namespace}`;
    const found = this.#kind === 'macos'
      ? await run(this.#executable, ['find-generic-password', '-w', '-s', 'dev.cortx.admin-secrets', '-a', account], undefined, true)
      : await run(this.#executable, ['lookup', 'application', 'cortx', 'namespace', namespace], undefined, true);
    if (found.ok && found.stdout.trim()) return decodeKey(found.stdout.trim(), this.description);
    const key = randomBytes(KEY_BYTES);
    const encoded = key.toString('base64');
    const stored = this.#kind === 'macos'
      ? await run(this.#executable, ['add-generic-password', '-U', '-s', 'dev.cortx.admin-secrets', '-a', account, '-w', encoded])
      : await run(this.#executable, ['store', '--label', 'Cortx administration key', 'application', 'cortx', 'namespace', namespace], `${encoded}\n`);
    key.fill(0);
    if (!stored.ok) throw unavailable(`${this.description} could not store the application encryption key`);
    return decodeKey(encoded, this.description);
  }

  async deleteKey(namespace: string): Promise<void> {
    if (this.#kind === 'macos') {
      await run(this.#executable, ['delete-generic-password', '-s', 'dev.cortx.admin-secrets', '-a', `cortx:${namespace}`], undefined, true);
    } else {
      await run(this.#executable, ['clear', 'application', 'cortx', 'namespace', namespace], undefined, true);
    }
  }
}

class WindowsDpapiKeyCustodian implements KeyCustodian {
  readonly supported = true;
  readonly ephemeral = false;
  readonly description = 'Windows DPAPI';

  async getOrCreateKey(namespace: string): Promise<Uint8Array> {
    const path = windowsCredentialPath(namespace);
    const script = [
      '$path=$args[0];',
      'Add-Type -AssemblyName System.Security;',
      'if (Test-Path -LiteralPath $path) {',
      '  $blob=[IO.File]::ReadAllBytes($path);',
      '  $plain=[Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '  [Console]::Out.Write([Convert]::ToBase64String($plain));',
      '} else {',
      '  $value=[Console]::In.ReadToEnd().Trim();',
      '  $plain=[Convert]::FromBase64String($value);',
      '  $blob=[Security.Cryptography.ProtectedData]::Protect($plain,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)) | Out-Null;',
      '  [IO.File]::WriteAllBytes($path,$blob);',
      '  [Console]::Out.Write($value);',
      '}',
    ].join(' ');
    const candidate = randomBytes(KEY_BYTES);
    const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script, path], `${candidate.toString('base64')}\n`);
    candidate.fill(0);
    if (!result.ok) throw unavailable('Windows DPAPI could not protect the application encryption key');
    return decodeKey(result.stdout.trim(), this.description);
  }

  async deleteKey(namespace: string): Promise<void> {
    await rm(windowsCredentialPath(namespace), { force: true });
  }
}

function windowsCredentialPath(namespace: string): string {
  const root = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(root, 'Cortx', 'Credentials', `${encodeURIComponent(namespace)}.dpapi`);
}

async function run(
  executable: string,
  args: string[],
  stdin?: string,
  tolerateFailure = false,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    child.on('error', () => tolerateFailure ? resolveRun({ ok: false, stdout: '' }) : rejectRun(unavailable('OS credential service could not be started')));
    child.on('close', (code) => {
      const result = { ok: code === 0, stdout: Buffer.concat(chunks).toString('utf8') };
      if (result.ok || tolerateFailure) resolveRun(result);
      else rejectRun(unavailable('OS credential service rejected the key operation'));
    });
    child.stdin.end(stdin);
  });
}

function decodeKey(encoded: string, source: string): Uint8Array {
  const key = Buffer.from(encoded, 'base64');
  if (key.byteLength !== KEY_BYTES) throw unavailable(`${source} returned invalid key material`);
  return new Uint8Array(key);
}

function encrypt(value: Buffer, key: Uint8Array, aad: Buffer) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag() };
}

function decrypt(value: { ciphertext: Buffer; iv: Buffer; authTag: Buffer }, key: Uint8Array, aad: Buffer): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, value.iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(value.authTag);
  return Buffer.concat([decipher.update(value.ciphertext), decipher.final()]);
}

function associatedData(value: object): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function metadataOf(record: EncryptedSecretRecord): SecretMetadata {
  return {
    secretId: record.secretId,
    capabilityKind: record.capabilityKind,
    capabilityId: record.capabilityId,
    profileId: record.profileId,
    canonicalOrigin: record.canonicalOrigin,
    destination: record.destination,
    version: record.version,
    updatedAt: record.updatedAt,
  };
}

function secretRecord(series: EncryptedSecretDocument['secrets'][string] | undefined, version?: number): EncryptedSecretRecord | undefined {
  if (!series) return undefined;
  const selected = version ?? Math.max(0, ...Object.keys(series.records).map(Number));
  return series.records[selected];
}

function assertOwner(owner: SecretOwner, namespace: string): void {
  if (identifier(owner.profileId, 'profileId') !== namespace) {
    throw new AdminDomainError('profile_mismatch', 'Credential profile does not match its encrypted namespace');
  }
  canonicalOrigin(owner.canonicalOrigin);
  canonicalDestination(owner.destination);
}

function assertExactOwner(record: SecretMetadata, owner: SecretOwner): void {
  if (
    record.profileId !== owner.profileId ||
    record.canonicalOrigin !== canonicalOrigin(owner.canonicalOrigin) ||
    record.destination !== canonicalDestination(owner.destination)
  ) {
    throw new AdminDomainError('profile_mismatch', 'Credential is bound to a different profile, origin, or destination');
  }
}

function canonicalOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    throw new AdminDomainError('invalid_request', 'canonicalOrigin must be an absolute URL origin');
  }
}

export function canonicalDestination(value: string): string {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) {
      throw new Error('credentials, query, and fragment are forbidden');
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
      throw new Error('destination must use HTTPS outside loopback');
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    throw new AdminDomainError('invalid_request', 'Destination must be an absolute HTTPS URL or loopback fixture URL');
  }
}

function identifier(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized || normalized.includes('\0')) throw new AdminDomainError('invalid_request', `${field} must be non-empty`);
  return normalized;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '::1' || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

function unavailable(message: string): AdminDomainError {
  return new AdminDomainError('secret_custodian_unavailable', message);
}
