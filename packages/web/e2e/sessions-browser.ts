import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/sessions');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser({ actionCapabilities: ['process.signal'] });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  const network: Array<{ method: string; path: string; status: number }> = [];
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/sessions') || path.startsWith('/product') || path.startsWith('/projects'))
      network.push({ method: response.request().method(), path, status: response.status() });
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.url);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Managed session');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  assert.ok(sessionId);
  await page.locator('textarea').fill('History retained through lifecycle');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('Partial reply for History retained through lifecycle', { exact: true }).waitFor();
  fixture.runs.at(-1)!.release();
  await page.getByText('Partial reply for History retained through lifecycle — complete', { exact: true }).waitFor();
  async function openProject() {
    if (await page.getByRole('main', { name: 'Conversation workbench' }).isVisible())
      await page.getByRole('complementary', { name: 'Projects and sessions' }).getByRole('button', { name: 'Workbench fixture', exact: true }).click();
    await page.getByRole('heading', { name: 'Workbench fixture', exact: true }).waitFor();
  }
  async function openActions() {
    await openProject();
    await page.getByRole('button', { name: 'Actions for Renamed session', exact: true }).click();
  }
  async function check(name: string, body: () => Promise<void>) {
    try { await body(); results.push({ name, passed: true }); }
    catch (error) {
      results.push({ name, passed: false, detail: String(error) });
      await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });
    }
    console.log(JSON.stringify(results.at(-1)));
  }
  await check('context-original-events-on-demand', async () => {
    await page.getByRole('button', { name: 'Open workspace panels' }).click();
    await page.getByRole('button', { name: 'Context', exact: true }).click();
    const context = page.getByText('Context history', { exact: true });
    await context.click();
    await page.getByText(/Latest input: .* tokens/).waitFor();
    await page.locator('summary').filter({ hasText: /Run 1 · User/ }).first().click();
    await page.locator('pre').filter({ hasText: /^History retained through lifecycle$/ }).waitFor();
    await context.click();
    await page.getByRole('button', { name: 'Close panel', exact: true }).click();
  });
  await check('sidebar-has-keyboard-accessible-session-actions', async () => {
    const actions = page.getByRole('button', { name: 'Actions for Managed session', exact: true });
    await actions.focus();
    await actions.press('Enter');
    for (const name of ['Rename', 'Pin', 'Duplicate', 'Fork with history', 'Export', 'Archive', 'Move to trash', 'Delete permanently']) await page.getByRole('menuitem', { name, exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Rename');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.getByRole('menuitem', { name: 'Pin', exact: true }).evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Actions for Managed session');
    await actions.press('Enter');
    await page.screenshot({ path: resolve(output, 'session-actions.png'), fullPage: true });
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Rename Managed session' });
    await dialog.getByRole('textbox').fill('Renamed session');
    await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Actions for Renamed session', exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Actions for Renamed session');
  });
  await check('project-archive-search-restore-keeps-history', async () => {
    await page.getByRole('complementary', { name: 'Projects and sessions' }).getByRole('button', { name: 'Workbench fixture', exact: true }).click();
    const title = await page.getByRole('main').locator('article').first().getByRole('button').first().innerText();
    const actions = page.getByRole('button', { name: `Actions for ${title.split('\n')[0]}`, exact: true });
    await actions.click();
    await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
    await page.getByRole('main').locator('article').getByText('archived', { exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Actions for Renamed session');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByRole('textbox', { name: 'Search Cortx' }).fill(title.split('\n')[0]!);
    await page.getByRole('dialog').getByRole('option').filter({ hasText: title.split('\n')[0] }).first().waitFor();
    await page.keyboard.press('Escape');
    await actions.click();
    await page.getByRole('menuitem', { name: 'Restore', exact: true }).click();
    await page.getByRole('main').locator('article').getByText('active', { exact: true }).waitFor();
    const { session } = await fixture.request(`/sessions/${sessionId}`);
    assert.equal(session.id, sessionId);
    const history = await fixture.request(`/sessions/${sessionId}/events/history?format=envelope`);
    assert.match(JSON.stringify(history), /History retained through lifecycle/);
  });
  await page.keyboard.press('Escape');
  await check('failed-impact-read-prevents-delete-and-restores-focus', async () => {
    await openActions();
    await page.route(`**/sessions/${sessionId}/artifacts`, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-owned-fixture-credential' } });
      assert.equal(response.status(), 401);
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByRole('menuitem', { name: 'Delete permanently', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete Renamed session', exact: true });
    await dialog.getByRole('alert').waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Delete permanently', exact: true }).isDisabled(), true);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).focus();
    for (let index = 0; index < 4; index++) {
      await page.keyboard.press('Tab');
      // Base UI's boundary guard schedules focus back into the popup.
      await page.waitForFunction(() => {
        const dialog = document.querySelector('[role="dialog"]');
        return dialog?.contains(document.activeElement);
      });
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Actions for Renamed session');
    assert.equal(network.filter(item => item.path === `/sessions/${sessionId}` && item.method === 'DELETE').length, 0);
    await fixture.request(`/sessions/${sessionId}`);
  });
  await check('failed-delete-keeps-confirmation-and-workspace', async () => {
    // Real Server denial, not a synthesized response. The failed command must
    // remain visible inside the modal instead of behind its backdrop.
    const actions = page.getByRole('main').getByRole('button', { name: /^Actions for / }).first();
    await actions.click();
    await page.getByRole('menuitem', { name: 'Delete permanently', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /^Delete / });
    await page.route(`**/sessions/${sessionId}`, async route => {
      if (route.request().method() !== 'DELETE') return route.continue();
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-owned-fixture-credential' } });
      assert.equal(response.status(), 401);
      await route.fulfill({ response });
    }, { times: 1 });
    await dialog.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    await fixture.request(`/sessions/${sessionId}`);
    assert.equal(await readFile(resolve(fixture.workspace, 'example.txt'), 'utf8'), 'original fixture bytes\n');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  });
  await check('project-create-failure-preserves-title-and-shows-error', async () => {
    await openProject();
    await page.getByPlaceholder('Optional session title', { exact: true }).fill('Keep this new session title');
    let submissions = 0;
    const denyCreate = async (route: import('playwright').Route) => {
      if (route.request().method() !== 'POST') return route.continue();
      submissions++;
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-owned-fixture-credential' } });
      assert.equal(response.status(), 401);
      await route.fulfill({ response });
    };
    await page.route('**/sessions', denyCreate);
    await page.getByPlaceholder('Optional session title', { exact: true }).evaluate(node => {
      const form = node.closest('form')!;
      form.requestSubmit(); form.requestSubmit();
    });
    await page.getByRole('button', { name: 'Create and open', exact: true }).locator('..').getByRole('alert').waitFor();
    assert.equal(await page.getByPlaceholder('Optional session title', { exact: true }).inputValue(), 'Keep this new session title');
    assert.equal(submissions, 1, 'Duplicate form submissions must issue only one command');
    await page.unroute('**/sessions', denyCreate);
  });
  await check('fork-through-recorded-run', async () => {
    await openActions();
    await page.getByRole('menuitem', { name: 'Fork from run…' }).click();
    const dialog = page.getByRole('dialog', { name: /^Fork from / });
    await dialog.getByRole('combobox', { name: 'Completed run' }).waitFor();
    await dialog.getByText('History retained through lifecycle', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Create fork' }).click();
    // Activation writes the selection before the route change. Wait for both, not the intermediate project URL.
    await page.waitForURL(url => url.hash === '#/session/' + url.searchParams.get('session') &&
      !!url.searchParams.get('session') && url.searchParams.get('session') !== sessionId);
    await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    const id = new URL(page.url()).searchParams.get('session')!;
    const { session } = await fixture.request('/sessions/' + id);
    assert.equal(session.metadata.forkedFromSessionId, sessionId);
    assert.equal(session.usage, undefined);
    await page.goBack();
    await page.waitForURL(url => url.hash.startsWith('#/project/'));
    await page.getByRole('main').getByRole('button', { name: 'Renamed session active', exact: true }).click();
    await page.waitForURL(url => url.hash === '#/session/' + sessionId && url.searchParams.get('session') === sessionId);
    await page.getByText('Partial reply for History retained through lifecycle — complete', { exact: true }).waitFor();
  });
  await check('export-and-copies-preserve-distinct-history-semantics', async () => {
    await openActions();
    const downloaded = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Export', exact: true }).click();
    const download = await downloaded;
    const manifest = JSON.parse(await readFile((await download.path())!, 'utf8'));
    assert.equal(manifest.session.sessionId, sessionId);
    await openActions();
    await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
    await page.waitForURL(url => url.hash.startsWith('#/session/') && url.searchParams.get('session') !== sessionId);
    const duplicateId = new URL(page.url()).searchParams.get('session')!;
    const duplicateHistory = await fixture.request(`/sessions/${duplicateId}/events/history?format=envelope`);
    assert.doesNotMatch(JSON.stringify(duplicateHistory), /History retained through lifecycle/);
    await openActions();
    await page.getByRole('menuitem', { name: 'Fork with history', exact: true }).click();
    await page.waitForURL(url => url.hash.startsWith('#/session/') && ![sessionId, duplicateId].includes(url.searchParams.get('session')!));
    const forkId = new URL(page.url()).searchParams.get('session')!;
    const forkHistory = await fixture.request(`/sessions/${forkId}/events/history?format=envelope`);
    assert.match(JSON.stringify(forkHistory), /History retained through lifecycle/);
  });
  await check('trash-is-recoverable-and-restores-original-session', async () => {
    await openActions();
    await page.getByRole('menuitem', { name: 'Move to trash', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Move Renamed session to trash' });
    await dialog.getByRole('button', { name: 'Move to trash', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const row = page.getByRole('main').locator('article').filter({ has: page.getByRole('button', { name: /^Renamed session trashed/ }) });
    await row.waitFor();
    await row.getByRole('button', { name: 'Actions for Renamed session', exact: true }).click();
    assert.equal(await page.getByRole('menuitem', { name: 'Move to trash', exact: true }).count(), 0);
    assert.equal(await page.getByRole('menuitem', { name: 'Fork with history', exact: true }).getAttribute('aria-disabled'), 'true');
    await page.getByRole('menuitem', { name: 'Restore', exact: true }).click();
    await page.getByRole('main').getByRole('button', { name: 'Renamed session active', exact: true }).click();
    await page.getByText('Partial reply for History retained through lifecycle — complete', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('session'), sessionId);
  });
  await check('delete-running-session-stops-provider-but-keeps-project-files', async () => {
    await page.locator('textarea').fill('NO_REASONING delete running');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('Partial reply for NO_REASONING delete running', { exact: true }).waitFor();
    const run = fixture.runs.at(-1)!;
    await page.getByRole('button', { name: 'Actions for Renamed session', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete permanently', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete Renamed session', exact: true });
    await dialog.getByText('Project files are not deleted.', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForURL(url => url.searchParams.get('session') !== sessionId);
    await page.waitForFunction(() => {
      const active = document.activeElement;
      return active?.getAttribute('aria-label') === 'Sessions' || active?.getAttribute('aria-current') === 'page';
    });
    assert.equal(run.aborted, true);
    assert.equal(run.finished, false);
    const response = await fetch(`${fixture.baseURL}/sessions/${sessionId}`, { headers: { Authorization: `Bearer ${fixture.apiKey}` } });
    assert.equal(response.status, 404);
    assert.equal(await readFile(resolve(fixture.workspace, 'example.txt'), 'utf8'), 'original fixture bytes\n');
    await page.reload();
    await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Actions for Renamed session', exact: true }).count(), 0);
  });
  assert.deepEqual(errors, [], 'No uncaught browser exceptions');
  await writeFile(resolve(output, 'network.json'), JSON.stringify(network, null, 2));
  await page.screenshot({ path: resolve(output, 'sessions-complete.png'), fullPage: true });
} finally {
  await browser?.close();
  await fixture.close();
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'sessions', source: fixture.source, results }, null, 2));
}
if (results.some(result => !result.passed)) process.exitCode = 1;
