import { chromium, type Browser, type Page } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/plugins');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser();
const source = join(fixture.workspace, 'ops-plugin');
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let browser: Browser | undefined;
let currentPage: Page | undefined;
const errors: string[] = [];
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Plugin fixture gate timed out')), 10_000); })]); }
  finally { clearTimeout(timer); }
}
try {
  await mkdir(join(source, '.claude-plugin'), { recursive: true });
  await mkdir(join(source, 'skills', 'inspect'), { recursive: true });
  await mkdir(join(source, 'agents'), { recursive: true });
  await writeFile(join(source, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'ops-browser', version: '1.0.0' }));
  await writeFile(join(source, 'skills', 'inspect', 'SKILL.md'), '---\nname: inspect\ndescription: Inspect the owned test workspace\n---\nOnly inspect the owned workspace.');
  await writeFile(join(source, 'agents', 'inspector.md'), '---\nname: inspector\ndescription: Inspect an owned fixture\ntools: []\n---\nRead-only inspection of the fixture.');
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  currentPage = page;
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true }); }
    console.log(JSON.stringify(results.at(-1)));
  }
  await page.goto(fixture.url);
  await page.getByRole('button', { name: 'Capabilities', exact: true }).click();
  await page.getByRole('button', { name: 'Agent Plugins', exact: true }).click();
  const manager = page.getByRole('region', { name: 'Agent Plugins', exact: true });
  let pluginId = '';
  await check('install-a-claude-plugin-once-without-trusting-it', async () => {
    await manager.getByLabel('Agent Plugin source', { exact: true }).fill(source);
    let installs = 0;
    await page.route('**/agent-plugins/install', async route => { installs++; await route.continue(); });
    await manager.getByRole('button', { name: 'Install pinned snapshot', exact: true }).evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
    await manager.getByRole('article').first().waitFor();
    await manager.getByRole('status').waitFor();
    await page.unrouteAll({ behavior: 'wait' });
    const { plugins } = await fixture.request('/agent-plugins');
    assert.equal(installs, 1);
    assert.equal(plugins.length, 1);
    pluginId = plugins[0].id;
    assert.equal(plugins[0].format, 'claude');
    assert.equal(plugins[0].trusted, false);
    assert.match(plugins[0].fingerprint, /^sha256:/);
    assert.deepEqual(plugins[0].resources.map((r: { kind: string }) => r.kind).sort(), ['agent', 'skill']);
  });
  // Resolve the existing owned install even when a previous assertion fails,
  // so later independent checks still diagnose their own paths.
  pluginId ||= (await fixture.request('/agent-plugins')).plugins[0]?.id ?? '';
  const card = () => manager.getByRole('article', { name: `Agent Plugin ${pluginId}`, exact: true });
  await check('trust-selection-and-enablement-project-the-authoritative-plugin', async () => {
    page.once('dialog', dialog => { assert.match(dialog.message(), /sha256:/); void dialog.accept(); });
    await card().getByRole('button', { name: 'Trust current content', exact: true }).click();
    await card().getByRole('heading').filter({ hasText: 'Current content trusted' }).waitFor();
    await card().getByText('Select resources', { exact: false }).click();
    await card().getByRole('button', { name: 'Select none', exact: true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('[aria-label^="Agent Plugin "] input[type="checkbox"]')].every(node => !(node as HTMLInputElement).checked));
    assert.deepEqual((await fixture.request('/agent-plugins')).plugins[0].selection, []);
    await card().getByRole('button', { name: 'All (including future additions)', exact: true }).click();
    await card().getByRole('button', { name: 'Disable', exact: true }).click();
    await card().getByRole('button', { name: 'Enable', exact: true }).waitFor();
    assert.equal((await fixture.request('/agent-plugins')).plugins[0].enabled, false);
    await card().getByRole('button', { name: 'Enable', exact: true }).click();
    await card().getByRole('button', { name: 'Disable', exact: true }).waitFor();
    await card().getByRole('button', { name: 'Revoke trust', exact: true }).click();
    await card().getByRole('heading').filter({ hasText: 'No valid trust' }).waitFor();
  });
  await check('a-model-read-failure-does-not-hide-a-completed-plugin-change', async () => {
    await page.route('**/models', async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-owned-fixture' } });
      assert.equal(response.status(), 401);
      await route.fulfill({ response });
    });
    try {
      await card().getByRole('button', { name: 'Disable', exact: true }).click();
      await card().getByRole('button', { name: 'Enable', exact: true }).waitFor();
      await manager.getByRole('alert').filter({ hasText: 'The operation completed, but inventory refresh failed' }).waitFor();
      assert.equal((await fixture.request('/agent-plugins')).plugins[0].enabled, false);
    } finally { await page.unrouteAll({ behavior: 'wait' }); }
    await card().getByRole('button', { name: 'Enable', exact: true }).click();
    await card().getByRole('button', { name: 'Disable', exact: true }).waitFor();
    await manager.getByRole('alert').waitFor({ state: 'hidden' });
  });
  await check('a-failed-old-session-selection-cannot-enable-the-plugin-in-another-session', async () => {
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    async function createSession(title: string) {
      await page.getByRole('textbox', { name: 'Session title', exact: true }).fill(title);
      await page.getByRole('button', { name: 'Start Session', exact: true }).click();
      await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
      return new URL(page.url()).searchParams.get('session')!;
    }
    const a = await createSession('Plugin session A');
    async function openResources() {
      const toggle = page.getByRole('button', { name: 'Open Agent resources', exact: true });
      if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
    }
    await openResources();
    const pluginButton = () => page.getByRole('button').filter({ hasText: 'ops-browser' }).filter({ hasText: 'resources' });
    let selections = 0;
    const readArrived = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    await page.route(`**/sessions/${a}`, async route => {
      if (route.request().method() === 'PATCH') {
        selections++;
        const response = await route.fetch();
        // Force the real summary feed ahead of the PATCH result, leaving the
        // authoritative GET in flight after the command has succeeded.
        await bounded(readArrived.promise);
        return route.fulfill({ response });
      }
      readArrived.resolve();
      await bounded(releaseRead.promise);
      return route.continue();
    });
    try {
      const selected = page.waitForResponse(response => new URL(response.url()).pathname === `/sessions/${a}` && response.request().method() === 'PATCH');
      await pluginButton().evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
      assert.equal((await selected).status(), 200);
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await pluginButton().isDisabled(), true, 'selection must await complete readback after SSE overtakes PATCH');
    } finally { releaseRead.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
    assert.equal(selections, 1);
    assert.deepEqual((await fixture.request(`/sessions/${a}`)).session.plugins, [pluginId]);
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(node => node.textContent?.includes('ops-browser') && node.querySelector('.cortx-selected')));
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Cortx Home', exact: true }).click();
    const b = await createSession('Plugin session B');
    await page.getByRole('complementary', { name: 'Projects and sessions' }).getByRole('button', { name: /^Plugin session A / }).click();
    await page.waitForURL(url => url.searchParams.get('session') === a);
    const arrived = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    await page.route(`**/sessions/${a}`, async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-owned-fixture' } });
      assert.equal(response.status(), 401); arrived.resolve(); await gate.promise;
      try { await route.fulfill({ response }); } finally { delivered.resolve(); }
    });
    try {
      await openResources();
      await pluginButton().click();
      await bounded(arrived.promise);
      await page.keyboard.press('Escape');
      await page.getByRole('complementary', { name: 'Projects and sessions' }).getByRole('button', { name: /^Plugin session B / }).click();
      await page.waitForURL(url => url.searchParams.get('session') === b);
      gate.resolve(); await bounded(delivered.promise);
      await openResources();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await pluginButton().locator('.cortx-selected').count(), 0);
      assert.deepEqual((await fixture.request(`/sessions/${b}`)).session.plugins ?? [], []);
    } finally { gate.resolve(); await page.unrouteAll({ behavior: 'wait' }); await page.keyboard.press('Escape'); }
  });
  await check('resource-selector-closes-with-escape-and-restores-keyboard-focus', async () => {
    const toggle = page.getByRole('button', { name: 'Open Agent resources', exact: true });
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
    await page.keyboard.press('Escape');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
  });
  await check('an-installed-agent-can-be-selected-and-launched-with-a-real-stream', async () => {
    const oldSession = new URL(page.url()).searchParams.get('session');
    await page.getByRole('button', { name: 'Open Agent resources', exact: true }).click();
    const { agents } = await fixture.request('/agents');
    const agent = agents.find((entry: { plugin: string }) => entry.plugin === pluginId);
    assert.ok(agent);
    await page.getByTitle(`${pluginId}/${agent.id}`, { exact: true }).click();
    await page.locator('textarea').fill('Inspect owned fixture with Agent');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('Partial reply for Inspect owned fixture with Agent', { exact: true }).waitFor();
    assert.equal(fixture.runs.at(-1)?.finished, false);
    await page.waitForURL(url => url.searchParams.get('session') !== oldSession && url.hash === `#/session/${url.searchParams.get('session')}`);
    const currentSession = new URL(page.url()).searchParams.get('session');
    assert.ok(currentSession && currentSession !== oldSession);
    const current = (await fixture.request(`/sessions/${currentSession}`)).session;
    assert.ok(current.plugins.includes(pluginId));
    assert.equal(current.agent, agent.id);
    fixture.runs.at(-1)!.release();
    await page.getByText('Partial reply for Inspect owned fixture with Agent — complete', { exact: true }).waitFor();
    await page.reload();
    await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    await page.getByText('Partial reply for Inspect owned fixture with Agent — complete', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('session'), currentSession);
    assert.equal(new URL(page.url()).hash, `#/session/${currentSession}`);
  });
  await check('late-agent-registration-cannot-steal-navigation', async () => {
    for (const destination of ['settings', 'session', 'return'] as const) {
      await page.getByRole('complementary', { name: 'Projects and sessions' }).getByRole('button', { name: /^Plugin session B / }).click();
      const original = new URL(page.url()).searchParams.get('session')!;
      const { agents } = await fixture.request('/agents');
      const agent = agents.find((entry: { plugin: string }) => entry.plugin === pluginId);
      const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let launched = '';
      await page.route(`**/projects/${fixture.projectId}/sessions`, async route => {
        if (route.request().method() !== 'POST') return route.continue();
        launched = route.request().postDataJSON().sessionId;
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        arrived.resolve(); await bounded(release.promise);
        await route.fulfill({ response });
      });
      try {
        await page.getByRole('button', { name: 'Open Agent resources', exact: true }).click();
        await page.getByTitle(`${pluginId}/${agent.id}`, { exact: true }).click();
        await page.locator('textarea').fill(`Late Agent ${destination}`);
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await bounded(arrived.promise);
        if (destination === 'session') {
          await page.getByRole('complementary', { name: 'Projects and sessions' }).getByRole('button', { name: /^Plugin session A / }).click();
          await page.waitForURL(url => url.searchParams.get('session') !== original);
        } else {
          await page.getByRole('button', { name: 'Settings', exact: true }).click();
          await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
          if (destination === 'return') {
            await page.goBack();
            await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
          }
        }
        const selection = page.url();
        const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/agents');
        release.resolve(); await (await refreshed).finished();
        await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        assert.equal(page.url(), selection, `${destination}: late launch must preserve the user's navigation`);
        assert.notEqual(new URL(page.url()).searchParams.get('session'), launched);
        assert.ok((await fixture.request(`/projects/${fixture.projectId}/sessions`)).sessions.some((entry: { sessionId: string }) => entry.sessionId === launched));
        fixture.runs.at(-1)!.release();
        if (destination === 'settings') await page.getByRole('button', { name: 'Back to session', exact: true }).click();
      } finally { release.resolve(); fixture.runs.at(-1)?.release(); await page.unrouteAll({ behavior: 'wait' }); }
    }
  });
  await check('snapshot-update-revokes-old-fingerprint-trust-and-uninstall-keeps-the-source', async () => {
    await page.getByRole('button', { name: 'Capabilities', exact: true }).click();
    await page.getByRole('button', { name: 'Agent Plugins', exact: true }).click();
    page.once('dialog', dialog => void dialog.accept());
    await card().getByRole('button', { name: 'Trust current content', exact: true }).click();
    await card().getByRole('heading').filter({ hasText: 'Current content trusted' }).waitFor();
    const before = (await fixture.request('/agent-plugins')).plugins[0].fingerprint;
    await writeFile(join(source, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'ops-browser', version: '2.0.0' }));
    await card().getByRole('button', { name: 'Update snapshot', exact: true }).click();
    await card().getByRole('heading').filter({ hasText: '2.0.0' }).waitFor();
    const updated = (await fixture.request('/agent-plugins')).plugins[0];
    assert.notEqual(updated.fingerprint, before);
    assert.equal(updated.trusted, false);
    page.once('dialog', dialog => void dialog.accept());
    await card().getByRole('button', { name: 'Uninstall', exact: true }).click();
    await card().waitFor({ state: 'hidden' });
    assert.deepEqual((await fixture.request('/agent-plugins')).plugins, []);
    assert.match(await readFile(join(source, '.claude-plugin', 'plugin.json'), 'utf8'), /2.0.0/);
  });
  assert.deepEqual(errors, []);
} catch (error) {
  results.push({ name: 'suite-completion', passed: false, detail: `${String(error)}; browser errors: ${JSON.stringify(errors)}` });
  console.log(JSON.stringify(results.at(-1)));
  await currentPage?.screenshot({ path: resolve(output, 'suite-failure.png'), fullPage: true });
} finally {
  try { await browser?.close(); } finally {
    try { await fixture.close(); } finally { await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'plugins', source: fixture.source, results }, null, 2)); }
  }
}
if (results.some(result => !result.passed)) process.exitCode = 1;
