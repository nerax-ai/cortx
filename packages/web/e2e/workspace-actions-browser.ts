import { chromium, type Page } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { openWorkbenchPanel, startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/workspace-actions');
await mkdir(output, { recursive: true });
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let page: Page | undefined;
let completed = false;
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Process test gate timed out')), 8000); })]); }
  finally { clearTimeout(timer); }
}
try {
  fixture = await startWorkbenchBrowser({ actionCapabilities: ['process.spawn', 'process.signal'] });
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const ui = page, host = fixture;
  ui.setDefaultTimeout(8000);
  const errors: string[] = [];
  ui.on('pageerror', error => errors.push(error.message));
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); await ui.screenshot({ path: resolve(output, `${name}.png`), fullPage: true }); }
    console.log(JSON.stringify(results.at(-1)));
  }
  const panel = (name: string) => openWorkbenchPanel(ui, name);
  await ui.goto(host.url);
  await ui.getByRole('textbox', { name: 'Session title', exact: true }).fill('Workspace actions');
  await ui.getByRole('button', { name: 'Start Session', exact: true }).click();
  await ui.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  const sessionUrl = ui.url();
  await check('file-search-opens-the-matching-file-in-the-current-session', async () => {
    await ui.getByRole('button', { name: 'Search', exact: true }).click();
    const search = ui.getByRole('dialog', { name: 'Global search' });
    await search.getByRole('textbox', { name: 'Search Cortx' }).fill('original fixture bytes');
    await search.getByRole('option').filter({ hasText: 'example.txt' }).first().click();
    await ui.getByRole('tree', { name: 'File tree' }).waitFor();
    await ui.getByText('original fixture bytes', { exact: true }).waitFor();
    assert.equal(new URL(ui.url()).searchParams.get('session'), new URL(sessionUrl).searchParams.get('session'));
  });
  await check('nested-file-search-selects-the-matching-directory-and-edit-target', async () => {
    await mkdir(resolve(host.workspace, 'nested'));
    await writeFile(resolve(host.workspace, 'nested', 'note.txt'), 'Nested search fixture\n');
    await ui.getByRole('button', { name: 'Close workspace resource panel', exact: true }).click();
    await ui.getByRole('button', { name: 'Search', exact: true }).click();
    const search = ui.getByRole('dialog', { name: 'Global search' });
    await search.getByRole('textbox', { name: 'Search Cortx' }).fill('Nested search fixture');
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), refreshed = Promise.withResolvers<void>();
    const listingPaths: string[] = [];
    await ui.route('**/sessions/*/workspace?*', async route => {
      const url = new URL(route.request().url());
      listingPaths.push(url.searchParams.get('path') ?? '');
      const response = await route.fetch();
      if (url.searchParams.get('selectedPath') === 'nested/note.txt') { arrived.resolve(); await bounded(release.promise); }
      await route.fulfill({ response });
      if (listingPaths.length >= 2) refreshed.resolve();
    });
    try {
      await search.getByRole('option').filter({ hasText: 'note.txt' }).first().click();
      await bounded(arrived.promise);
      await ui.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      release.resolve();
      await ui.getByRole('treeitem', { selected: true }).filter({ hasText: 'note.txt' }).waitFor();
      await ui.getByRole('region', { name: 'Workspace files' }).getByRole('button', { name: 'Refresh', exact: true }).click();
      await bounded(refreshed.promise);
      assert.ok(listingPaths.length >= 2);
      assert.ok(listingPaths.every(path => path === 'nested'), 'panel mount must not replace explicit navigation with a root request');
    } finally { release.resolve(); await ui.unrouteAll({ behavior: 'wait' }); }
    await ui.getByRole('treeitem', { selected: true }).filter({ hasText: 'note.txt' }).waitFor();
    await ui.getByText('Nested search fixture', { exact: true }).waitFor();
    await ui.getByRole('button', { name: 'Edit text', exact: true }).click();
    assert.equal(await ui.getByRole('textbox', { name: 'File content' }).inputValue(), 'Nested search fixture\n');
    await ui.getByRole('button', { name: 'Close editor', exact: true }).click();
  });
  await check('refresh-of-a-deleted-selection-clears-stale-preview-and-edit-target', async () => {
    await unlink(resolve(host.workspace, 'nested', 'note.txt'));
    await ui.getByRole('region', { name: 'Workspace files' }).getByRole('button', { name: 'Refresh', exact: true }).click();
    await ui.getByText('Select a file to preview it safely.', { exact: true }).waitFor();
    assert.equal(await ui.getByRole('button', { name: 'Edit text', exact: true }).count(), 0);
    assert.equal(await ui.getByText('Nested search fixture', { exact: true }).count(), 0);
  });
  await check('failed-search-preview-remains-visible-after-the-closed-panel-mounts', async () => {
    await ui.getByRole('button', { name: 'Close workspace resource panel', exact: true }).click();
    await ui.route('**/workspace/preview?*', async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-preview-test-credential' } });
      assert.equal(response.status(), 401);
      await route.fulfill({ response });
    }, { times: 1 });
    await ui.getByRole('button', { name: 'Search', exact: true }).click();
    const search = ui.getByRole('dialog', { name: 'Global search' });
    await search.getByRole('textbox', { name: 'Search Cortx' }).fill('original fixture bytes');
    await search.getByRole('option').filter({ hasText: 'example.txt' }).first().click();
    const files = ui.getByRole('region', { name: 'Workspace files' });
    await files.getByRole('alert').filter({ hasText: /Unauthorized/i }).waitFor();
    await ui.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    assert.equal(await files.getByRole('alert').isVisible(), true);
    await ui.unrouteAll({ behavior: 'wait' });
  });
  const terminal = () => ui.getByRole('region', { name: 'Session terminal' });
  await check('terminal-runs-a-real-restricted-process-and-shows-its-output', async () => {
    await panel('Terminal');
    await terminal().getByRole('textbox', { name: 'Command', exact: true }).fill("printf 'CORTX_TERMINAL_OK\\n'");
    await terminal().getByRole('button', { name: 'Start foreground command', exact: true }).click();
    const operation = terminal().getByRole('article');
    await operation.getByText('Succeeded', { exact: true }).waitFor();
    const details = operation.locator('details');
    if (await details.getAttribute('open') === null) await details.locator('summary').click();
    await operation.locator('pre').filter({ hasText: 'CORTX_TERMINAL_OK' }).waitFor();
    assert.match(await operation.innerText(), /seatbelt|bubblewrap|restricted/);
  });
  await check('a-denied-terminal-start-keeps-the-command-and-visible-error', async () => {
    await ui.route('**/sessions/*/processes', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-test-credential' } });
      assert.equal(response.status(), 401);
      await route.fulfill({ response });
    }, { times: 1 });
    await terminal().getByRole('textbox', { name: 'Command', exact: true }).fill("printf 'RETRY_KEEPS_DRAFT\\n'");
    await terminal().getByRole('button', { name: 'Start foreground command', exact: true }).click();
    await terminal().getByRole('alert').waitFor();
    assert.equal(await terminal().getByRole('textbox', { name: 'Command', exact: true }).inputValue(), "printf 'RETRY_KEEPS_DRAFT\\n'");
    // A successful background poll must not erase the command's failure.
    await ui.waitForResponse(response => new URL(response.url()).pathname.includes('/operations') && response.request().method() === 'GET');
    assert.equal(await terminal().getByRole('alert').isVisible(), true);
    await ui.unrouteAll({ behavior: 'wait' });
  });
  await check('pending-command-submits-once-and-keeps-newer-typed-draft', async () => {
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let requests = 0;
    await ui.route('**/sessions/*/processes', async route => {
      requests++;
      const response = await route.fetch();
      arrived.resolve();
      await bounded(release.promise);
      await route.fulfill({ response });
    });
    try {
      await terminal().getByRole('textbox', { name: 'Command', exact: true }).fill("printf 'PENDING_SINGLE_COMMAND\\n'");
      const start = terminal().getByRole('button', { name: 'Start foreground command', exact: true });
      await start.evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
      await bounded(arrived.promise);
      assert.equal(requests, 1);
      assert.equal(await start.isDisabled(), true);
      await terminal().getByRole('textbox', { name: 'Command', exact: true }).fill('newer unsent draft');
      release.resolve();
      await start.waitFor();
      await ui.waitForFunction(() => !(document.querySelector('section[aria-label="Session terminal"] button[type="submit"]') as HTMLButtonElement)?.disabled);
      assert.equal(await terminal().getByRole('textbox', { name: 'Command', exact: true }).inputValue(), 'newer unsent draft');
      assert.equal(requests, 1);
    } finally { release.resolve(); await ui.unrouteAll({ behavior: 'wait' }); }
  });
  await check('running-process-survives-panel-close-and-reload-then-cancels', async () => {
    await terminal().getByRole('textbox', { name: 'Command', exact: true }).fill("printf 'CORTX_RUNNING\\n'; sleep 60");
    await terminal().getByRole('button', { name: 'Start foreground command', exact: true }).click();
    await terminal().getByRole('article').getByText('Running', { exact: true }).waitFor();
    await ui.getByRole('button', { name: 'Close workspace resource panel', exact: true }).click();
    await ui.reload();
    await ui.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    await panel('Jobs');
    const jobs = ui.getByRole('region', { name: 'Background jobs' });
    const running = jobs.getByRole('article').filter({ hasText: 'CORTX_RUNNING' });
    await running.getByText('Running', { exact: true }).waitFor();
    await running.getByRole('button', { name: 'Cancel process', exact: true }).click();
    await running.getByText('Cancelled', { exact: true }).waitFor();
  });
  assert.deepEqual(errors, []);
  completed = true;
} catch (error) {
  results.push({ name: 'suite-completion', passed: false, detail: String(error) });
  await page?.screenshot({ path: resolve(output, 'suite-failure.png'), fullPage: true }).catch(() => undefined);
} finally {
  for (const [name, close] of [['browser', () => browser?.close()], ['fixture', () => fixture?.close()]] as const) {
    try { await close(); } catch (error) { results.push({ name: `${name}-cleanup`, passed: false, detail: String(error) }); }
  }
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'workspace-actions', source: fixture?.source, completed, results }, null, 2));
}
if (!completed || results.length === 0 || results.some(item => !item.passed)) process.exitCode = 1;
