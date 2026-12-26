import { createHash } from 'node:crypto';
import { isSecretRef, type SecretRef } from '@nerax-ai/plugin';
import type { PortableActorEnvelope, PortableAdminInventoryItem, PortableJsonValue } from '@cortx-ai/sdk';
import {
  ACTION_CAPABILITIES,
  AdminDomainError,
  createActor,
  isSensitiveAdminFieldName,
  type AdminDomainService,
  type SynaxProviderConfiguration,
} from '@cortx-ai/runtime';
import type { ProviderConfig } from '@synax-ai/sdk';

export interface ProviderAdminBootstrapOptions {
  service: AdminDomainService;
  legacyProviders: readonly ProviderConfig[];
  actor?: PortableActorEnvelope;
  activateProvider(configuration: SynaxProviderConfiguration): Promise<void>;
  persistSanitizedProviders?(providers: ProviderConfig[]): Promise<void>;
}

export async function bootstrapAdminProviders(options: ProviderAdminBootstrapOptions): Promise<{
  migratedProviderIds: string[];
  restoredProviderIds: string[];
  sanitizedProviders: ProviderConfig[];
}> {
  const actor = options.actor ?? migrationActor();
  let inventory = await options.service.inventory({ scope: { type: 'global' } }, actor);
  const sanitizedProviders: ProviderConfig[] = [];
  const migratedProviderIds: string[] = [];

  for (const provider of options.legacyProviders) {
    const extracted = legacyCredential(provider);
    sanitizedProviders.push(extracted.sanitized);
    const credential = extracted.credential
      ?? (extracted.credentialRef ? resolveEnvironmentCredential(provider.id, extracted.credentialRef) : undefined);
    if (!credential) continue;
    const commandId = legacyCommandId(provider.id, provider.use, extracted.baseURL!, credential);
    const result = await options.service.execute({
      commandId,
      expectedRevision: inventory.revision,
      action: 'provider.configure',
      input: compact({
        id: provider.id,
        name: provider.name,
        use: provider.use,
        baseURL: extracted.baseURL,
        proxy: provider.proxy ?? extracted.proxy,
        streaming: extracted.streaming,
        credential,
      }),
    }, actor);
    if (result.kind !== 'completed') {
      throw new AdminDomainError('operation_failed', `Legacy Provider ${provider.id} migration requires direct authenticated-human execution`);
    }
    inventory = result.inventory;
    migratedProviderIds.push(provider.id);
  }

  if (migratedProviderIds.length) {
    if (!options.persistSanitizedProviders) {
      throw new AdminDomainError('operation_failed', 'Legacy Provider credentials were encrypted but the plaintext configuration cannot be rewritten safely');
    }
    await options.persistSanitizedProviders(sanitizedProviders);
  }

  inventory = await options.service.inventory({ scope: { type: 'global' } }, actor);
  const profile = options.service.profile(actor);
  const migrated = new Set(migratedProviderIds);
  const restoredProviderIds: string[] = [];
  for (const provider of inventory.items.filter(isConfiguredProvider)) {
    if (migrated.has(provider.id)) continue;
    const destination = provider.secret?.destination;
    if (!destination) {
      throw new AdminDomainError('validation_failed', `Configured Provider ${provider.id} is missing its destination-bound secret owner`);
    }
    const credential = await options.service.readSecretForUse('provider', provider.id, {
      profileId: profile.profileId,
      canonicalOrigin: profile.canonicalOrigin,
      destination,
    });
    await options.activateProvider(providerConfiguration(provider, credential, destination));
    restoredProviderIds.push(provider.id);
  }

  return { migratedProviderIds, restoredProviderIds, sanitizedProviders };
}

