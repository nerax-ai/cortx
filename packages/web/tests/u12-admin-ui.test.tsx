import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import type { AdminController, AdminControllerSnapshot } from '@cortx-ai/client';
import { AdminDiagnostics } from '../src/features/settings/AdminDiagnostics';
import { adminFirstRun } from '../src/features/settings/admin-surface-state';
import { SettingsCenter } from '../src/features/settings/SettingsCenter';
import { CapabilityCenter } from '../src/features/capabilities/CapabilityCenter';
import { ProviderOnboarding, submitProviderOnboarding } from '../src/features/capabilities/ProviderOnboarding';

describe('U12 capability and Settings Web surfaces', () => {
  test('admin filters retain their accessible names on the rendered controls', () => {
    const { inventory, scope } = snapshot({ items: [] });
    const html = renderToStaticMarkup(<>
      <CapabilityCenter controller={controller()} inventory={inventory!} />
      <SettingsCenter controller={controller()} inventory={inventory!} scope={scope} />
    </>);
    expect(html).toMatch(/<select [^>]*aria-label="Filter by type"/);
    expect(html).toMatch(/<select [^>]*aria-label="Override section"/);
  });

  test('production browser commands build current assets before launching preview', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    for (const name of ['admin', 'extensions', 'primary']) {
      expect(pkg.scripts[`test:web-${name}`]).toBe(`bun --no-env-file run build && bun --no-env-file packages/web/e2e/${name}-browser.ts`);
    }
  });
  test('a failed first configuration retains onboarding, while an unhealthy existing Provider remains manageable', () => {
    expect(adminFirstRun({ ...snapshot({ items: [] }), phase: 'failed' })).toBe(true);
    expect(adminFirstRun(snapshot({ items: [{ ...provider(), health: { status: 'unhealthy' } }] }))).toBe(false);
    expect(adminFirstRun(snapshot({ items: [{ ...provider(), configured: false, health: { status: 'unhealthy' } }] }))).toBe(false);
  });
  test('management keeps adding Providers available and distinguishes resource Plugins from Extensions', () => {
    const html = renderToStaticMarkup(<CapabilityCenter controller={controller()} inventory={snapshot({ items: [provider(), plugin()] }).inventory!} />);
    expect(html).toContain('Add Provider');
    expect(html).toContain('Extensions');
    expect(html).not.toContain('Skill Packs');
    expect(html).not.toContain('Agent Specs');
    const shell = readFileSync(new URL('../src/app/ProductShell.tsx', import.meta.url), 'utf8');
    expect(shell).toContain('<AdminDiagnostics');
    expect(shell).toContain('<ExtensionSettings');
    expect(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')).not.toContain('<AdminSurface');
  });

  test('inventory starts searchable and collapsed, keeping IDs and warnings in each summary', () => {
    const item = { ...provider(), health: { status: 'degraded' as const, message: 'Check access' } };
    const html = renderToStaticMarkup(<CapabilityCenter controller={controller()} inventory={snapshot({ items: [item] }).inventory!} />);
    expect(html).toContain('aria-label="Search capabilities"');
    expect(html).toContain('aria-label="Filter by type"');
    const summary = html.match(/<article[^>]*>\s*<details(?![^>]* open)[^>]*>\s*<summary[^>]*>(.*?)<\/summary>/s)?.[1];
    expect(summary).toContain(item.id);
    expect(summary).toContain('Check access');
    expect(summary).not.toContain('Revoke credential');
    expect(html).toContain('Revoke credential');
  });

  test('Provider readiness needs enabled healthy state and a usable model, not merely configuration presence', async () => {
    const { adminProviderReady } = await import('../src/features/settings/admin-surface-state');
    const current = snapshot({ items: [provider()] });
    expect(adminProviderReady(current)).toBe(false);
    const model = { ...provider(), kind: 'model' as const, id: 'openai-primary/test', effectiveConfiguration: { providerId: 'openai-primary' } };
    const ready = snapshot({ items: [provider(), model] });
    expect(adminProviderReady(ready)).toBe(true);
    for (const health of ['unknown', 'unhealthy', 'disabled'] as const) {
      expect(adminProviderReady(snapshot({ items: [{ ...provider(), health: { status: health } }, model] }))).toBe(false);
    }
    expect(adminProviderReady({ ...ready, phase: 'loading' })).toBe(false);
    expect(adminProviderReady(snapshot({ items: [{ ...provider(), enabled: false }, model] }))).toBe(false);
  });

  test('onboarding does not report failed or still-running Operations as configured', async () => {
    for (const state of ['failed', 'running', 'cancelled'] as const) {
      let configured = 0;
      let cleared = 0;
      await expect(submitProviderOnboarding({
        controller: { execute: async () => ({ kind: 'completed', operation: { operationId: 'op', state } }) } as unknown as AdminController,
        configuration: {}, clearCredential: () => { cleared++; }, onConfigured: () => { configured++; },
      })).rejects.toThrow(state);
      expect(configured).toBe(0);
      expect(cleared).toBe(1);
    }
  });
  test('renders first-run Provider onboarding and the complete scoped administration surface', () => {
    const firstRun = renderToStaticMarkup(
      <ProviderOnboarding controller={controller()} />,
    );
    expect(firstRun).toContain('Connect your first Provider');
    expect(firstRun).toContain('Provider package');
    expect(firstRun).toContain('Upstream model ID');
    expect(firstRun).toContain('may incur charges');
    expect(firstRun).toContain('Credential');
    expect(firstRun).toContain('Validate and continue');

    const current = snapshot({ items: [provider(), plugin(), agentPreset(), connector()] });
    const configured = renderToStaticMarkup(<>
      <CapabilityCenter controller={controller()} inventory={current.inventory!} />
      <SettingsCenter controller={controller()} inventory={current.inventory!} scope={current.scope} />
      <AdminDiagnostics diagnostics={current.diagnostics!} />
    </>);
    for (const label of ['General', 'Appearance', 'Language', 'Providers', 'Models', 'Permissions', 'Plugins', 'Skills', 'Agents', 'Projects', 'Shortcuts', 'Usage', 'Diagnostics']) {
      expect(configured).toContain(label);
    }
    const shell = readFileSync(new URL('../src/app/ProductShell.tsx', import.meta.url), 'utf8');
    for (const scope of ['global', 'project', 'session']) expect(shell).toContain(`selectScope({ type: '${scope}'`);
    expect(configured).toContain('Inherited from global');
    expect(configured).toContain('Reset to parent');
    expect(configured).toContain('restricted-worker');
    expect(configured).toContain('Destination &amp; egress');
    expect(configured).toContain('Recovery and compatibility');
    expect(configured).not.toContain('private-provider-secret');
  });

  test('uses only canonical plugin lifecycle controls for plugin inventory cards', () => {
    const markup = renderToStaticMarkup(
      <CapabilityCenter controller={controller()} inventory={snapshot({ items: [plugin()] }).inventory!} />,
    );

    expect(markup).toContain('>Disable generation</button>');
    expect(markup).toContain('>Uninstall</button>');
    expect(markup).not.toContain('>Disable</button>');
    expect(markup).not.toContain('>Delete and clean up</button>');
  });

  test('renders authoritative catalogs as read-only while keeping durable connector operations real', () => {
    const authoritativeKinds = ['model', 'agent-plugin', 'skill', 'agent', 'agent-preset', 'permission', 'server-profile'] as const;
    const authoritative = authoritativeKinds.map((kind) => ({
      schemaVersion: 1 as const,
      kind,
      id: `${kind}-fixture`,
      name: `${kind} fixture`,
      profileId: 'profile-1',
      scope: { type: 'global' as const },
      revision: 1,
      source: 'server' as const,
      enabled: true,
      configured: true,
      effectiveConfiguration: { management: 'authoritative-catalog' },
      validation: { status: 'valid' as const, issues: [] },
      health: { status: 'healthy' as const },
      integrity: { pinned: false, auditedBuiltIn: false, execution: 'not-executable' as const },
    }));
    const readOnlyMarkup = renderToStaticMarkup(
      <CapabilityCenter controller={controller()} inventory={snapshot({ items: authoritative }).inventory!} />,
    );
    for (const kind of authoritativeKinds) expect(readOnlyMarkup).toContain(`${kind} fixture`);
    expect(readOnlyMarkup).toContain('Managed by authoritative Server catalog');
    expect(readOnlyMarkup).not.toContain('>Disable</button>');
    expect(readOnlyMarkup).not.toContain('>Delete and clean up</button>');

    const mutableMarkup = renderToStaticMarkup(
      <CapabilityCenter controller={controller()} inventory={snapshot({ items: [connector()] }).inventory!} />,
    );
    expect(mutableMarkup).toContain('>Disable</button>');
    expect(mutableMarkup).toContain('>Delete and clean up</button>');
    expect(mutableMarkup).toContain('Destination &amp; egress');
  });

  test('clears an attempted Provider credential even when validation fails', async () => {
    let cleared = 0;
    await expect(submitProviderOnboarding({
      controller: {
        execute: async () => { throw new Error('Provider validation failed'); },
      } as unknown as AdminController,
      configuration: {
        id: 'openai-primary',
        name: 'OpenAI',
        use: '@synax-ai/provider-openai-responses/openai-responses',
        baseURL: 'https://api.openai.com/v1',
        credential: 'attempted-private-secret',
      },
      clearCredential: () => { cleared += 1; },
    })).rejects.toThrow('Provider validation failed');
    expect(cleared).toBe(1);
  });
});

