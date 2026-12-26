import type { AdminControllerSnapshot } from '@cortx-ai/client';
import type { PortableAdminScope } from '@cortx-ai/sdk/admin';

export function adminFirstRun(snapshot: AdminControllerSnapshot): boolean {
  return Boolean(snapshot.inventory) && !snapshot.inventory!.items.some((item) => item.kind === 'provider');
}

export function adminProviderReady(snapshot: AdminControllerSnapshot): boolean {
  if (snapshot.phase !== 'ready' || !snapshot.inventory) return false;
  const { items } = snapshot.inventory;
  return items.some(provider => provider.kind === 'provider' && provider.enabled && provider.configured
    && provider.health.status === 'healthy'
    && items.some(model => model.kind === 'model' && model.enabled && model.health.status === 'healthy'
      && model.effectiveConfiguration.providerId === provider.id));
}

export function scopeForSelection(projectId?: string | null, sessionId?: string | null): PortableAdminScope {
  if (projectId && sessionId) return { type: 'session', projectId, sessionId };
  if (projectId) return { type: 'project', projectId };
  return { type: 'global' };
}
