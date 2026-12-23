import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/knowledge');
await mkdir(output, { recursive: true });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let completed = false;
try {
  fixture = await startWorkbenchBrowser({ production: true });
  const host = fixture;
  await mkdir(join(host.workspace, 'docs'));
  await writeFile(join(host.workspace, 'AGENTS.md'), '# Fixture instructions\n\nUse isolated fixture data only.\n\n<script>window.knowledgeExecuted=true</script>\n');
  await writeFile(join(host.workspace, 'README.md'), '# Repository fixture\n\nKnowledge baseline text.\n');
  await writeFile(join(host.workspace, 'package.json'), JSON.stringify({ scripts: { verify: 'echo KNOWLEDGE_VERIFY' } }));
  await writeFile(join(host.workspace, 'docs/environment.md'), '# Environment fixture\n\nUse fixture ports only.\n');
  await writeFile(join(host.workspace, 'docs/operations.md'), '# Operations fixture\n\nRestart only owned processes.\n');
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(6000);
  const errors: string[] = [], network: Array<{ method: string; path: string; status: number }> = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname.endsWith('/knowledge')) network.push({ method: response.request().method(), path: url.pathname + url.search, status: response.status() });
  });
  async function check(name: string, action: () => Promise<void>) {
    const errorCount = errors.length;
    try { await action(); assert.deepEqual(errors.slice(errorCount), [], 'UI must consume handled request failures'); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); }
    finally { await page.unrouteAll({ behavior: 'wait' }); }
    await page.screenshot({ path: join(output, `${name}.png`), fullPage: true });
    console.log(JSON.stringify(results.at(-1)));
  }
  await page.goto(`${host.url}#/home`);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Knowledge fixture');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.locator('textarea').waitFor();
  await page.getByRole('button', { name: 'Open workspace panels', exact: true }).click();
  await page.getByRole('button', { name: /^Knowledge(?: open)?$/ }).click();
  const pane = page.getByRole('region', { name: 'Project knowledge', exact: true });
  const sections = pane.getByRole('navigation', { name: 'Knowledge sections', exact: true });
  await check('knowledge-reads-real-project-sections-and-filters-without-executing-content', async () => {
    await pane.getByText('Use isolated fixture data only.', { exact: true }).waitFor();
    for (const title of ['Project instructions', 'Repository summary', 'Environment notes', 'Common commands', 'Project Wiki']) await sections.getByRole('button', { name: title, exact: true }).waitFor();
    assert.equal(await pane.locator('script').count(), 0);
    assert.equal(await page.evaluate(() => 'knowledgeExecuted' in window), false);
    await sections.getByRole('button', { name: 'Repository summary', exact: true }).click();
    await pane.getByText('Knowledge baseline text.', { exact: true }).waitFor();
    await pane.getByText('Sources: README.md', { exact: true }).waitFor();
    await sections.getByRole('button', { name: 'Environment notes', exact: true }).click();
    await pane.getByText('Use fixture ports only.', { exact: true }).waitFor();
    await sections.getByRole('button', { name: 'Common commands', exact: true }).click();
    await pane.getByText('bun run verify', { exact: true }).waitFor();
    await sections.getByRole('button', { name: 'Project Wiki', exact: true }).click();
    await pane.getByText('Restart only owned processes.', { exact: true }).waitFor();
    const search = pane.getByRole('textbox', { name: 'Search project knowledge', exact: true });
    await search.fill('KNOWLEDGE_VERIFY');
    assert.equal(await sections.getByRole('button').count(), 1);
    await pane.getByText('bun run verify', { exact: true }).waitFor();
    await search.fill('there-is-no-such-fixture-section');
    await pane.getByText('No knowledge matched this search.', { exact: true }).waitFor();
    await search.fill('');
  });
  await check('knowledge-refresh-reads-updated-source-and-keeps-filter', async () => {
    await sections.getByRole('button', { name: 'Repository summary', exact: true }).click();
    await writeFile(join(host.workspace, 'README.md'), '# Repository fixture\n\nKnowledge updated text.\n');
    await pane.getByRole('textbox', { name: 'Search project knowledge', exact: true }).fill('Repository fixture');
    await pane.getByRole('button', { name: 'Refresh', exact: true }).click();
    await pane.getByText('Knowledge updated text.', { exact: true }).waitFor();
    assert.equal(await pane.getByRole('textbox').inputValue(), 'Repository fixture');
  });
  await check('knowledge-refresh-and-retry-handle-real-failure-and-recover', async () => {
    await page.route('**/projects/*/knowledge?*', async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-knowledge-fixture' } });
      assert.equal(response.status(), 401); await route.fulfill({ response });
    }, { times: 2 });
    await pane.getByRole('button', { name: 'Refresh', exact: true }).click();
    await pane.getByRole('alert').filter({ hasText: /Unauthorized/i }).waitFor();
    await pane.getByText('Knowledge updated text.', { exact: true }).waitFor();
    await pane.getByRole('button', { name: 'Retry', exact: true }).click();
    await pane.getByRole('alert').filter({ hasText: /Unauthorized/i }).waitFor();
    await page.unrouteAll({ behavior: 'wait' });
    await pane.getByRole('button', { name: 'Retry', exact: true }).click();
    await pane.getByRole('alert').waitFor({ state: 'hidden' });
    await pane.getByText('Knowledge updated text.', { exact: true }).waitFor();
    assert.equal(network.filter(entry => entry.status === 401).length, 2);
    assert.equal(await pane.getByRole('textbox').inputValue(), 'Repository fixture');
  });
  await writeFile(join(output, 'network.json'), JSON.stringify(network, null, 2));
  assert.deepEqual(errors, [], 'No unhandled browser errors across startup and all checks');
  completed = true;
} catch (error) { results.push({ name: 'startup-or-exception', passed: false, detail: String(error) }); }
finally {
  for (const cleanup of [() => browser?.close(), () => fixture?.close()]) {
    try { await cleanup(); } catch (error) { completed = false; results.push({ name: 'cleanup', passed: false, detail: String(error) }); }
  }
  await writeFile(join(output, 'results.json'), JSON.stringify({ suite: 'knowledge', source: fixture?.source, completed, results }, null, 2));
}
if (!completed || results.some(result => !result.passed)) process.exitCode = 1;
