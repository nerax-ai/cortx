import { listModels, type Synax } from '@synax-ai/core';
import type { ModelCatalogEntry } from '@synax-ai/sdk';

/** Project live language routes, preserving group-level context limits. */
export function currentSynaxModelCatalog(synax: Synax): ModelCatalogEntry[] {
  const providers = new Map(synax.listProviders().filter((provider) => provider.language).map((provider) => [provider.id, provider]));
  const groups = new Map(synax.listGroups().filter((group) => synax.getDispatcher(group.use ?? 'default'))
    .map((group) => [group.id, { ...group, members: group.members.filter((member) => providers.has(member.provider)) }]));
  const models = new Map(listModels(groups, providers).map((model) => [model.id, model]));
  // Keep the original catalog's unambiguous route identities. Removing an offline
  // member must not invent a precision route the actual dispatcher still rejects.
  return synax.listModelCatalog().filter((entry) => entry.available && groups.has(entry.groupId)
    && models.has(entry.id) && (!entry.providerId || providers.has(entry.providerId)))
    .map((entry) => ({ ...entry, model: entry.model ?? models.get(entry.id) }));
}