function controller(): AdminController {
  return {
    start: async () => undefined,
    refresh: async () => undefined,
    execute: async () => ({ kind: 'completed' }),
  } as unknown as AdminController;
}

function snapshot(input: { items: AdminControllerSnapshot['inventory'] extends infer T ? T extends { items: infer I } ? I : never : never }): AdminControllerSnapshot {
  return {
    revision: 1,
    phase: 'ready',
    profile: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.test' },
    scope: { type: 'session', projectId: 'project-1', sessionId: 'session-1' },
    inventory: {
      schemaVersion: 1,
      profileId: 'profile-1',
      canonicalOrigin: 'https://cortx.test',
      revision: 7,
      effectiveScope: { type: 'session', projectId: 'project-1', sessionId: 'session-1' },
      items: input.items,
      settings: [{
        section: 'language',
        key: 'locale',
        scope: { type: 'session', projectId: 'project-1', sessionId: 'session-1' },
        value: 'en-US',
        inherited: true,
        inheritedFrom: { type: 'global' },
        revision: 1,
      }, {
        section: 'appearance',
        key: 'theme',
        scope: { type: 'session', projectId: 'project-1', sessionId: 'session-1' },
        value: 'dark',
        inherited: false,
        revision: 2,
      }],
      operations: [],
    },
    catalog: { schemaVersion: 1, actions: [], operationKinds: [] },
    diagnostics: {
      schemaVersion: 1,
      profileId: 'profile-1',
      generatedAt: 1,
      compatibility: { protocolVersion: 1, supported: true, message: 'Compatible' },
      diagnostics: [{ id: 'provider', severity: 'warning', message: 'Provider needs recovery', recovery: { action: 'provider.validate', label: 'Validate again' } }],
    },
    error: null,
  };
}

