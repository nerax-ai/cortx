import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/composer');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser();
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
const releases: Array<() => void> = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
async function eventually(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 10_000); })]); }
  finally { clearTimeout(timer); }
}
try {
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  const network: Array<{ method: string; path: string; status: number }> = [];
  page.on('response', response => { const path = new URL(response.url()).pathname; if (!path.includes('node_modules')) network.push({ method: response.request().method(), path, status: response.status() }); });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.url);
  const composer = () => page.locator('textarea');
  async function createSession(title: string) {
    if (await page.getByRole('main', { name: 'Conversation workbench' }).isVisible())
      await page.getByRole('button', { name: 'Cortx Home', exact: true }).click();
    await page.getByRole('textbox', { name: 'Session title', exact: true }).fill(title);
    await page.getByRole('button', { name: 'Start Session', exact: true }).click();
    await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    await composer().waitFor({ state: 'visible' });
    await eventually(() => new URL(page.url()).searchParams.has('session'), 'Session URL');
    return new URL(page.url()).searchParams.get('session')!;
  }
  async function selectSession(title: string) {
    await page.getByRole('complementary', { name: 'Projects and sessions' })
      .getByRole('button', { name: new RegExp(`^${title} `) }).click();
    await page.getByRole('main', { name: 'Conversation workbench' }).getByText(title, { exact: true }).waitFor();
  }
  async function check(name: string, body: () => Promise<void>) {
    try { await body(); results.push({ name, passed: true }); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({ name, passed: false, detail });
      await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });
    }
    console.log(JSON.stringify(results.at(-1)));
  }
  const a = await createSession('Session A');
  const b = await createSession('Session B');
  await composer().fill('B draft must survive');
  await selectSession('Session A');
  await page.waitForURL(url => url.searchParams.get('session') === a);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  releases.push(() => release.resolve());
  const delivered = Promise.withResolvers<void>();
  await page.route(`**/sessions/${a}/prompt`, async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    delivered.resolve();
  }, { times: 1 });
  await composer().fill('A delayed send');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await bounded(held.promise, 'Prompt response held');
  await check('stream-before-finish', async () => {
    await page.getByText('Partial reply for A delayed send', { exact: true }).waitFor();
    await page.getByText('Reasoning for A delayed send', { exact: true }).waitFor();
    assert.equal(fixture.runs.length, 1);
    assert.equal(fixture.runs[0]!.finished, false);
    assert.equal(fixture.runs[0]!.aborted, false);
    const { session } = await fixture.request(`/sessions/${a}`);
    assert.notEqual(session.runPhase, 'idle');
  });
  await selectSession('Session B');
  await page.waitForURL(url => url.searchParams.get('session') === b);
  await check('pending-other-session-editable', async () => {
    await page.waitForFunction(() => document.querySelector('textarea')?.value === 'B draft must survive');
    assert.equal(await composer().inputValue(), 'B draft must survive');
    assert.equal(await composer().isEnabled(), true);
  });
  release.resolve();
  await bounded(delivered.promise, 'Prompt response delivered');
  // Network completion is followed by the actual UI continuation (busy clears).
  await check('late-send-preserves-other-draft', async () => {
    await page.waitForFunction(() => !document.querySelector('textarea')?.disabled);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await composer().inputValue(), 'B draft must survive');
  });
  fixture.runs[0]?.release();
  await selectSession('Session A');
  await check('completed-reasoning-collapsed', async () => {
    await page.getByText('Partial reply for A delayed send — complete', { exact: true }).waitFor();
    const reasoning = page.getByRole('button', { name: /^Provider reasoning/ });
    assert.equal(await reasoning.getAttribute('aria-expanded'), 'false');
    await reasoning.click();
    await page.getByText('Reasoning for A delayed send', { exact: true }).waitFor();
  });
  await check('provider-cancel', async () => {
    await page.getByText('Live', { exact: true }).waitFor();
    await composer().fill('NO_REASONING cancellation');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('Partial reply for NO_REASONING cancellation', { exact: true }).waitFor();
    const run = fixture.runs.at(-1)!;
    await composer().fill('Review before writing');
    await composer().press('Enter');
    await page.getByRole('button', { name: 'Steer', exact: true }).click();
    await page.getByText(/Recent instructions/).click();
    await page.getByText(/Steer · Queued/).waitFor();
    assert.equal(network.filter(item => item.path.endsWith('/steer') && item.status === 200).length, 1);
    assert.equal(network.filter(item => item.path.endsWith('/cancel')).length, 0);
    await page.getByRole('button', { name: 'Withdraw', exact: true }).click();
    await page.getByText(/Steer · Withdrawn/).waitFor();
    await page.getByRole('button', { name: 'Stop current turn' }).click();
    await eventually(() => run.aborted, 'Provider AbortSignal');
    assert.equal(run.finished, false);
    await page.getByRole('button', { name: 'Stop current turn' }).waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('button', { name: /^Provider reasoning/ }).count(), 1, 'No invented reasoning for the second run');
  });
  await check('one-stream-per-selection', async () => {
    const streams = network.filter(item => /^\/sessions\/[^/]+\/events$/.test(item.path));
    assert.equal(streams.length, 5, JSON.stringify(streams));
    assert.ok(streams.every(item => item.status === 200));
  });
  await check('late-upload-stays-with-originating-session', async () => {
    const uploaded = Promise.withResolvers<void>();
    const uploadRelease = Promise.withResolvers<void>();
    const uploadDelivered = Promise.withResolvers<void>();
    releases.push(() => uploadRelease.resolve());
    await page.route(`**/sessions/${a}/workspace/upload`, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      uploaded.resolve();
      await uploadRelease.promise;
      await route.fulfill({ response });
      uploadDelivered.resolve();
    }, { times: 1 });
    assert.equal(await page.getByRole('button', { name: 'Open attachments and input actions' }).count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Open Agent resources' }).count(), 1);
    await page.getByRole('button', { name: 'Open attachments and input actions' }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload files, images, or screenshots' }).click();
    await (await chooser).setFiles({ name: 'owned-evidence.txt', mimeType: 'text/plain', buffer: Buffer.from('owned attachment bytes\n') });
    await bounded(uploaded.promise, 'Upload response held');
    await selectSession('Session B');
    await page.waitForURL(url => url.searchParams.get('session') === b);
    await composer().fill('B draft after upload');
    uploadRelease.resolve();
    await bounded(uploadDelivered.promise, 'Upload response delivered');
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await page.getByRole('button', { name: 'Remove owned-evidence.txt' }).count(), 0);
    assert.equal(await composer().inputValue(), 'B draft after upload');
    await selectSession('Session A');
    await page.getByRole('button', { name: 'Remove owned-evidence.txt' }).waitFor();
    const directory = resolve(fixture.workspace, '.cortx-attachments');
    const names = await readdir(directory);
    assert.equal(names.length, 1);
    assert.equal(await readFile(resolve(directory, names[0]!), 'utf8'), 'owned attachment bytes\n');
  });
  await check('late-upload-denial-does-not-leak-to-other-session', async () => {
    const rejected = Promise.withResolvers<void>();
    const rejectionRelease = Promise.withResolvers<void>();
    const rejectionDelivered = Promise.withResolvers<void>();
    releases.push(() => rejectionRelease.resolve());
    await page.route(`**/sessions/${a}/workspace/upload`, async route => {
      // A real negative Provider operation, not a fabricated success/error DTO.
      const response = await route.fetch({ postData: { ...route.request().postDataJSON(), path: '.cortx/forbidden.txt' } });
      assert.ok(response.status() >= 400);
      rejected.resolve();
      await rejectionRelease.promise;
      await route.fulfill({ response });
      rejectionDelivered.resolve();
    }, { times: 1 });
    await page.getByRole('button', { name: 'Open attachments and input actions' }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload files, images, or screenshots' }).click();
    await (await chooser).setFiles({ name: 'denied.txt', mimeType: 'text/plain', buffer: Buffer.from('denied bytes') });
    await bounded(rejected.promise, 'Provider rejection held');
    await selectSession('Session B');
    await page.getByText('Live', { exact: true }).waitFor();
    rejectionRelease.resolve();
    await bounded(rejectionDelivered.promise, 'Provider rejection delivered');
    await page.getByRole('button', { name: 'Open attachments and input actions' }).click();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.equal(await composer().inputValue(), 'B draft after upload');
    await selectSession('Session A');
    await page.getByRole('button', { name: 'Open attachments and input actions' }).click();
    await page.getByRole('alert').filter({ hasText: 'reserved for product storage' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Remove denied.txt' }).count(), 0);
  });
  await check('draft-and-reasoning-survive-return-and-reload', async () => {
    await selectSession('Session B');
    await page.waitForFunction(() => document.querySelector('textarea')?.value === 'B draft after upload');
    await page.reload();
    await page.waitForFunction(() => document.querySelector('textarea')?.value === 'B draft after upload');
    await selectSession('Session A');
    await page.getByText('Live', { exact: true }).waitFor();
    const reasoning = page.getByRole('button', { name: /^Provider reasoning/ });
    assert.equal(await reasoning.getAttribute('aria-expanded'), 'false');
    await reasoning.click();
    await page.getByText('Reasoning for A delayed send', { exact: true }).waitFor();
  });
  await check('browser-back-forward-restores-selection', async () => {
    await selectSession('Session B');
    await page.waitForURL(url => url.searchParams.get('session') === b);
    await page.goBack();
    await page.waitForURL(url => url.searchParams.get('session') === a && url.hash.endsWith(a));
    await page.getByRole('main', { name: 'Conversation workbench' }).getByText('Session A', { exact: true }).waitFor();
    await page.goForward();
    await page.waitForURL(url => url.searchParams.get('session') === b && url.hash.endsWith(b));
    await page.waitForFunction(() => document.querySelector('textarea')?.value === 'B draft after upload');
  });
  await check('sidebar-create-opens-new-session', async () => {
    await page.getByRole('button', { name: 'New session in Workbench fixture', exact: true }).click();
    await page.waitForURL(url => {
      const id = url.searchParams.get('session');
      return !!id && id !== a && id !== b && url.hash === `#/session/${id}`;
    });
    await page.getByText('Live', { exact: true }).waitFor();
    assert.equal(await composer().inputValue(), '');
  });
  assert.deepEqual(errors, [], 'No uncaught browser exceptions');
  await writeFile(resolve(output, 'network.json'), JSON.stringify(network, null, 2));
} finally {
  for (const release of releases) release();
  await browser?.close();
  await fixture.close();
  await writeFile(resolve(output, 'results.json'), JSON.stringify({
    suite: 'composer-first-slice', source: fixture.source, results,
  }, null, 2));
}
if (results.some(result => !result.passed)) process.exitCode = 1;
