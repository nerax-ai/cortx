import { expect, test } from 'bun:test';
import { resolve } from 'node:path';

test('ExtensionHostProvider never projects another project or API owner during a switch', async () => {
  const child = Bun.spawn([process.execPath, '--no-env-file', resolve(import.meta.dir, '../../tui/tests-fixtures/extension-host.fixture.tsx')], {
    stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, TERM: 'xterm-256color', NO_COLOR: '1' },
  });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, output + errors).toBe(0);
  expect(output).toContain('Extension host ownership: passed');
}, 10000);
