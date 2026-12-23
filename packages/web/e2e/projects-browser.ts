import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/projects');
await mkdir(output, { recursive: true });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let completed = false;
try {
  fixture = await startWorkbenchBrowser({ production: true });
  const host = fixture;
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(6000);
  const errors: string[] = [], network: Array<{ method: string; path: string; status: number }> = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/projects') || path.startsWith('/sessions')) network.push({ method: response.request().method(), path, status: response.status() });
  });
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); }
    finally { await page.unrouteAll({ behavior: 'wait' }); }
    await page.screenshot({ path: join(output, `${name}.png`), fullPage: true });
    console.log(JSON.stringify(results.at(-1)));
  }
  const project = async () => (await host.request(`/projects/${host.projectId}`)).project;
  async function openProject() {
    await page.goto(`${host.url}#/project/${host.projectId}`);
    await page.reload();
    await page.getByRole('heading', { name: (await project()).title, exact: true }).waitFor();
  }
  async function menu(name: string) {
    await page.getByRole('button', { name: `Project actions for ${(await project()).title}`, exact: true }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  }
  await page.goto(`${host.url}#/home`);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Project history fixture');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.locator('textarea').waitFor();
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  await page.locator('textarea').fill('Keep this project conversation');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('Partial reply for Keep this project conversation', { exact: true }).waitFor();
  host.runs.at(-1)!.release();
  await page.getByText('Partial reply for Keep this project conversation — complete', { exact: true }).waitFor();

  await check('project-rename-pin-and-reload', async () => {
    await openProject();
    const trigger = page.getByRole('button', { name: 'Project actions for Workbench fixture', exact: true });
    await trigger.focus(); await trigger.press('Enter');
    for (const name of ['Rename project', 'Pin project', 'Archive project', 'Move project to trash']) await page.getByRole('menuitem', { name, exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('menuitem', { name: 'Rename project', exact: true }).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Project actions for Workbench fixture');
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
    await menu('Rename project');
    const dialog = page.getByRole('dialog', { name: 'Rename project', exact: true });
    await dialog.getByRole('textbox', { name: 'Project title', exact: true }).fill('Renamed project');
    await dialog.getByRole('button', { name: 'Save name', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: 'Renamed project', exact: true }).waitFor();
    await menu('Pin project');
    await page.getByText('Pinned project', { exact: true }).waitFor();
    assert.equal((await project()).pinned, true);
    await openProject();
    await page.getByText('Pinned project', { exact: true }).waitFor();
  });
  await check('archive-and-trash-are-recoverable-and-preserve-session-and-files', async () => {
    await openProject(); await menu('Archive project');
    await page.getByText('Project archived', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Create and open', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('combobox', { name: 'Project list', exact: true }).selectOption('archived');
    await page.getByRole('button', { name: new RegExp(`^${(await project()).title}`) }).click();
    await menu('Restore project');
    await page.getByText('Project active', { exact: true }).waitFor();
    await menu('Move project to trash');
    const dialog = page.getByRole('dialog', { name: 'Move project to trash', exact: true });
    await dialog.getByText(/does not delete files or Session history/).waitFor();
    await dialog.getByRole('button', { name: 'Move to trash', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('Project trashed', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('combobox', { name: 'Project list', exact: true }).selectOption('trashed');
    await page.getByRole('button', { name: new RegExp(`^${(await project()).title}`) }).click();
    await menu('Restore project'); await page.getByText('Project active', { exact: true }).waitFor();
    assert.equal(await readFile(join(host.workspace, 'example.txt'), 'utf8'), 'original fixture bytes\n');
    assert.match(JSON.stringify(await host.request(`/sessions/${sessionId}/events/history?format=envelope`)), /Keep this project conversation/);
    await page.getByRole('main').getByRole('button', { name: /^Project history fixture/ }).click();
    await page.getByText('Partial reply for Keep this project conversation — complete', { exact: true }).waitFor();
  });
  await check('failed-project-rename-keeps-dialog-and-input', async () => {
    await openProject(); await menu('Rename project');
    const dialog = page.getByRole('dialog', { name: 'Rename project', exact: true });
    await dialog.getByRole('textbox', { name: 'Project title', exact: true }).fill('Retryable project title');
    await page.route(`**/projects/${host.projectId}/rename`, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-fixture-credential' } });
      assert.equal(response.status(), 401); await route.fulfill({ response });
    }, { times: 1 });
    await dialog.getByRole('button', { name: 'Save name', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    assert.equal(await dialog.getByRole('textbox').inputValue(), 'Retryable project title');
    assert.notEqual((await project()).title, 'Retryable project title');
    await dialog.getByRole('button', { name: 'Save name', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: 'Retryable project title', exact: true }).waitFor();
  });
  await check('home-project-create-single-flight-keeps-next-draft', async () => {
    const workspace = join(host.workspace, 'nested-project'); await mkdir(workspace);
    await page.goto(`${host.url}#/home`); await page.reload();
    await page.getByText('Add trusted Project', { exact: true }).click();
    await page.getByRole('textbox', { name: 'Project title', exact: true }).fill('Nested project');
    await page.getByRole('textbox', { name: 'Workspace path', exact: true }).fill(workspace);
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let posts = 0;
    await page.route('**/projects', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      posts++; const response = await route.fetch(); arrived.resolve(); await release.promise;
      await route.fulfill({ response });
    });
    try {
      const submit = page.getByRole('button', { name: 'Trust and add Project', exact: true });
      await submit.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([arrived.promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('Create did not arrive')), 6000); })]); }
      finally { clearTimeout(timer); }
      await page.getByRole('textbox', { name: 'Project title', exact: true }).fill('Next project draft');
      release.resolve();
      await page.getByRole('button', { name: /^Nested project/ }).waitFor();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(posts, 1);
      assert.equal(await page.getByRole('textbox', { name: 'Project title', exact: true }).inputValue(), 'Next project draft');
    } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  await check('late-project-create-cannot-steal-current-conversation', async () => {
    const workspace = join(host.workspace, 'late-project'); await mkdir(workspace);
    await page.goto(`${host.url}&session=${sessionId}#/session/${sessionId}`);
    await page.locator('textarea').waitFor();
    await page.getByRole('button', { name: 'Cortx Home', exact: true }).click();
    await page.getByText('Add trusted Project', { exact: true }).click();
    await page.getByRole('textbox', { name: 'Project title', exact: true }).fill('Late project');
    await page.getByRole('textbox', { name: 'Workspace path', exact: true }).fill(workspace);
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    await page.route('**/projects', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch(); arrived.resolve(); await release.promise;
      await route.fulfill({ response });
    });
    try {
      await page.getByRole('button', { name: 'Trust and add Project', exact: true }).click();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([arrived.promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('Create did not arrive')), 6000); })]); }
      finally { clearTimeout(timer); }
      await page.getByRole('button', { name: 'Back to session', exact: true }).click();
      await page.locator('textarea').waitFor(); await page.locator('textarea').fill('Keep current session draft');
      const response = page.waitForResponse(response => new URL(response.url()).pathname === '/projects' && response.request().method() === 'POST');
      release.resolve(); await (await response).finished();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(new URL(page.url()).searchParams.get('session'), sessionId);
      assert.equal(await page.locator('textarea').inputValue(), 'Keep current session draft');
      await page.getByText('Partial reply for Keep this project conversation — complete', { exact: true }).waitFor();
    } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  await check('sidebar-project-create-preserves-route-and-current-conversation', async () => {
    const workspace = join(host.workspace, 'sidebar-project'); await mkdir(workspace);
    await page.goto(`${host.url}&session=${sessionId}#/session/${sessionId}`);
    await page.locator('textarea').waitFor();
    await page.locator('textarea').fill('Sidebar creation keeps my draft');
    const before = page.url();
    await page.getByRole('button', { name: 'Add project', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add project', exact: true });
    await dialog.getByPlaceholder('Project title', { exact: true }).fill('Sidebar added project');
    await dialog.getByPlaceholder('Absolute workspace path', { exact: true }).fill(workspace);
    await dialog.getByRole('button', { name: 'Add Project', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Sidebar added project', exact: true }).waitFor();
    assert.equal(page.url(), before);
    assert.equal(await page.locator('textarea').inputValue(), 'Sidebar creation keeps my draft');
    await page.getByText('Partial reply for Keep this project conversation — complete', { exact: true }).waitFor();
  });
  await check('late-project-create-cannot-replace-settings-scope', async () => {
    const workspace = join(host.workspace, 'settings-project'); await mkdir(workspace);
    await page.goto(`${host.url}&session=${sessionId}#/session/${sessionId}`);
    await page.locator('textarea').waitFor();
    await page.getByRole('button', { name: 'Cortx Home', exact: true }).click();
    await page.getByText('Add trusted Project', { exact: true }).click();
    await page.getByRole('textbox', { name: 'Project title', exact: true }).fill('Settings late project');
    await page.getByRole('textbox', { name: 'Workspace path', exact: true }).fill(workspace);
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    await page.route('**/projects', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch(); arrived.resolve(); await release.promise;
      await route.fulfill({ response });
    });
    try {
      await page.getByRole('button', { name: 'Trust and add Project', exact: true }).click();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([arrived.promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('Create did not arrive')), 6000); })]); }
      finally { clearTimeout(timer); }
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
      await page.locator('summary').filter({ hasText: 'Advanced settings' }).click();
      await page.getByText(`Write an explicit value at session ${sessionId}.`, { exact: false }).waitFor();
      const before = page.url();
      const response = page.waitForResponse(response => new URL(response.url()).pathname === '/projects' && response.request().method() === 'POST');
      release.resolve(); await (await response).finished();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(page.url(), before);
      await page.getByText(`Write an explicit value at session ${sessionId}.`, { exact: false }).waitFor();
    } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'network.json'), JSON.stringify(network, null, 2));
  completed = true;
} catch (error) { results.push({ name: 'startup-or-exception', passed: false, detail: String(error) }); }
finally {
  for (const cleanup of [() => browser?.close(), () => fixture?.close()]) {
    try { await cleanup(); } catch (error) { completed = false; results.push({ name: 'cleanup', passed: false, detail: String(error) }); }
  }
  await writeFile(join(output, 'results.json'), JSON.stringify({ suite: 'projects', source: fixture?.source, completed, results }, null, 2));
}
if (!completed || results.some(result => !result.passed)) process.exitCode = 1;