function legacyCredential(provider: ProviderConfig): {
  credential?: string;
  credentialRef?: SecretRef;
  baseURL?: string;
  proxy?: string;
  streaming?: boolean;
  sanitized: ProviderConfig;
} {
  const raw = provider.options && typeof provider.options === 'object' && !Array.isArray(provider.options)
    ? provider.options as Record<string, unknown>
    : {};
  let credential: string | undefined;
  let credentialRef: SecretRef | undefined;
  const sanitizedOptions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isSensitiveAdminFieldName(key)) {
      sanitizedOptions[key] = structuredClone(value);
      continue;
    }
    if (!isApiKeyField(key) || credential !== undefined || credentialRef !== undefined) {
      throw new AdminDomainError('validation_failed', `Legacy Provider ${provider.id} contains unsupported or ambiguous plaintext credential fields`);
    }
    if (typeof value === 'string' && value.trim()) credential = value;
    else if (isSecretRef(value)) credentialRef = value;
    else throw new AdminDomainError('validation_failed', `Legacy Provider ${provider.id} contains unsupported or ambiguous plaintext credential fields`);
  }
  const baseURL = optionalString(raw.baseURL);
  if ((credential || credentialRef) && !baseURL) {
    throw new AdminDomainError('validation_failed', `Legacy Provider ${provider.id} must declare options.baseURL before its credential can be migrated`);
  }
  return {
    credential,
    credentialRef,
    baseURL,
    proxy: optionalString(raw.proxy),
    streaming: optionalBoolean(raw.streaming),
    sanitized: { ...structuredClone(provider), options: sanitizedOptions as ProviderConfig['options'] },
  };
}

function resolveEnvironmentCredential(providerId: string, ref: SecretRef): string {
  if (ref.backend !== 'env') {
    throw new AdminDomainError(
      'validation_failed',
      `Legacy Provider ${providerId} uses an unsupported SecretRef backend; configure it through the authenticated Provider settings flow`,
    );
  }
  const credential = process.env[ref.name];
  if (!credential?.trim()) {
    throw new AdminDomainError(
      'validation_failed',
      `Legacy Provider ${providerId} environment credential is unavailable`,
    );
  }
  return credential;
}

function providerConfiguration(
  provider: PortableAdminInventoryItem,
  credential: string,
  destination: string,
): SynaxProviderConfiguration {
  const use = requiredString(provider.effectiveConfiguration.use, `Provider ${provider.id} use`);
  const baseURL = requiredString(provider.effectiveConfiguration.baseURL ?? destination, `Provider ${provider.id} baseURL`);
  const proxy = optionalString(provider.effectiveConfiguration.proxy);
  const streaming = optionalBoolean(provider.effectiveConfiguration.streaming);
  const upstreamModel = optionalString(provider.effectiveConfiguration.upstreamModel);
  return {
    id: provider.id,
    name: provider.name,
    use,
    ...(upstreamModel ? { upstreamModel } : {}),
    ...(proxy ? { proxy } : {}),
    options: { apiKey: credential, baseURL, ...(proxy ? { proxy } : {}), ...(streaming === undefined ? {} : { streaming }) },
  };
}

function isConfiguredProvider(item: PortableAdminInventoryItem): boolean {
  return item.kind === 'provider' && item.enabled && item.configured && item.secret?.configured === true;
}

function migrationActor() {
  return createActor({
    actorId: '__cortx_provider_config_migration__',
    kind: 'human',
    principalId: '__cortx_provider_config_migration__',
    authenticated: true,
    capabilities: [ACTION_CAPABILITIES.serverAdmin, ACTION_CAPABILITIES.secretSubmit, ACTION_CAPABILITIES.secretUse],
  });
}

function legacyCommandId(id: string, use: string, baseURL: string, credential: string): string {
  const fingerprint = createHash('sha256').update(JSON.stringify([id, use, baseURL, credential])).digest('hex').slice(0, 24);
  return `legacy-provider-migration:${id}:${fingerprint}`;
}

function compact(value: Record<string, PortableJsonValue | undefined>): Record<string, PortableJsonValue> {
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, PortableJsonValue] => entry[1] !== undefined));
}

function isApiKeyField(key: string): boolean {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_.\s]+/g, '-').toLowerCase() === 'api-key';
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new AdminDomainError('validation_failed', 'Provider streaming option must be a boolean');
  return value;
}

function requiredString(value: unknown, field: string): string {
  const result = optionalString(value);
  if (!result) throw new AdminDomainError('validation_failed', `${field} must be a non-empty string`);
  return result;
}
