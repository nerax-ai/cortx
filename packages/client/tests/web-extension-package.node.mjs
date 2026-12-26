import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebExtensionRuntime } from '@cortx-ai/client/web-extension';
import { createHttpConnection } from '../dist/http/http-client.js';
import { validateUiHostPath } from '@cortx-ai/sdk/ui';

test('built browser host uses its public entry and embedding route on Node without Bun or a TypeScript loader', async () => {
  assert.equal(typeof globalThis.Bun, 'undefined');
  const paths = [];
  const connection = createHttpConnection('', 'https://fixture.test', async path => {
    paths.push(path);
    return Response.json({ extensions: [], commands: [], diagnostics: [] });
  });
  const runtime = new WebExtensionRuntime(connection, 'ignored', { basePath: '/v1/instances/i/ui', configurePath: '/v1/instances/i/ui/configure' });
  try {
    await runtime.refresh();
    assert.deepEqual(paths, ['https://fixture.test/v1/instances/i/ui']);
    for (const path of ['', '/', '//other.test/ui', '/ui/../x', '/ui/%2e%2e', '/ui\n', '/ui?x=1']) {
      assert.throws(() => validateUiHostPath(path), /Invalid UI host path/);
      assert.throws(() => new WebExtensionRuntime(connection, 'p', { configurePath: path }), /Invalid UI host path/);
    }
    assert.equal(paths.length, 1);
  } finally { await runtime.close(); }
});
