import { describe, expect, test } from 'bun:test';
import {
  BrowserPreviewPolicyError,
  normalizeLoopbackPreviewUrl,
  resolvePreviewNavigation,
} from '../src/browser';

describe('U9 browser-safe SDK subpath', () => {
  test('normalizes only credential-free loopback HTTP endpoints', () => {
    expect(normalizeLoopbackPreviewUrl('http://localhost:4173/app?q=1')).toEqual({
      url: 'http://127.0.0.1:4173/app?q=1',
      origin: 'http://127.0.0.1:4173',
      protocol: 'http:',
      address: '127.0.0.1',
      port: 4173,
    });
    expect(() => normalizeLoopbackPreviewUrl('http://user:secret@localhost:4173')).toThrow(BrowserPreviewPolicyError);
    expect(() => normalizeLoopbackPreviewUrl('http://169.254.169.254/latest/meta-data')).toThrow(/loopback/i);
    expect(() => normalizeLoopbackPreviewUrl('file:///workspace/index.html')).toThrow(/HTTP/i);
  });

  test('pins navigation and redirects to the bound endpoint', () => {
    const endpoint = normalizeLoopbackPreviewUrl('http://127.0.0.1:3000/');
    expect(resolvePreviewNavigation(endpoint, '/docs')).toBe('http://127.0.0.1:3000/docs');
    expect(() => resolvePreviewNavigation(endpoint, 'http://127.0.0.1:3001/private')).toThrow(/bound endpoint/i);
    expect(() => resolvePreviewNavigation(endpoint, 'http://metadata.google.internal/')).toThrow(/bound endpoint/i);
  });
});
