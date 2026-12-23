import { fileURLToPath } from 'node:url';
import { startWorkbenchBrowser } from './workbench-browser';

// The Runtime fixture needs Bun; Playwright's CDP WebSocket requires Node.
// Keep process environments explicit, with no user profile or credentials.
const fixture = await startWorkbenchBrowser();
try {
  const driver = Bun.spawn(
    [
      'node',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `
    const { runFilesBrowser } = await import(${JSON.stringify(new URL('./files-browser-driver.ts', import.meta.url).href)});
    await runFilesBrowser(JSON.parse(process.argv[1]));
  `,
      JSON.stringify({ url: fixture.url, workspace: fixture.workspace, source: fixture.source }),
    ],
    {
      cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        DISPLAY: process.env.DISPLAY,
        CORTX_E2E_OUTPUT: process.env.CORTX_E2E_OUTPUT,
        CORTX_E2E_CHROME: process.env.CORTX_E2E_CHROME,
      },
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  process.exitCode = await driver.exited;
} finally {
  await fixture.close();
}
