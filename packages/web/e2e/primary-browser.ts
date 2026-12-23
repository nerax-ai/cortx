import { chromium, type Browser, type Page } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openWorkbenchPanel, startWorkbenchBrowser } from './workbench-browser';

/** AE20 is one continuous conversation, not a union of unrelated suite receipts. */
const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/primary');
await mkdir(output, { recursive: true });
const results: Array<{ name: string; passed: boolean; sessionId?: string; detail?: string }> = [];
const network: Array<{ method: string; path: string; status: number }> = [];
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
let sessionId: string | undefined;
let projectId: string | undefined;
let completed = false;
try {
  fixture = await startWorkbenchBrowser({ production: true, firstRun: true, userRequests: true,
    actionCapabilities: ['workspace.read', 'workspace.write', 'process.spawn', 'process.signal'] });
  const host = fixture;
  // All Git commands are confined to this run's newly created fixture workspace.
  const git = (...args: string[]) => execFileSync('git', args, { cwd: host.workspace, encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-q'); git('add', 'example.txt');
  git('-c', 'user.name=Cortx fixture', '-c', 'user.email=fixture@invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture baseline');
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const ui = page;
  ui.setDefaultTimeout(8000);
  const errors: string[] = [];
  ui.on('pageerror', error => errors.push(error.message));
  ui.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (/^\/(admin|projects|sessions|models)\b/.test(path)) network.push({ method: response.request().method(), path, status: response.status() });
  });
  async function step(name: string, action: () => Promise<void>) {
    try {
      await action();
      if (sessionId) assert.equal(new URL(ui.url()).searchParams.get('session'), sessionId, 'AE20 must retain its original Session');
      results.push({ name, passed: true, ...(sessionId ? { sessionId } : {}) });
    } catch (error) {
      results.push({ name, passed: false, sessionId, detail: String(error) });
      await ui.screenshot({ path: resolve(output, `${name}-failed.png`), fullPage: true });
      throw error;
    }
    console.log(JSON.stringify(results.at(-1)));
  }
  const panel = (name: string) => openWorkbenchPanel(ui, name);
  async function closePanel() {
    const close = ui.getByRole('button', { name: 'Close workspace resource panel', exact: true });
    if (await close.isVisible()) await close.click();
  }
  async function send(prompt: string) {
    await ui.locator('textarea').fill(prompt);
    await ui.getByRole('button', { name: 'Send', exact: true }).click();
  }
  async function exchange(prompt: string) {
    await send(prompt);
    await ui.getByText(`Partial reply for ${prompt}`, { exact: true }).waitFor();
    const run = host.runs.at(-1)!;
    assert.equal(run.prompt, prompt); assert.equal(run.finished, false);
    run.release();
    await ui.getByText(`Partial reply for ${prompt} — complete`, { exact: true }).waitFor();
    await ui.getByRole('button', { name: 'Stop current turn', exact: true }).waitFor({ state: 'hidden' });
  }
  await ui.goto(host.url);
  await step('provider-health', async () => {
    await ui.getByRole('heading', { name: 'Connect your first Provider' }).waitFor();
    await ui.getByLabel('Provider ID', { exact: true }).fill('fixture');
    await ui.getByLabel('Display name', { exact: true }).fill('Fixture');
    await ui.getByLabel('Provider package', { exact: true }).fill('@cortx-test/workbench-provider/main');
    await ui.getByLabel('API endpoint', { exact: true }).fill(host.baseURL);
    await ui.getByLabel('Upstream model ID', { exact: true }).fill('fixture-model');
    await ui.getByLabel('Credential', { exact: true }).fill('owned-test-credential');
    await ui.getByRole('button', { name: 'Validate and continue', exact: true }).click();
    await ui.getByRole('article', { name: 'provider Fixture', exact: true }).waitFor();
    assert.equal(host.providerProbes, 1);
    const inventory = (await host.request('/admin/inventory?scope=global')).inventory;
    assert.equal(inventory.items.find((item: { kind: string; id: string }) => item.kind === 'provider' && item.id === 'fixture').health.status, 'healthy');
  });
  await step('project-create', async () => {
    await ui.getByRole('button', { name: 'Home', exact: true }).click();
    const workspace = resolve(host.workspace, 'primary');
    await mkdir(workspace); await writeFile(resolve(workspace, 'example.txt'), 'original fixture bytes\n');
    // A new Project is created through the real trust form, inside the owned root.
    await ui.getByText('Add trusted Project', { exact: true }).click();
    await ui.getByLabel('Project title', { exact: true }).fill('AE20 project');
    await ui.getByLabel('Workspace path', { exact: true }).fill(workspace);
    await ui.getByRole('button', { name: 'Trust and add Project', exact: true }).click();
    await ui.getByRole('button', { name: /^AE20 project/ }).click();
    await ui.getByRole('heading', { name: 'AE20 project', exact: true }).waitFor();
    projectId = new URL(ui.url()).searchParams.get('project')!;
    assert.ok(projectId && projectId !== host.projectId);
    // Seed only the new fixture's baseline; subsequent edits happen through Web.
    const nestedGit = (...args: string[]) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    nestedGit('init', '-q'); nestedGit('add', 'example.txt');
    nestedGit('-c', 'user.name=Cortx fixture', '-c', 'user.email=fixture@invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Primary baseline');
    await ui.getByRole('button', { name: 'Create and open', exact: true }).click();
    await ui.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    sessionId = new URL(ui.url()).searchParams.get('session')!;
    assert.ok(sessionId);
  });
  await step('prompt', () => exchange('AE20 inspect this workspace'));
  await step('file-read-edit', async () => {
    await panel('Files');
    await ui.getByRole('treeitem').filter({ hasText: 'example.txt' }).click();
    await ui.getByText('original fixture bytes', { exact: true }).waitFor();
    await ui.getByRole('button', { name: 'Edit text', exact: true }).click();
    await ui.getByRole('textbox', { name: 'File content' }).fill('AE20 edited through Web\n');
    await ui.getByRole('button', { name: 'Save file', exact: true }).click();
    await ui.getByText('Saved and verified.', { exact: true }).waitFor();
    assert.equal(await readFile(resolve(host.workspace, 'primary/example.txt'), 'utf8'), 'AE20 edited through Web\n');
    await ui.getByRole('button', { name: 'Close editor', exact: true }).click();
    await closePanel();
  });
  await step('approval', async () => {
    await send('APPROVAL AE20 authorized fixture write');
    const dialog = ui.getByRole('dialog');
    await dialog.getByRole('heading', { name: 'Approval required', exact: true }).waitFor();
    assert.equal(host.writes.length, 0);
    await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await ui.getByText('Tool round completed: APPROVAL AE20 authorized fixture write', { exact: true }).waitFor();
    assert.deepEqual(host.writes, ['APPROVAL AE20 authorized fixture write']);
  });
  await step('diff-review', async () => {
    await panel('Changes');
    const changes = ui.getByRole('region', { name: 'Workspace changes', exact: true });
    await changes.getByText('AE20 edited through Web', { exact: false }).waitFor();
    assert.match(await changes.innerText(), /example\.txt/);
    await closePanel(); await panel('Review');
    const review = ui.getByRole('region', { name: 'Session review summary', exact: true });
    await review.getByRole('heading', { name: 'Completion', exact: true }).waitFor();
    await closePanel();
  });
  await step('terminal-tests', async () => {
    await panel('Terminal');
    const terminal = ui.getByRole('region', { name: 'Session terminal' });
    await terminal.getByRole('textbox', { name: 'Command', exact: true }).fill("test \"$(cat example.txt)\" = 'AE20 edited through Web' && printf 'AE20_TEST_OK\\n'");
    await terminal.getByRole('button', { name: 'Start foreground command', exact: true }).click();
    const operation = terminal.getByRole('article');
    await operation.getByText('Succeeded', { exact: true }).waitFor();
    const details = operation.locator('details');
    if (await details.getAttribute('open') === null) await details.locator('summary').click();
    await operation.locator('pre').filter({ hasText: 'AE20_TEST_OK' }).waitFor();
    await closePanel();
  });
  await step('follow-up', () => exchange('AE20 tests passed, check the follow-up'));
  await step('child-session', async () => {
    await panel('Agents');
    const agents = ui.getByRole('dialog', { name: 'Parallel agents', exact: true });
    await agents.getByRole('textbox', { name: 'Child session title', exact: true }).fill('AE20 child');
    await agents.getByRole('textbox', { name: 'Child session prompt', exact: true }).fill('Review the saved fixture');
    await agents.getByRole('button', { name: 'Create child Session', exact: true }).click();
    await agents.getByRole('button', { name: 'Open child conversation', exact: true }).waitFor();
    await agents.getByRole('textbox', { name: 'Message child', exact: true }).fill('Only review the same project');
    await agents.getByRole('button', { name: 'Message child', exact: true }).click();
    await agents.getByText(/Only review the same project/).waitFor();
    await agents.getByRole('button', { name: 'Interrupt', exact: true }).click();
    await agents.getByText(/Interrupted from parent Session/).waitFor();
    await ui.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+f' : 'Control+Shift+f');
    const search = ui.getByRole('dialog', { name: 'Global search', exact: true });
    await search.waitFor();
    await ui.keyboard.press('Escape');
    await search.waitFor({ state: 'hidden' });
    assert.equal(await agents.isVisible(), true, 'Escape closes only the topmost search, not the underlying Agents panel');
    await ui.keyboard.press('Escape');
    await agents.waitFor({ state: 'hidden' });
    await panel('Agents');
    await ui.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    const commands = ui.getByRole('dialog', { name: 'Command palette', exact: true });
    await commands.waitFor();
    await commands.getByRole('option', { name: /Open Templates/ }).click();
    await commands.waitFor({ state: 'hidden' });
    const orchestration = ui.getByRole('dialog', { name: 'Orchestration workbench', exact: true });
    await orchestration.waitFor();
    assert.equal(await agents.isVisible(), false, 'Opening Templates replaces the Agents panel');
    await panel('Agents');
    await agents.waitFor();
    assert.equal(await orchestration.isVisible(), false, 'Opening Agents replaces the orchestration panel');
    await ui.keyboard.press('Escape');
    await agents.waitFor({ state: 'hidden' });
  });
  await step('completion', async () => {
    await exchange('AE20 finished');
    const { session } = await host.request(`/sessions/${sessionId}`);
    assert.equal(session.runPhase, 'idle');
  });
  await step('reload-resume', async () => {
    await ui.reload();
    await ui.getByText('Partial reply for AE20 finished — complete', { exact: true }).waitFor();
    await exchange('AE20 resumed the same conversation');
    assert.equal(new URL(ui.url()).searchParams.get('project'), projectId);
  });
  assert.deepEqual(errors, []);
  await ui.screenshot({ path: resolve(output, 'primary-complete.png'), fullPage: true });
  completed = true;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  try { await browser?.close(); }
  finally {
    try { await fixture?.close(); }
    finally { await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'primary', completed, source: fixture?.source, projectId, sessionId, results, network }, null, 2)); }
  }
}
