import {
  WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
  WORKSPACE_BASE_CAPABILITY_IDS,
  WORKSPACE_PROVIDER_CONTRIBUTION,
  negotiateWorkspaceProviderHandshake,
  type WorkspaceCapabilityProvider,
  type WorkspaceProviderAdvertisement,
  type WorkspaceProviderBoundary,
  type WorkspaceProviderHandshakeDiagnostic,
} from '@cortx-ai/sdk';
import type { CortxHostScope } from '../host-scope.js';
import type { ProjectDomain } from '../project-domain.js';
import { WORKSPACE_TOOLS_PLUGIN_ID } from '../tool-mount.js';

export const WORKSPACE_PROVIDER_REFERENCE = `${WORKSPACE_TOOLS_PLUGIN_ID}/provider`;

export async function openProjectWorkspaceProvider(
  projectDomain: ProjectDomain,
  boundary: WorkspaceProviderBoundary,
  scope: CortxHostScope,
): Promise<WorkspaceCapabilityProvider> {
  return projectDomain.createWorkspaceCapabilityProvider(WORKSPACE_PROVIDER_REFERENCE, scope, boundary);
}

export async function inspectProjectWorkspaceProvider(
  projectDomain: ProjectDomain,
  boundary: WorkspaceProviderBoundary,
  scope: CortxHostScope,
): Promise<WorkspaceProviderHandshakeDiagnostic> {
  const descriptors = await projectDomain.listContributionDescriptors();
  const providerDescriptor = descriptors.find((descriptor) => descriptor.canonicalId === WORKSPACE_PROVIDER_REFERENCE);
  if (!providerDescriptor) {
    const legacyTools = descriptors.some(
      (descriptor) => descriptor.pluginId === WORKSPACE_TOOLS_PLUGIN_ID && descriptor.type === 'agent.tool',
    );
    if (!legacyTools) return negotiateWorkspaceProviderHandshake(undefined);
    const legacy: WorkspaceProviderAdvertisement = {
      providerId: WORKSPACE_TOOLS_PLUGIN_ID,
      providerVersion: '0.2.0',
      protocolVersion: 1,
      compatibleSince: 1,
      capabilities: [],
      platform: { platform: platformName(), architecture: process.arch, isolation: 'unavailable', available: false, reason: 'Legacy Agent tools do not expose the workspace provider seam.' },
      health: { state: 'degraded', diagnostic: 'Update workspace-tools to activate Workbench capabilities.' },
    };
    const result = negotiateWorkspaceProviderHandshake(legacy, {
      hostProtocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
      minimumProtocolVersion: 1,
      requiredCapabilities: [],
    });
    return { ...result, state: 'older-compatible', ready: false, compatible: true, repair: { action: 'update-provider', message: 'Update workspace-tools to activate Workbench capabilities.' } };
  }
  const provider = await openProjectWorkspaceProvider(projectDomain, boundary, scope);
  try {
    const advertisement = await provider.handshake({
      hostProtocolVersion: 2,
      minimumProtocolVersion: 1,
      requiredCapabilities: [...WORKSPACE_BASE_CAPABILITY_IDS],
    });
    return negotiateWorkspaceProviderHandshake(advertisement, {
      hostProtocolVersion: 2,
      minimumProtocolVersion: 1,
      requiredCapabilities: [...WORKSPACE_BASE_CAPABILITY_IDS],
    });
  } finally {
    await provider.close?.(scope.signal.reason);
  }
}

function platformName(): 'darwin' | 'linux' | 'win32' | 'unknown' {
  return process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32' ? process.platform : 'unknown';
}
