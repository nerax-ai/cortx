import { chromium, type Browser } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/admin');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser({ firstRun: true, production: true });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Administration fixture gate timed out')), 10_000); })]); }
  finally { clearTimeout(timer); }
}
let browser: Browser | undefined;
try {
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true }); }
    console.log(JSON.stringify(results.at(-1)));
  }
  async function providerForm(id: string, use = '@cortx-test/workbench-provider/main') {
    await page.getByLabel('Provider ID', { exact: true }).fill(id);
    await page.getByLabel('Display name', { exact: true }).fill(id);
    await page.getByLabel('Provider package', { exact: true }).fill(use);
    await page.getByLabel('API endpoint', { exact: true }).fill(fixture.baseURL);
    await page.getByLabel('Upstream model ID', { exact: true }).fill('fixture-model');
    await page.getByLabel('Credential', { exact: true }).fill('owned-test-credential');
  }
  await page.goto(fixture.url);
  await check('first-provider-uses-the-normal-management-route-and-submits-once', async () => {
    await page.getByRole('heading', { name: 'Connect your first Provider' }).waitFor();
    assert.equal(await page.getByRole('dialog', { name: 'Capabilities and Settings' }).count(), 0);
    assert.equal(new URL(page.url()).hash, '#/capabilities');
    await providerForm('failed-first', '@cortx-test/missing/main');
    await page.getByRole('button', { name: 'Validate and continue', exact: true }).click();
    await page.locator('form').filter({ has: page.getByLabel('Provider ID', { exact: true }) }).getByRole('alert').waitFor();
    assert.equal(await page.getByLabel('Provider ID', { exact: true }).inputValue(), 'failed-first');
    assert.equal(await page.getByLabel('Credential', { exact: true }).inputValue(), '');
    await providerForm('fixture');
    await page.getByLabel('Upstream model ID', { exact: true }).fill('missing-model');
    await page.getByRole('button', { name: 'Validate and continue', exact: true }).click();
    await page.locator('form').filter({ has: page.getByLabel('Provider ID', { exact: true }) }).getByRole('alert').waitFor();
    assert.equal(await page.getByRole('article', { name: 'provider fixture', exact: true }).count(), 0);
    assert.equal(fixture.providerProbes, 0, 'An invalid model must not publish a healthy Provider');
    await providerForm('fixture');
    let requests = 0;
    await page.route('**/admin/commands', async route => { requests++; await route.continue(); });
    await page.getByRole('button', { name: 'Validate and continue', exact: true }).evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
    await page.getByRole('article', { name: 'provider fixture', exact: true }).waitFor();
    assert.equal(requests, 1);
    assert.equal(fixture.providerProbes, 1, 'The real Synax candidate completed one generation probe before publication');
    await page.unrouteAll({ behavior: 'wait' });
  });
  await check('a-second-provider-can-be-added-and-failed-entry-retains-the-form-not-the-secret', async () => {
    await page.getByRole('button', { name: 'Add Provider', exact: true }).click();
    await providerForm('second');
    await page.getByRole('button', { name: 'Validate and continue', exact: true }).click();
    await page.getByRole('article', { name: 'provider second', exact: true }).waitFor();
    await page.getByRole('article', { name: 'provider fixture', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Add Provider', exact: true }).click();
    await providerForm('broken', '@cortx-test/missing/main');
    await page.getByRole('button', { name: 'Validate and continue', exact: true }).click();
    await page.locator('form').filter({ has: page.getByLabel('Provider ID', { exact: true }) }).getByRole('alert').waitFor();
    assert.equal(await page.getByLabel('Credential', { exact: true }).inputValue(), '');
    assert.equal(await page.getByLabel('Provider ID', { exact: true }).inputValue(), 'broken');
    assert.equal(await page.getByRole('article', { name: 'provider broken', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Close Provider form', exact: true }).click();
  });
  await check('search-and-type-filter-combine-and-clear-without-showing-credentials', async () => {
    const search = page.getByRole('searchbox', { name: 'Search capabilities' });
    const type = page.getByLabel('Filter by type');
    await search.fill('FiXTUre');
    await type.selectOption('provider');
    const card = page.getByRole('article', { name: 'provider fixture', exact: true });
    await card.waitFor();
    assert.equal(await card.getByLabel('Endpoint for fixture').isVisible(), false);
    assert.equal(await page.getByRole('article', { name: 'provider second', exact: true }).count(), 0);
    await type.selectOption('connector');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    assert.equal(await search.inputValue(), '');
    assert.equal(await type.inputValue(), 'all');
    await page.getByRole('article', { name: 'provider second', exact: true }).waitFor();
  });
  await check('changing-provider-destination-needs-explicit-credential-reuse-confirmation', async () => {
    const card = page.getByRole('article', { name: 'provider fixture', exact: true });
    await card.locator('summary').first().click();
    const endpoint = card.getByLabel('Endpoint for fixture', { exact: true });
    await endpoint.fill(`${fixture.baseURL}/v2`);
    const save = card.getByRole('button', { name: 'Save Provider settings', exact: true });
    assert.equal(await save.isDisabled(), true);
    const confirmation = card.getByRole('checkbox', { name: 'Reuse the saved credential at this new destination', exact: true });
    await confirmation.check();
    assert.equal(await save.isDisabled(), false);
    await endpoint.fill(`${fixture.baseURL}/v3`);
    assert.equal(await confirmation.isChecked(), false);
    assert.equal(await save.isDisabled(), true);
    await endpoint.fill(fixture.baseURL);
    assert.equal(await save.isDisabled(), false);
  });
  await check('settings-keeps-complete-diagnostics-and-does-not-clear-a-draft-for-a-failed-operation', async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('heading', { name: 'Recovery and compatibility', exact: true }).waitFor();
    await page.getByText('Credentials use an ephemeral loopback development key and will not survive a process restart.', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Setting key').isVisible(), false);
    await page.locator('summary').filter({ hasText: 'Advanced settings' }).click();
    await page.getByRole('button', { name: 'Global', exact: true }).click();
    await page.getByText('Write an explicit value at global.', { exact: false }).waitFor();
    await page.getByLabel('Setting key', { exact: true }).fill('retained');
    await page.getByLabel('Setting value', { exact: true }).fill('draft');
    // Exercise the accepted-but-failed result branch without claiming a real
    // backend failure. The underlying request still uses the actual Admin API.
    await page.route('**/admin/commands', async route => {
      const response = await route.fetch();
      const body = await response.json();
      const result = body.result ?? body;
      assert.equal(result.kind, 'completed');
      result.operation.state = 'failed';
      await route.fulfill({ response, json: body });
    }, { times: 1 });
    await page.getByRole('button', { name: 'Save override', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'is failed' }).waitFor();
    assert.equal(await page.getByLabel('Setting key', { exact: true }).inputValue(), 'retained');
    assert.equal(await page.getByLabel('Setting value', { exact: true }).inputValue(), 'draft');
  });
  await check('late-global-setting-completion-cannot-clear-a-project-draft-or-relabel-inventory', async () => {
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    await page.route('**/admin/commands', async route => {
      const response = await route.fetch(); arrived.resolve(); await gate.promise;
      try { await route.fulfill({ response }); } finally { delivered.resolve(); }
    }, { times: 1 });
    try {
      await page.getByLabel('Setting key', { exact: true }).fill('late-global');
      await page.getByRole('button', { name: 'Save override', exact: true }).click();
      await bounded(arrived.promise);
      await page.getByRole('button', { name: 'Project', exact: true }).click();
      await page.getByText(`Write an explicit value at project ${fixture.projectId}.`, { exact: false }).waitFor();
      await page.getByLabel('Setting key', { exact: true }).fill('project-draft');
      await page.getByLabel('Setting value', { exact: true }).fill('keep me');
      gate.resolve(); await bounded(delivered.promise);
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await page.getByLabel('Setting key', { exact: true }).inputValue(), 'project-draft');
      assert.equal(await page.getByLabel('Setting value', { exact: true }).inputValue(), 'keep me');
      await page.getByText(`Write an explicit value at project ${fixture.projectId}.`, { exact: false }).waitFor();
    } finally { gate.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  await check('same-scope-refresh-preserves-settings-drafts-on-success-and-failure', async () => {
    for (const failure of [false, true]) {
      await page.getByLabel('Setting key', { exact: true }).fill('unsaved-key');
      await page.getByLabel('Setting value', { exact: true }).fill('unsaved-value');
      if (failure) await page.route('**/admin/inventory?*', route => route.abort('failed'), { times: 1 });
      await page.getByRole('button', { name: 'Refresh settings', exact: true }).click();
      if (failure) await page.getByRole('alert').first().waitFor();
      await page.getByText('Loading scoped settings…', { exact: true }).waitFor({ state: 'hidden' });
      await page.getByLabel('Setting key', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Setting key', { exact: true }).inputValue(), 'unsaved-key');
      assert.equal(await page.getByLabel('Setting value', { exact: true }).inputValue(), 'unsaved-value');
    }
  });
  await check('refresh-during-a-command-cannot-leave-the-successful-inventory-invisible', async () => {
    await page.getByRole('button', { name: 'Refresh settings', exact: true }).click();
    await page.getByText('Loading scoped settings…', { exact: true }).waitFor({ state: 'hidden' });
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    await page.route('**/admin/commands', async route => { arrived.resolve(); await gate.promise; await route.continue(); }, { times: 1 });
    try {
      await page.getByLabel('Setting key', { exact: true }).fill('committed-after-refresh');
      await page.getByLabel('Setting value', { exact: true }).fill('visible');
      await page.getByRole('button', { name: 'Save override', exact: true }).click();
      await bounded(arrived.promise);
      await page.getByRole('button', { name: 'Refresh settings', exact: true }).click();
      await page.getByText('Loading scoped settings…', { exact: true }).waitFor({ state: 'hidden' });
      gate.resolve();
      await page.getByText('committed-after-refresh', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Setting key', { exact: true }).inputValue(), '');
    } finally { gate.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  await check('configured-provider-can-return-home-start-a-session-and-stream', async () => {
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('After Provider setup');
    await page.getByRole('button', { name: 'Start Session', exact: true }).click();
    await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    await page.locator('textarea').fill('Provider setup completed');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('Partial reply for Provider setup completed', { exact: true }).waitFor();
    assert.equal(fixture.runs.at(-1)?.finished, false);
    fixture.runs.at(-1)!.release();
    await page.getByText('Partial reply for Provider setup completed — complete', { exact: true }).waitFor();
  });
  await check('provider-disable-withdraws-model-and-enable-probes-before-restoring-it', async () => {
    await page.getByRole('button', { name: 'Capabilities', exact: true }).click();
    const card = page.getByRole('article', { name: 'provider fixture', exact: true });
    await card.locator('summary').first().click();
    const models = async () => JSON.stringify(await fixture.request('/models'));
    assert.ok((await models()).includes('fixture/fixture-model'));
    await card.getByRole('button', { name: 'Disable', exact: true }).click();
    await card.getByRole('button', { name: 'Enable', exact: true }).waitFor();
    assert.equal((await models()).includes('fixture/fixture-model'), false);
    const probes = fixture.providerProbes;
    await card.getByRole('button', { name: 'Enable', exact: true }).click();
    await card.getByRole('button', { name: 'Disable', exact: true }).waitFor();
    assert.equal(fixture.providerProbes, probes + 1);
    assert.ok((await models()).includes('fixture/fixture-model'));
  });
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  await page.screenshot({ path: resolve(output, 'admin-complete.png'), fullPage: true });
} finally {
  try { await browser?.close(); }
  finally {
    try { await fixture.close(); }
    finally { await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'admin', source: fixture.source, results }, null, 2)); }
  }
}
if (results.some(result => !result.passed)) process.exitCode = 1;
