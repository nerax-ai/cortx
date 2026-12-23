import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const consumer = process.env.CORTX_OPS_CONSUMER;
if (!consumer) throw new Error('CORTX_OPS_CONSUMER must name the independent consumer from test:ui-composition');
const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/official-ops');
await mkdir(output, { recursive: true });
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let completed = false;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
async function until(check: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!check() && Date.now() < deadline) await new Promise(done => setTimeout(done, 10));
  assert.ok(check(), 'official business telemetry did not settle');
}
try {
  fixture = await startWorkbenchBrowser({ opsConsumer: consumer });
  const ops = fixture.ops!;
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(7000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const effects: Array<{ kind: string; phase: string }> = [];
    Object.assign(window, { officialOpsEffects: effects });
    document.addEventListener('ops-ui-effect', event => effects.push((event as CustomEvent).detail));
  });
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true }); }
    console.log(JSON.stringify(results.at(-1)));
  }
  await page.goto(fixture.url);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Official operations sample');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  async function panel() {
    await page.getByRole('button', { name: 'Open workspace panels', exact: true }).click();
    await page.getByRole('button', { name: /^Operations(?: open)?$/ }).click();
  }
  async function conversation() { await page.getByRole('button', { name: 'Back to session', exact: true }).click(); }
  async function management() {
    await page.getByRole('button', { name: 'Capabilities', exact: true }).click();
    await card().locator('summary').first().click();
  }
  const card = () => page.getByRole('article', { name: 'plugin Read-only ops diagnosis', exact: true });
  await check('official-panel-shadow-css-font-and-command', async () => {
    await panel();
    const root = page.locator('[data-ops-root="overview"]');
    await root.getByRole('heading', { name: 'Operations diagnostic', exact: true }).waitFor();
    assert.equal(await root.getAttribute('data-font-status'), 'loaded');
    await page.waitForFunction(() => {
      const element = document.querySelector('[data-ops-root="overview"]');
      const link = element?.shadowRoot?.querySelector('link');
      const section = element?.shadowRoot?.querySelector('section');
      return !!link?.sheet && !!section && getComputedStyle(section).backgroundColor === 'rgb(32, 36, 44)';
    });
    assert.ok(await root.evaluate(element => {
      const family = (element as HTMLElement).dataset.fontFamily!;
      const style = element.shadowRoot?.querySelector('link');
      return [...document.fonts].some(font => font.family === family && font.status === 'loaded')
        && style?.href.startsWith('blob:') && getComputedStyle(element.shadowRoot!.querySelector('section')!).fontFamily.includes(family);
    }));
    await root.getByRole('button', { name: 'Record status command', exact: true }).click();
    await until(() => ops.snapshot().commandCalls === 1);
  });
  await check('official-settings-reactivate-real-configuration', async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const root = page.locator('[data-ops-root="settings"]');
    await root.getByRole('textbox', { name: 'New target label' }).fill('staging');
    const before = ops.snapshot().activations;
    await root.getByRole('button', { name: 'Apply settings', exact: true }).click();
    await until(() => ops.snapshot().target === 'staging' && ops.snapshot().activations > before);
    assert.ok(ops.snapshot().cleanups > 0);
    await conversation();
  });
  const prompt = 'OPS read-only diagnosis';
  await check('official-tool-and-typed-confirmation-produce-real-report', async () => {
    await page.getByRole('main', { name: 'Conversation workbench' }).locator('textarea').fill(prompt);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Include detailed read-only sample for staging?', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Yes', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await until(() => ops.snapshot().reports.length === 1);
    assert.deepEqual(ops.snapshot().interactions, [{ status: 'answered', value: true }]);
    assert.equal(ops.snapshot().reports[0]!.mode, 'details');
    assert.equal(ops.snapshot().reports[0]!.checks.length, 3);
    assert.ok(ops.snapshot().lifecycleCalls > 0);
    const turn = page.getByRole('region', { name: 'Turn 1', exact: true });
    const tool = turn.getByRole('button', { name: /ops_diagnose/ });
    if (await tool.getAttribute('aria-expanded') === 'false') await tool.click();
    const report = turn.locator('[data-ops-root="report"]');
    await report.getByRole('heading', { name: 'Read-only sample report' }).waitFor();
    assert.match(await report.locator('pre').innerText(), /staging/);
  });
  await check('official-message-renderer-preserves-complete-assistant-text', async () => {
    const response = page.locator('[data-ops-root="message"]');
    await response.getByRole('heading', { name: 'Operations response' }).waitFor();
    await response.getByText(`Tool round completed: ${prompt}`, { exact: true }).waitFor();
    assert.equal(await response.getByText('Waiting for an actual agent message.', { exact: true }).count(), 0);
  });
  await check('official-disable-cleans-fonts-and-restores-default-history', async () => {
    await management();
    await card().getByRole('button', { name: 'Disable generation', exact: true }).click();
    await card().getByRole('button', { name: 'Enable generation', exact: true }).waitFor();
    await conversation();
    await page.getByText(`Tool round completed: ${prompt}`, { exact: true }).waitFor();
    assert.equal(await page.locator('[data-ops-root]').count(), 0);
    await page.waitForFunction(() => [...document.fonts].every(font => !font.family.startsWith('OpsMono_')));
    assert.equal(ops.snapshot().activations, ops.snapshot().cleanups);
  });
  await check('official-reenable-and-uninstall-preserve-session-and-workspace', async () => {
    await management();
    await card().getByRole('button', { name: 'Enable generation', exact: true }).click();
    await card().getByRole('button', { name: 'Disable generation', exact: true }).waitFor();
    await conversation(); await panel();
    await page.locator('[data-ops-root="overview"]').getByRole('heading', { name: 'Operations diagnostic' }).waitFor();
    await management();
    await card().getByRole('button', { name: 'Uninstall', exact: true }).click();
    await card().waitFor({ state: 'hidden' });
    await conversation();
    assert.equal(await page.locator('[data-ops-root]').count(), 0);
    await page.waitForFunction(() => [...document.fonts].every(font => !font.family.startsWith('OpsMono_')));
    assert.equal((await fixture!.request(`/sessions/${sessionId}`)).session.id, sessionId);
    assert.equal(await Bun.file(`${fixture!.workspace}/example.txt`).text(), 'original fixture bytes\n');
    assert.equal(ops.snapshot().activations, ops.snapshot().cleanups);
  });
  assert.deepEqual(errors, []);
  completed = true;
} catch (error) {
  results.push({ name: 'suite-execution', passed: false, detail: String(error) });
} finally {
  try { await browser?.close(); } catch (error) {
    results.push({ name: 'browser-cleanup', passed: false, detail: String(error) });
  }
  try { await fixture?.close(); } catch (error) {
    results.push({ name: 'fixture-cleanup', passed: false, detail: String(error) });
  }
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'official-ops', completed, source: fixture?.source, results }, null, 2));
}
if (!completed || results.some(result => !result.passed)) process.exitCode = 1;
