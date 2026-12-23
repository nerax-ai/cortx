import { describe, expect, test } from 'bun:test';
import { resolveWebDevLaunch } from './start-web';
import {
  proxyAuthorization,
  resolveLoopbackDevHost,
  resolveLoopbackDevProxy,
  WEB_DEV_PROXY_PATHS,
} from './web-dev-auth';

describe('local Web development authentication', () => {
  test('generates one ephemeral key for the loopback Server and Vite proxy without exposing it as VITE env', () => {
    const launch = resolveWebDevLaunch({}, () => 'ephemeral-local-key');

    expect(launch).toEqual({
      apiKey: 'ephemeral-local-key',
      host: '127.0.0.1',
      port: 3000,
      proxyTarget: 'http://127.0.0.1:3000',
    });
    expect(launch.apiKey).not.toBe('cortx-dev-key');
  });

  test('rejects non-loopback launch and conflicting explicit browser/server credentials', () => {
    expect(() => resolveWebDevLaunch({ HOST: '0.0.0.0' }, () => 'unused')).toThrow(/loopback/i);
    expect(() => resolveWebDevLaunch({
      CORTX_API_KEY: 'server-key',
      VITE_CORTX_API_KEY: 'browser-key',
    }, () => 'unused')).toThrow(/conflicting/i);
  });

  test('binds the Web dev server to an explicit loopback host instead of hostname resolution', () => {
    expect(resolveLoopbackDevHost({})).toBe('127.0.0.1');
    expect(resolveLoopbackDevHost({ HOST: 'localhost' })).toBe('localhost');
    expect(() => resolveLoopbackDevHost({ HOST: '0.0.0.0' })).toThrow(/loopback/i);
  });

  test('injects proxy auth only for a loopback target, a non-empty key and a request without auth', () => {
    const proxy = resolveLoopbackDevProxy({
      CORTX_DEV_PROXY_API_KEY: 'ephemeral-local-key',
      CORTX_DEV_PROXY_TARGET: 'http://localhost:3000',
    });
    expect(proxy).toEqual({
      target: 'http://localhost:3000',
      authorization: 'Bearer ephemeral-local-key',
    });
    expect(proxyAuthorization(proxy, undefined)).toBe('Bearer ephemeral-local-key');
    expect(proxyAuthorization(proxy, 'Bearer explicit-browser-key')).toBeUndefined();
    expect(resolveLoopbackDevProxy({
      CORTX_DEV_PROXY_API_KEY: '',
      CORTX_DEV_PROXY_TARGET: 'http://127.0.0.1:3000',
    })).toEqual({ target: 'http://127.0.0.1:3000' });
    expect(() => resolveLoopbackDevProxy({
      CORTX_DEV_PROXY_API_KEY: 'do-not-forward',
      CORTX_DEV_PROXY_TARGET: 'https://api.example.test',
    })).toThrow(/loopback/i);
  });

  test('proxies every browser-facing product route through the authenticated local Server', () => {
    expect([...WEB_DEV_PROXY_PATHS].sort()).toEqual([
      '/action-proposals',
      '/admin',
      '/agent',
      '/agents',
      '/api',
      '/artifacts',
      '/auth',
      '/health',
      '/models',
      '/product',
      '/projects',
      '/protocol',
      '/search',
      '/sessions',
      '/agent-plugins',
      '/templates',
      '/tool-profiles',
      '/workflows',
      '/workspaces',
    ].sort());
  });
});
