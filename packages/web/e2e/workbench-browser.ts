import type { Page } from 'playwright';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { startWorkbenchFixture } from '../../server/tests/workbench-browser-fixture';

/** Runs the original App, never the sample UI host or a user's configured Server. */
export async function startWorkbenchBrowser(options: { actionCapabilities?: string[]; userRequests?: boolean; reviewActions?: boolean; firstRun?: boolean; uiExtensions?: boolean; deferUiExtensions?: boolean; opsConsumer?: string; sourceExtensions?: boolean; production?: boolean; durable?: boolean } = {}) {
  options = { ...options, production: options.production || process.env.CORTX_E2E_PRODUCTION === '1' };
  const workspaceProviderModule = process.env.CORTX_E2E_WORKSPACE_PROVIDER
    ?? fileURLToPath(new URL('../../../../cortx-plugins/workspace-tools/dist/index.js', import.meta.url));
  const fixture = await startWorkbenchFixture({ workspaceProviderModule, ...options });
  let vite: ReturnType<typeof Bun.spawn> | undefined;
  const close = async () => {
    try { if (vite) { vite.kill(); await vite.exited; } }
    finally { await fixture.close(); }
  };
  try {
    // Vite runs in Node in start:web too; running its HTTP proxy in Bun
    // instead would test a different downstream connection lifecycle.
    const port = await availablePort();
    const viteEntry = fileURLToPath(new URL('../node_modules/vite/dist/node/index.js', import.meta.url));
    vite = Bun.spawn(['node', '--input-type=module', '-e', `
      const { createServer, preview } = await import(${JSON.stringify(viteEntry)});
      const production = ${!!options.production};
      const server = await (production ? preview : createServer)({ configFile: 'vite.config.ts', envDir: false,
        [production ? 'preview' : 'server']: { host: '127.0.0.1', port: ${port}, strictPort: true } });
      if (!production) await server.listen();
      const close = async () => {
        if (production) await new Promise(resolve => server.httpServer.close(resolve));
        else await server.close();
        process.exit(0);
      };
      process.once('SIGTERM', close);
      process.once('SIGINT', close);
    `], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR,
        CORTX_DEV_PROXY_TARGET: fixture.baseURL, CORTX_DEV_PROXY_API_KEY: fixture.apiKey },
      stdout: 'ignore', stderr: 'inherit',
    });
    const url = `http://127.0.0.1:${port}/?project=${fixture.projectId}`;
    const deadline = Date.now() + 15_000;
    while (true) {
      if (vite.exitCode !== null) throw new Error(`Fixture Vite exited: ${vite.exitCode}`);
      if (await fetch(url).then(response => response.ok, () => false)) break;
      if (Date.now() > deadline) throw new Error('Fixture Vite startup timed out');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const cwd = fileURLToPath(new URL('../../..', import.meta.url));
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const source = {
      head: git('rev-parse', 'HEAD'),
      // Tracked product changes only: never include private untracked configuration.
      diffSha256: createHash('sha256').update(git('diff', 'HEAD', '--', 'packages', 'scripts', 'package.json', 'bun.lock')).digest('hex'),
      lockSha256: createHash('sha256').update(await readFile(new URL('../../../bun.lock', import.meta.url))).digest('hex'),
      ...(options.production ? { productionAssets: await productionAssets() } : {}),
      workspaceProvider: { module: workspaceProviderModule,
        sha256: createHash('sha256').update(await readFile(workspaceProviderModule)).digest('hex') },
      ...(fixture.ops ? { officialOps: fixture.ops.source } : {}),
      ...(fixture.sourceExtensions ? { sourceExtension: fixture.sourceExtensions.proof } : {}),
    };
    return { ...fixture, get modelQueries() { return fixture.modelQueries; }, get providerProbes() { return fixture.providerProbes; }, url, close, source };
  } catch (error) {
    await close();
    throw error;
  }
}

async function productionAssets() {
  const root = new URL('../dist/', import.meta.url);
  const paths = ['index.html', ...(await readdir(new URL('assets/', root))).sort().map(path => `assets/${path}`)];
  return Object.fromEntries(await Promise.all(paths.map(async path => [path,
    createHash('sha256').update(await readFile(new URL(path, root))).digest('hex')])));
}

async function availablePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('Fixture port allocation failed');
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}

if (import.meta.main) {
  const fixture = await startWorkbenchBrowser();
  console.log(JSON.stringify({ url: fixture.url }));
  const stop = async () => { await fixture.close(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

export async function openWorkbenchPanel(page: Page, name: string) {
  const direct = page.getByRole('navigation', { name: 'Workspace tools' }).getByRole('button', { name, exact: true });
  if (await direct.isVisible()) {
    if (await direct.getAttribute('aria-pressed') !== 'true') await direct.click();
    return;
  }
  await page.getByRole('button', { name: 'Open workspace panels', exact: true }).click();
  await page.getByRole('dialog', { name: 'More workspace tools' }).getByRole('button', { name, exact: true }).click();
}
