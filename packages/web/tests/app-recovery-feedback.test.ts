import { expect, test } from 'bun:test';
import { resolve } from 'node:path';

for (const mode of ['switch', 'switch-back', 'reactivate', 'same', 'skills-reactivate', 'skills-retry']) test(`actual App recovery feedback is owner-scoped: ${mode}`, async () => {
  // Keep module substitutions out of every other Web/Client test process.
  const child = Bun.spawn([process.execPath, '--no-env-file', resolve(import.meta.dir, '../../tui/tests-fixtures/app-recovery-feedback.fixture.tsx'), mode], {
    stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, TERM: 'xterm-256color', NO_COLOR: '1' },
  });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, output + errors).toBe(0);
  expect(output).toContain(`App recovery feedback ${mode}: passed`);
}, 10000);
