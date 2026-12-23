import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openWorkbenchPanel, startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/browser-preview');
await mkdir(output, { recursive: true });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
const network: Array<{ method: string; path: string; status: number }> = [];
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let completed = false;
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Preview response gate timed out')), 8000); })]); }
  finally { clearTimeout(timer); }
}
try {
  fixture = await startWorkbenchBrowser({ production: true, actionCapabilities: ['workspace.read', 'process.spawn', 'process.signal', 'network.read'] });
  const host = fixture;
  await writeFile(join(host.workspace, 'preview-server.cjs'), `
    const http = require('node:http');
    const fs = require('node:fs');
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('set-cookie', 'upstream=not-for-the-workbench');
      if (req.url.startsWith('/blocked') && !fs.existsSync('allow-preview')) res.setHeader('x-frame-options', 'DENY');
      res.end('<!doctype html><title>Owned preview</title><h1>Isolated preview content</h1><p>' + req.url.replaceAll('&', '&amp;').replaceAll('<', '&lt;') + '</p>');
    });
    server.listen(0, '127.0.0.1', () => console.log('PREVIEW_PORT=' + server.address().port));
  `);
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname.includes('/browser-previews') || url.hostname.endsWith('.preview.localhost')) network.push({ method: response.request().method(), path: url.pathname + url.search, status: response.status() });
  });
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); assert.deepEqual(errors, []); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); }
    finally { await page.unrouteAll({ behavior: 'wait' }); }
    await page.screenshot({ path: join(output, `${name}.png`), fullPage: true });
    console.log(JSON.stringify(results.at(-1)));
  }
  const panel = (name: string) => openWorkbenchPanel(page, name);
  await page.goto(host.url);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Browser preview fixture');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.locator('textarea').waitFor();
  await panel('Terminal');
  const terminal = page.getByRole('region', { name: 'Session terminal', exact: true });
  const pane = page.getByRole('region', { name: 'Secure browser preview', exact: true });
  const interpreter = (await realpath(process.execPath)).replaceAll("'", "'\\''");
  await terminal.getByRole('textbox', { name: 'Command', exact: true }).fill(`'${interpreter}' preview-server.cjs`);
  await terminal.getByRole('button', { name: 'Start foreground command', exact: true }).click();
  const published = terminal.locator('pre').filter({ hasText: /PREVIEW_PORT=\d+/ });
  await published.waitFor().catch(async error => {
    await page.screenshot({ path: join(output, 'terminal-startup.png'), fullPage: true });
    throw new Error(`${String(error)}\n${await terminal.innerText()}`);
  });
  const port = (await published.innerText()).match(/PREVIEW_PORT=(\d+)/)![1];
  const upstream = `http://127.0.0.1:${port}`;
  async function openPreview(path: string) {
    await panel('Terminal');
    await terminal.getByRole('textbox', { name: 'Open local URL safely', exact: true }).fill(upstream + path);
    const response = page.waitForResponse(response => response.url().includes('/browser-previews') && response.request().method() === 'POST');
    await terminal.getByRole('button', { name: 'Open preview', exact: true }).click();
    const result = await response;
    assert.equal(result.status(), 200, await result.text());
    await pane.waitFor();
    return result.json();
  }
  await check('terminal-opens-real-default-preview-origin-and-nested-query', async () => {
    const binding = await openPreview('/nested/page?fixture=1');
    const closePreview = await pane.getByRole('button', { name: 'Close preview', exact: true }).boundingBox();
    const closePanel = await page.getByRole('button', { name: 'Close workspace resource panel', exact: true }).boundingBox();
    assert.ok(closePreview && closePanel);
    assert.ok(closePreview.x + closePreview.width <= closePanel.x || closePreview.y >= closePanel.y + closePanel.height,
      'Close preview must not overlap the workspace panel close target');
    assert.equal(new URL(binding.proxyUrl).port, new URL(host.baseURL).port);
    assert.equal(new URL(binding.proxyUrl).hostname, `${binding.previewId}.preview.localhost`);
    const frame = pane.locator('iframe');
    assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts allow-forms');
    assert.notEqual(await frame.getAttribute('credentialless'), null);
    assert.equal(await frame.getAttribute('referrerpolicy'), 'no-referrer');
    await frame.contentFrame().getByRole('heading', { name: 'Isolated preview content', exact: true }).waitFor();
    await frame.contentFrame().getByText('/nested/page?fixture=1', { exact: true }).waitFor();
  });
  await check('blocked-preview-keeps-isolated-fallback-and-surfaces-real-retry-error', async () => {
    const binding = await openPreview('/blocked');
    assert.equal(binding.status, 'blocked');
    assert.equal(await pane.locator('iframe').count(), 0);
    const link = pane.getByRole('link', { name: 'Open isolated preview tab', exact: true });
    assert.equal(await link.getAttribute('href'), binding.proxyUrl);
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    await page.route('**/sessions/*/browser-previews', async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-preview-fixture' } });
      assert.equal(response.status(), 401); await route.fulfill({ response });
    }, { times: 1 });
    await pane.getByRole('button', { name: 'Retry secure preview', exact: true }).click();
    await pane.getByRole('alert').filter({ hasText: /Unauthorized/i }).waitFor();
    assert.equal(await link.getAttribute('href'), binding.proxyUrl);
  });
  for (const outcome of ['pending', 'failure'] as const) await check(`retry-${outcome}-survives-an-unrelated-terminal-poll`, async () => {
    const pollArrived = Promise.withResolvers<void>(), releasePoll = Promise.withResolvers<void>();
    const retryArrived = Promise.withResolvers<void>(), releaseRetry = Promise.withResolvers<void>();
    let requests = 0;
    await page.route('**/sessions/*/operations?*', async route => {
      const response = await route.fetch(); pollArrived.resolve();
      await bounded(releasePoll.promise); await route.fulfill({ response });
    }, { times: 1 });
    try {
      await openPreview('/blocked');
      await bounded(pollArrived.promise);
      await page.route('**/sessions/*/browser-previews', async route => {
        requests++;
        const response = await route.fetch(outcome === 'failure'
          ? { headers: { ...route.request().headers(), authorization: 'Bearer invalid-preview-fixture' } } : {});
        retryArrived.resolve();
        if (outcome === 'pending') await bounded(releaseRetry.promise);
        await route.fulfill({ response });
      });
      await pane.getByRole('button', { name: 'Retry secure preview', exact: true }).click();
      await bounded(retryArrived.promise);
      const alert = pane.getByRole('alert').filter({ hasText: /Unauthorized/i });
      if (outcome === 'failure') await alert.waitFor();
      const pollSettled = page.waitForResponse(response => /\/operations\?/.test(response.url()));
      releasePoll.resolve(); await pollSettled;
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      if (outcome === 'pending') {
        const retry = pane.getByRole('button', { name: 'Retrying secure preview…', exact: true });
        assert.equal(await retry.isDisabled(), true);
        await retry.evaluate(node => (node as HTMLButtonElement).click());
        assert.equal(requests, 1);
      } else await alert.waitFor();
    } finally { releasePoll.resolve(); releaseRetry.resolve(); }
    await pane.getByRole('button', { name: 'Retry secure preview', exact: true }).waitFor();
  });
  await check('retry-is-busy-without-duplicate-request-and-recovers-real-frame', async () => {
    await writeFile(join(host.workspace, 'allow-preview'), 'owned fixture control');
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let requests = 0;
    await page.route('**/sessions/*/browser-previews', async route => {
      requests++;
      const response = await route.fetch(); arrived.resolve();
      await bounded(release.promise); await route.fulfill({ response });
    });
    try {
      await pane.getByRole('button', { name: 'Retry secure preview', exact: true }).evaluate(node => {
        (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click();
      });
      await bounded(arrived.promise);
      const retry = pane.getByRole('button', { name: 'Retrying secure preview…', exact: true });
      await retry.waitFor(); assert.equal(await retry.isDisabled(), true);
      assert.equal(requests, 1);
    } finally { release.resolve(); }
    await pane.locator('iframe').contentFrame().getByRole('heading', { name: 'Isolated preview content', exact: true }).waitFor();
    await pane.getByRole('alert').waitFor({ state: 'hidden' });
    assert.equal(requests, 1);
  });
  await check('close-preview-removes-frame-without-stopping-session-process', async () => {
    await pane.getByRole('button', { name: 'Close preview', exact: true }).click();
    assert.equal(await pane.locator('iframe').count(), 0);
    await pane.getByText('Start a Session process, then open its local HTTP URL from Terminal.', { exact: true }).waitFor();
    const sessionId = new URL(page.url()).searchParams.get('session');
    const operations = await host.request(`/sessions/${sessionId}/operations`);
    assert.equal(operations.operations.some((item: { operation: { state: string } }) => item.operation.state === 'running'), true);
  });
  await check('closing-a-pending-retry-does-not-reopen-preview-on-late-response', async () => {
    await unlink(join(host.workspace, 'allow-preview'));
    await openPreview('/blocked');
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    await page.route('**/sessions/*/browser-previews', async route => {
      const response = await route.fetch(); arrived.resolve();
      await bounded(release.promise); await route.fulfill({ response });
    });
    try {
      await pane.getByRole('button', { name: 'Retry secure preview', exact: true }).click();
      await bounded(arrived.promise);
      await pane.getByRole('button', { name: 'Close preview', exact: true }).click();
      const settled = page.waitForResponse(response => response.url().includes('/browser-previews'));
      release.resolve(); await settled;
      await pane.getByText('Start a Session process, then open its local HTTP URL from Terminal.', { exact: true }).waitFor();
      assert.equal(await pane.locator('iframe').count(), 0);
      assert.equal(await pane.getByRole('button', { name: 'Close preview', exact: true }).count(), 0);
    } finally { release.resolve(); }
  });
  await check('terminal-output-remains-visible-after-idle-polls-and-process-cancel', async () => {
    await panel('Terminal');
    await published.waitFor();
    for (let index = 0; index < 2; index++) {
      await page.waitForResponse(response => /\/operations\/[^/?]+\?/.test(response.url()) && response.request().method() === 'GET');
      await published.waitFor();
    }
    await terminal.getByRole('button', { name: 'Cancel process', exact: true }).click();
    await terminal.getByText('Cancelled', { exact: true }).waitFor();
    await terminal.getByText('Untrusted terminal output', { exact: true }).click();
    await published.waitFor();
  });
  assert.deepEqual(errors, [], 'No unhandled browser errors');
  completed = true;
} catch (error) { results.push({ name: 'startup-or-exception', passed: false, detail: String(error) }); }
finally {
  for (const cleanup of [() => browser?.close(), () => fixture?.close()]) {
    try { await cleanup(); } catch (error) { completed = false; results.push({ name: 'cleanup', passed: false, detail: String(error) }); }
  }
  await writeFile(join(output, 'network.json'), JSON.stringify(network, null, 2));
  await writeFile(join(output, 'results.json'), JSON.stringify({ suite: 'browser-preview', source: fixture?.source, completed, results }, null, 2));
}
if (!completed || results.some(result => !result.passed)) process.exitCode = 1;
