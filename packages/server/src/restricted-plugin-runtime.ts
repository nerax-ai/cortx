import {
  normalizePermissions,
  type DesiredPluginState,
} from '@nerax-ai/plugin';
import type {
  RestrictedPluginGrantReview,
  RestrictedPluginWorkerPort,
} from '@cortx-ai/runtime';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export type RestrictedPluginGrantConfiguration = RestrictedPluginGrantReview & { digests: string[] };

export async function loadRestrictedPluginWorker(
  modulePath: string | undefined,
  projectRoot: string,
): Promise<RestrictedPluginWorkerPort> {
  if (!modulePath?.trim()) return unavailableRestrictedPluginWorker();
  const resolved = await resolveTrustedProjectModule(modulePath, projectRoot);
  const loaded = await import(pathToFileURL(resolved).href) as {
    default?: RestrictedPluginWorkerPort | (() => RestrictedPluginWorkerPort | Promise<RestrictedPluginWorkerPort>);
    createRestrictedPluginWorker?: () => RestrictedPluginWorkerPort | Promise<RestrictedPluginWorkerPort>;
  };
  const exported = loaded.createRestrictedPluginWorker ?? loaded.default;
  const worker = typeof exported === 'function' ? await exported() : exported;
  if (
    !worker
    || typeof worker.available !== 'boolean'
    || typeof worker.isolation !== 'string'
    || typeof worker.activate !== 'function'
    || typeof worker.unload !== 'function'
  ) {
    throw new Error('Configured restricted plugin worker module does not export a valid worker port');
  }
  return worker;
}

export async function resolveTrustedProjectModule(modulePath: string, projectRoot: string): Promise<string> {
  const trustedRoot = await realpath(resolve(projectRoot));
  const resolved = await realpath(resolve(trustedRoot, modulePath.trim()));
  const projectRelative = relative(trustedRoot, resolved);
  if (projectRelative === '..' || projectRelative.startsWith(`..${sep}`) || isAbsolute(projectRelative)) {
    throw new Error('Restricted plugin worker module must stay inside the trusted project root');
  }
  return resolved;
}

export function reviewedRestrictedPluginGrants(
  restrictedGrants: Readonly<Record<string, RestrictedPluginGrantConfiguration>> | undefined,
  desired: DesiredPluginState,
  digest: string,
): RestrictedPluginGrantReview | undefined {
  const reviewed = restrictedGrants?.[desired.id];
  if (!reviewed?.digests.includes(digest)) return undefined;
  const declared = new Set(normalizePermissions(desired.manifest.permissions).map((permission) => permission.name));
  if (reviewed.capabilities.some((capability) => !declared.has(capability))) return undefined;
  return {
    capabilities: [...reviewed.capabilities],
    workspaceRoots: [...reviewed.workspaceRoots],
    networkDestinations: [...reviewed.networkDestinations],
  };
}

function unavailableRestrictedPluginWorker(): RestrictedPluginWorkerPort {
  return {
    available: false,
    isolation: 'unavailable',
    async activate() {
      throw new Error('Restricted plugin worker is unavailable');
    },
    async unload() {},
  };
}
