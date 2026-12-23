import { describe, expect, test } from 'bun:test';
import { preferredInitialToolMode, resolveWebApiConnection } from '../src/startup';

describe('web startup profile selection', () => {
  test('prefers the canonical all profile when the server exposes it', () => {
    expect(preferredInitialToolMode([{
      id: 'all',
      use: '@cortx-ai/workspace-tools/all',
      tools: [],
    }])).toBe('@cortx-ai/workspace-tools/all');
  });

  test('lets the server choose a safe default when no all profile is available', () => {
    expect(preferredInitialToolMode([])).toBeUndefined();
    expect(preferredInitialToolMode([{
      id: 'read-only',
      use: '@cortx-ai/workspace-tools/read-only',
      tools: [],
    }])).toBeUndefined();
  });

  test('keeps the browser bundle credential-free by default while preserving explicit remote auth', () => {
    expect(resolveWebApiConnection({})).toEqual({ apiKey: '', baseUrl: '' });
    expect(resolveWebApiConnection({
      VITE_CORTX_API_KEY: 'remote-key',
      VITE_CORTX_API_BASE_URL: 'https://cortx.example.test/',
    })).toEqual({
      apiKey: 'remote-key',
      baseUrl: 'https://cortx.example.test/',
    });
  });
});
