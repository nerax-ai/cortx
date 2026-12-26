import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionController } from '@cortx-ai/client';
import { AgentPluginManager } from '../src/features/capabilities/AgentPluginManager';

test('resource management exposes every installer operation separately from runtime extensions', () => {
  const markup = renderToStaticMarkup(<AgentPluginManager controller={{} as SessionController} plugins={[{
    id: 'ops', name: 'ops', installedAt: 1, enabled: false, trusted: false, fingerprint: `sha256:${'a'.repeat(64)}`,
    status: 'available', diagnostics: [], resources: ['skill', 'command', 'agent', 'hook', 'mcp'].map((kind) => ({
      id: `ops:${kind}:inspect`, kind: kind as 'skill', name: 'inspect',
    })),
    format: 'claude', source: { kind: 'git', url: 'https://example.test/ops.git', revision: 'v1', commit: 'abc123' },
  }]} />);
  for (const label of ['Agent Plugins', 'Install pinned snapshot', 'Refresh inventory', 'Update snapshot', 'Enable', 'Trust current content', 'Revoke trust', 'Uninstall', 'Select resources', 'Select none', 'Git revision']) expect(markup).toContain(label);
  for (const kind of ['skill', 'command', 'agent', 'hook', 'mcp']) expect(markup).toContain(`ops:${kind}:inspect`);
  expect(markup).toContain('Disabled');
  for (const value of ['claude', 'https://example.test/ops.git', 'v1', 'abc123']) expect(markup).toContain(value);
});

test('unavailable content can revoke a stored grant even when effective trusted is false', () => {
  const markup = renderToStaticMarkup(<AgentPluginManager controller={{} as SessionController} plugins={[{
    id: 'ops', name: 'ops', installedAt: 1, enabled: true, trusted: false, fingerprint: `sha256:${'a'.repeat(64)}`,
    status: 'unavailable', diagnostics: [], resources: [],
  }]} />);
  expect(markup).toMatch(/<button(?=[^>]*disabled="")[^>]*>Trust current content<\/button>/);
  expect(markup).toMatch(/<button(?![^>]*disabled=)[^>]*>Revoke trust<\/button>/);
});
