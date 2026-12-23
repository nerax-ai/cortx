import { describe, expect, test } from 'bun:test';
import {
  WORKSPACE_BASE_CAPABILITY_IDS,
  WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
  WORKSPACE_PROVIDER_CONTRIBUTION,
  negotiateWorkspaceProviderHandshake,
  type WorkspaceProviderAdvertisement,
} from '../src';

function advertisement(
  protocolVersion: number,
  overrides: Partial<WorkspaceProviderAdvertisement> = {},
): WorkspaceProviderAdvertisement {
  return {
    providerId: '@cortx-ai/workspace-tools',
    providerVersion: '0.2.0',
    protocolVersion,
    compatibleSince: 1,
    capabilities: [
      { id: 'files', version: 1 },
      { id: 'git', version: 1 },
      { id: 'terminal', version: 1 },
      { id: 'browser-preview', version: 1 },
      { id: 'artifact', version: 1 },
    ],
    platform: { platform: 'darwin', architecture: 'arm64', isolation: 'seatbelt', available: true },
    health: { state: 'healthy' },
    ...overrides,
  };
}

describe('workspace provider handshake contract', () => {
  test('classifies missing, older-compatible, newer-incompatible and healthy states deterministically', () => {
    expect(negotiateWorkspaceProviderHandshake(undefined)).toMatchObject({
      state: 'missing',
      ready: false,
      repair: { action: 'install-provider' },
    });
    expect(negotiateWorkspaceProviderHandshake(advertisement(1))).toMatchObject({
      state: 'older-compatible',
      compatible: true,
      repair: { action: 'update-provider' },
    });
    expect(negotiateWorkspaceProviderHandshake(advertisement(WORKSPACE_CAPABILITY_PROTOCOL_VERSION + 1))).toMatchObject({
      state: 'newer-incompatible',
      ready: false,
      repair: { action: 'update-host' },
    });
    expect(negotiateWorkspaceProviderHandshake(advertisement(WORKSPACE_CAPABILITY_PROTOCOL_VERSION))).toMatchObject({
      state: 'healthy',
      ready: true,
      compatible: true,
      repair: { action: 'none' },
    });
  });

  test('does not call degraded isolation healthy or accept missing required capabilities', () => {
    expect(negotiateWorkspaceProviderHandshake(advertisement(2, {
      platform: { platform: 'linux', architecture: 'x64', isolation: 'unavailable', available: false, reason: 'seccomp unavailable' },
    }))).toMatchObject({ state: 'unavailable', ready: false, repair: { action: 'repair-platform' } });

    expect(negotiateWorkspaceProviderHandshake(advertisement(2, {
      capabilities: [{ id: 'files', version: 1 }],
    }))).toMatchObject({ state: 'capability-mismatch', ready: false, repair: { action: 'update-provider' } });
  });

  test('keeps the base Workbench available when Linux or Windows lacks restricted command isolation', () => {
    for (const platform of ['linux', 'win32'] as const) {
      const partial = advertisement(2, {
        capabilities: advertisement(2).capabilities.map((capability) => ['git', 'terminal'].includes(capability.id)
          ? {
              ...capability,
              available: false,
              isolation: 'unavailable',
              reason: `${platform} restricted command adapter unavailable`,
              repair: 'repair-platform',
            }
          : capability),
        platform: { platform, architecture: 'x64', isolation: 'unavailable', available: true },
      });
      expect(negotiateWorkspaceProviderHandshake(partial, {
        hostProtocolVersion: 2,
        minimumProtocolVersion: 1,
        requiredCapabilities: [...WORKSPACE_BASE_CAPABILITY_IDS],
      })).toMatchObject({ state: 'healthy', ready: true, unavailableCapabilities: [] });
      expect(negotiateWorkspaceProviderHandshake(partial)).toMatchObject({
        state: 'unavailable',
        ready: false,
        unavailableCapabilities: ['git', 'terminal'],
        repair: { action: 'repair-platform' },
      });
    }
  });

  test('exports the executable provider contribution without a second registry', () => {
    expect(WORKSPACE_PROVIDER_CONTRIBUTION).toBe('runtime.workspaceProvider');
  });
});
