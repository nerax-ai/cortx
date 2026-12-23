import { chromium, type Browser, type Page } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/extensions');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser({ uiExtensions: true, deferUiExtensions: true, production: true });
const state = fixture.extensions!.state;
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let browser: Browser | undefined;
let page: Page | undefined;
const errors: string[] = [];
async function until(check: () => boolean) {
  const deadline = Date.now() + 6000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), 'fixture condition did not settle');
}
async function bounded<T>(promise: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Extension fixture gate timed out')), 10_000); })]); }
  finally { clearTimeout(timer); }
}
try {
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const ui = page;
  ui.setDefaultTimeout(6000);
  ui.on('pageerror', error => errors.push(error.message));
  await ui.addInitScript(() => {
    const effects: Array<{ kind: string; phase: string }> = [];
    const blobs = new Set<string>();
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = create(blob); blobs.add(url); return url; };
    URL.revokeObjectURL = url => { blobs.delete(url); revoke(url); };
    Object.assign(window, { fixtureUiEffects: effects, fixtureBlobUrls: blobs });
    document.addEventListener('fixture-ui-effect', event => effects.push((event as CustomEvent).detail));
  });
  let assetPath = '';
  ui.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.includes('/ui/assets/')) assetPath = url.pathname;
    assert.ok(!url.searchParams.has('token') && !url.searchParams.has('apiKey'));
  });
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); await ui.screenshot({ path: resolve(output, `${name}.png`), fullPage: true }); }
    console.log(JSON.stringify(results.at(-1)));
  }
  await ui.goto(fixture.url);
  await ui.getByRole('textbox', { name: 'Session title', exact: true }).fill('Extension session');
  await ui.getByRole('button', { name: 'Start Session', exact: true }).click();
  await ui.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  const sessionUrl = ui.url();
  const sessionId = new URL(sessionUrl).searchParams.get('session')!;
  async function conversation() {
    await ui.getByRole('button', { name: 'Back to session', exact: true }).click();
    await ui.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  }
  async function management() {
    await ui.getByRole('button', { name: 'Capabilities', exact: true }).click();
    const closed = card().locator(':scope > details:not([open]) > summary').first();
    await card().waitFor();
    if (await closed.isVisible()) await closed.click();
  }
  async function panel() {
    await ui.getByRole('button', { name: 'Open workspace panels', exact: true }).click();
    await ui.getByRole('button', { name: /^External panel(?: open)?$/ }).click();
  }
  const card = () => ui.getByRole('article', { name: 'plugin UI fixture', exact: true });
  await check('enabling-after-server-start-publishes-reviewed-assets-without-reloading', async () => {
    assert.deepEqual((await fixture.request(`/projects/${fixture.projectId}/ui`)).extensions, []);
    assert.equal(await ui.locator('[data-extension]').count(), 0);
    await management();
    await card().getByRole('button', { name: 'Enable generation', exact: true }).click();
    await card().getByRole('button', { name: 'Disable generation', exact: true }).waitFor();
    await conversation();
    assert.equal(new URL(ui.url()).searchParams.get('session'), sessionId);
    assert.equal((await fixture.request(`/projects/${fixture.projectId}/ui`)).extensions.length, 1);
  });
  await check('trusted-extension-panel-loads-real-assets-and-executes-its-command', async () => {
    await panel();
    await ui.getByText(`External panel: ${sessionId}`, { exact: true }).waitFor();
    await ui.getByText('CSS asset loaded', { exact: true }).waitFor();
    const color = await ui.locator('.fixture-ui-panel').evaluate(element => getComputedStyle(element).borderLeftColor);
    assert.equal(color, 'rgb(34, 139, 94)');
    assert.ok(await ui.evaluate(() => (window as unknown as { fixtureBlobUrls: Set<string> }).fixtureBlobUrls.size > 0));
    const before = state.calls;
    await ui.getByRole('button', { name: 'Run external command', exact: true }).click();
    await until(() => state.calls === before + 1);
  });
  await check('extension-settings-reactivate-the-original-registry-generation', async () => {
    await ui.getByRole('button', { name: 'Settings', exact: true }).click();
    const before = state.activations;
    await ui.getByRole('button', { name: 'Save extension setting', exact: true }).click();
    await until(() => state.configuration.enabled === true && state.activations > before);
    await ui.getByRole('button', { name: 'Save extension setting', exact: true }).waitFor();
    assert.ok(state.cleanups > 0);
    await conversation();
  });
  await check('host-command-double-click-does-not-run-twice', async () => {
    await ui.getByText('Extension commands', { exact: true }).click();
    state.holdCommands = true;
    const before = state.calls;
    await ui.getByRole('button', { name: '/fixture', exact: true }).evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
    await until(() => state.calls > before);
    await ui.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    assert.equal(state.calls, before + 1);
    assert.equal(await ui.getByRole('button', { name: '/fixture', exact: true }).isDisabled(), true);
  });
  await check('disable-removes-contributions-and-aborts-in-flight-command', async () => {
    const cleanups = state.cleanups;
    await management();
    await card().getByRole('button', { name: 'Disable generation', exact: true }).click();
    await card().getByRole('button', { name: 'Enable generation', exact: true }).waitFor();
    await until(() => state.cleanups > cleanups && state.abortedCalls > 0);
    const directory = await fixture.request(`/projects/${fixture.projectId}/ui`);
    assert.deepEqual(directory.extensions, []);
    assert.deepEqual(directory.commands, []);
    await ui.getByRole('button', { name: 'Settings', exact: true }).click();
    assert.equal(await ui.getByRole('button', { name: 'Save extension setting', exact: true }).count(), 0);
    await conversation();
    assert.equal(await ui.getByRole('button', { name: '/fixture', exact: true }).count(), 0);
    assert.equal(await ui.locator('.fixture-ui-panel').count(), 0);
    await ui.waitForFunction(() => (window as unknown as { fixtureBlobUrls: Set<string> }).fixtureBlobUrls.size === 0);
    const effects = await ui.evaluate(() => (window as unknown as { fixtureUiEffects: Array<{ kind: string; phase: string }> }).fixtureUiEffects);
    assert.equal(effects.filter(item => item.kind === 'panel' && item.phase === 'mounted').length,
      effects.filter(item => item.kind === 'panel' && item.phase === 'disposed').length);
    assert.ok(assetPath, 'actual browser requested a granted asset');
    const denied = await fetch(`${fixture.baseURL}${assetPath}`, { headers: { Authorization: `Bearer ${fixture.apiKey}` } });
    assert.ok([404, 409, 410].includes(denied.status));
  });
  await check('a-delayed-asset-cannot-resurrect-a-disabled-extension', async () => {
    await management();
    await card().getByRole('button', { name: 'Enable generation', exact: true }).click();
    await card().getByRole('button', { name: 'Disable generation', exact: true }).waitFor();
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await ui.route('**/ui/assets/**/theme/*', async route => {
      const response = await route.fetch(); arrived.resolve();
      await bounded(release.promise);
      await route.fulfill({ response }).catch(() => undefined); // Revocation may already abort this request.
    });
    try {
      await conversation(); await panel(); await bounded(arrived.promise);
      await management();
      await card().getByRole('button', { name: 'Disable generation', exact: true }).click();
      await card().getByRole('button', { name: 'Enable generation', exact: true }).waitFor();
    } finally { release.resolve(); await ui.unrouteAll({ behavior: 'wait' }); }
    await conversation();
    await ui.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    assert.equal(await ui.locator('.fixture-ui-panel').count(), 0);
    await ui.waitForFunction(() => (window as unknown as { fixtureBlobUrls: Set<string> }).fixtureBlobUrls.size === 0);
  });
  await check('reenable-restores-panel-and-factory-failure-leaves-the-host-usable', async () => {
    state.holdCommands = false;
    await management();
    await card().getByRole('button', { name: 'Enable generation', exact: true }).click();
    await card().getByRole('button', { name: 'Disable generation', exact: true }).waitFor();
    await conversation(); await panel();
    await ui.getByRole('button', { name: 'Run external command', exact: true }).waitFor();
    const failed = new URL(sessionUrl); failed.searchParams.set('mode', 'failure');
    await ui.goto(failed.href);
    await panel();
    await ui.getByText('Extension panel unavailable', { exact: true }).waitFor();
    await ui.locator('textarea').fill('NO_REASONING after extension failure');
    await ui.getByRole('button', { name: 'Send', exact: true }).click();
    await until(() => fixture.runs.length > 0);
    fixture.runs.at(-1)!.release();
    await until(() => fixture.runs.at(-1)!.finished);
    await management();
    await card().waitFor();
  });
  await check('uninstall-removes-the-extension-without-removing-sessions-or-project-files', async () => {
    await management();
    await card().getByRole('button', { name: 'Uninstall', exact: true }).click();
    await card().waitFor({ state: 'hidden' });
    const directory = await fixture.request(`/projects/${fixture.projectId}/ui`);
    assert.deepEqual(directory.extensions, []);
    assert.deepEqual(directory.commands, []);
    assert.equal((await fixture.request(`/sessions/${sessionId}`)).session.id, sessionId);
    assert.equal(await Bun.file(`${fixture.workspace}/example.txt`).text(), 'original fixture bytes\n');
    await conversation();
    assert.equal(await ui.locator('[data-extension]').count(), 0);
    assert.equal(state.activations, state.cleanups);
  });
  assert.deepEqual(errors, []);
} catch (error) {
  results.push({ name: 'suite-completion', passed: false, detail: `${String(error)}; browser errors: ${JSON.stringify(errors)}` });
  console.log(JSON.stringify(results.at(-1)));
  await page?.screenshot({ path: resolve(output, 'suite-failure.png'), fullPage: true });
} finally {
  try { await browser?.close(); } finally {
    try { await fixture.close(); } finally { await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'extensions', source: fixture.source, results }, null, 2)); }
  }
}
if (results.some(result => !result.passed)) process.exitCode = 1;
