import { chromium, type Page } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/source-extensions');
await mkdir(output, { recursive: true });
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let page: Page | undefined;
let completed = false;
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
try {
  fixture = await startWorkbenchBrowser({ sourceExtensions: true });
  const host = fixture, source = host.sourceExtensions!;
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const ui = page;
  ui.setDefaultTimeout(7000);
  const errors: string[] = [];
  ui.on('pageerror', error => errors.push(error.message));
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); await ui.screenshot({ path: resolve(output, `${name}.png`), fullPage: true }); }
    console.log(JSON.stringify(results.at(-1)));
  }
  await ui.goto(host.url);
  await ui.getByRole('textbox', { name: 'Session title', exact: true }).fill('Source installation session');
  await ui.getByRole('button', { name: 'Start Session', exact: true }).click();
  await ui.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  const sessionId = new URL(ui.url()).searchParams.get('session')!;
  async function management() { await ui.getByRole('button', { name: 'Capabilities', exact: true }).click(); }
  async function conversation() { await ui.getByRole('button', { name: 'Back to session', exact: true }).click(); }
  const card = () => ui.getByRole('article', { name: 'plugin Reviewed source fixture', exact: true });
  const rejectedCard = () => ui.getByRole('article', { name: 'plugin Unreviewed source fixture', exact: true });
  let initialGeneration = 0;
  async function runCommand(expectedCalls: number) {
    const section = ui.getByText('Extension commands', { exact: true });
    if (!await ui.getByRole('button', { name: '/source-fixture', exact: true }).isVisible()) await section.click();
    await ui.getByRole('button', { name: '/source-fixture', exact: true }).click();
    const deadline = Date.now() + 6000;
    while ((await source.effects()).filter(item => item.phase === 'command').length < expectedCalls && Date.now() < deadline) await new Promise(done => setTimeout(done, 10));
    assert.equal((await source.effects()).filter(item => item.phase === 'command').length, expectedCalls);
  }
  async function install(path: string) {
    await ui.getByRole('textbox', { name: 'Extension source', exact: true }).fill(path);
    await ui.getByRole('button', { name: 'Install Extension', exact: true }).click();
  }
  await management();
  await check('source-form-does-not-claim-an-inspection-it-never-performs', async () => {
    await ui.getByRole('button', { name: 'Add Extension', exact: true }).click();
    await ui.getByRole('button', { name: 'Install Extension', exact: true }).waitFor();
    assert.equal(await ui.getByRole('button', { name: 'Inspect and install', exact: true }).count(), 0);
  });
  await check('source-outside-authorized-workspace-is-rejected-before-execution', async () => {
    await install(source.outside);
    await ui.getByRole('region', { name: 'Capabilities', exact: true }).getByRole('alert').filter({ hasText: /outside|authorized|allowed|denied/i }).waitFor();
    assert.deepEqual(await source.effects(), []);
    assert.equal(await card().count(), 0);
  });
  await check('digest-reviewed-source-installs-through-real-management-route', async () => {
    await install(source.source);
    await card().getByText('healthy', { exact: true }).waitFor();
    await card().locator('summary').first().click();
    await card().getByText('in-process', { exact: true }).waitFor();
    await card().getByText(source.proof.digest, { exact: true }).waitFor();
    assert.deepEqual(await source.effects(), [{ id: 'source-fixture', phase: 'activate' }]);
    initialGeneration = (await host.request(`/projects/${host.projectId}/ui`)).commands[0].generation;
    assert.ok(initialGeneration > 0);
    await conversation();
    await runCommand(1);
  });
  await check('source-disable-and-enable-revoke-and-recreate-the-command', async () => {
    await management();
    await card().locator('summary').first().click();
    await card().getByRole('button', { name: 'Disable generation', exact: true }).click();
    await card().getByRole('button', { name: 'Enable generation', exact: true }).waitFor();
    assert.equal((await source.effects()).filter(item => item.phase === 'dispose').length, 1);
    assert.deepEqual((await host.request(`/projects/${host.projectId}/ui`)).commands, []);
    await conversation();
    assert.equal(await ui.getByRole('button', { name: '/source-fixture', exact: true }).count(), 0);
    await management();
    await card().locator('summary').first().click();
    await card().getByRole('button', { name: 'Enable generation', exact: true }).click();
    await card().getByText('healthy', { exact: true }).waitFor();
    assert.equal((await source.effects()).filter(item => item.phase === 'activate').length, 2);
    const restored = (await host.request(`/projects/${host.projectId}/ui`)).commands;
    assert.equal(restored.length, 1);
    assert.equal(restored[0].owner, 'source-fixture');
    assert.ok(restored[0].generation > initialGeneration);
    await conversation();
    await runCommand(2);
    await management();
    await ui.getByRole('button', { name: 'Add Extension', exact: true }).click();
  });
  await check('unreviewed-source-stays-unhealthy-without-running-ambient-code', async () => {
    await install(source.unreviewed);
    await ui.getByRole('region', { name: 'Capabilities', exact: true }).getByRole('alert').filter({ hasText: /review|grant|worker/i }).waitFor();
    await rejectedCard().waitFor();
    assert.equal((await source.effects()).filter(item => item.id === 'unreviewed-fixture').length, 0);
    assert.equal(await rejectedCard().getByText('healthy', { exact: true }).count(), 0);
    await rejectedCard().locator('summary').first().click();
    await rejectedCard().getByRole('button', { name: 'Uninstall', exact: true }).click();
    await rejectedCard().waitFor({ state: 'hidden' });
  });
  await check('source-uninstall-cleans-effects-and-preserves-session-and-files', async () => {
    await card().locator('summary').first().click();
    await card().getByRole('button', { name: 'Uninstall', exact: true }).click();
    await card().waitFor({ state: 'hidden' });
    const effects = await source.effects();
    assert.equal(effects.filter(item => item.phase === 'activate').length, effects.filter(item => item.phase === 'dispose').length);
    assert.deepEqual((await host.request(`/projects/${host.projectId}/ui`)).commands, []);
    assert.equal((await host.request(`/sessions/${sessionId}`)).session.id, sessionId);
    assert.equal(await readFile(resolve(host.workspace, 'example.txt'), 'utf8'), 'original fixture bytes\n');
    assert.ok(await readFile(resolve(source.source, 'manifest.json'), 'utf8'), 'uninstall must not delete the user source');
    await conversation();
    await ui.getByRole('main', { name: 'Conversation workbench' }).waitFor();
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
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'source-extensions', source: fixture?.source, completed, results }, null, 2));
}
if (!completed || results.length === 0 || results.some(item => !item.passed)) process.exitCode = 1;