function baseItem(kind: 'provider' | 'plugin' | 'agent-preset' | 'connector', id: string, name: string) {
  return {
    schemaVersion: 1 as const,
    kind,
    id,
    name,
    profileId: 'profile-1',
    scope: { type: 'global' as const },
    revision: 1,
    source: 'user' as const,
    enabled: true,
    configured: true,
    effectiveConfiguration: {},
    validation: { status: 'valid' as const, issues: [] },
    health: { status: 'healthy' as const },
  };
}

function provider() {
  return {
    ...baseItem('provider', 'openai-primary', 'OpenAI'),
    effectiveConfiguration: { use: '@synax-ai/provider-openai-responses/openai-responses', baseURL: 'https://api.openai.com/v1' },
    secret: { configured: true, redacted: true as const, version: 1, destination: 'https://api.openai.com/v1' },
  };
}

function plugin() {
  return {
    ...baseItem('plugin', 'plugin.example', 'Example plugin'),
    source: 'catalog' as const,
    integrity: { digest: `sha256:${'a'.repeat(64)}`, pinned: true, auditedBuiltIn: false, execution: 'restricted-worker' as const },
  };
}

function agentPreset() {
  return {
    ...baseItem('agent-preset', 'reviewer', 'Reviewer'),
    authority: { requested: ['workspace.read'], effective: ['workspace.read'], expansionRequiresApproval: true },
  };
}

function connector() {
  return {
    ...baseItem('connector', 'issues', 'Issue tracker'),
    effectiveConfiguration: { destination: 'https://issues.example.test', dataClasses: ['issue.title'], unattendedEligible: false },
  };
}
