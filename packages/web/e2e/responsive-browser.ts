import unicodeFixtures from '../src/locales/zh-CN.fixture.json';
import { chromium, type Page, type Locator } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';
import { RELEASE_BROWSER_VIEWPORTS } from './release-contract';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/responsive');
await mkdir(output, { recursive: true });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let completed = false;
async function withinViewport(page: Page, target: Locator) {
  assert.ok(await target.isVisible(), 'Control must be visible');
  await target.evaluate(node => new Promise<void>((done, reject) => {
    const deadline = performance.now() + 2000;
    const check = () => {
      const box = node.getBoundingClientRect();
      if (box.x >= -1 && box.right <= window.innerWidth + 1 && box.y >= -1 && box.bottom <= window.innerHeight + 1) return done();
      if (performance.now() > deadline) return reject(new Error('Control must fit the viewport'));
      requestAnimationFrame(check);
    };
    check();
  }));
  const box = await target.boundingBox();
  assert.ok(box && box.x >= -1 && box.x + box.width <= page.viewportSize()!.width + 1
    && box.y >= -1 && box.y + box.height <= page.viewportSize()!.height + 1, 'Control must fit the viewport');
}
try {
  fixture = await startWorkbenchBrowser({ production: true });
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const host = fixture;
  for (const { width, height } of [...RELEASE_BROWSER_VIEWPORTS, { width: 320, height: 568 }]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    async function check(name: string, action: () => Promise<void>) {
      try { await action(); results.push({ name: `${width}-${name}`, passed: true }); }
      catch (error) { results.push({ name: `${width}-${name}`, passed: false, detail: String(error) }); }
      await page.screenshot({ path: resolve(output, `${width}-${name}.png`), fullPage: true });
      console.log(JSON.stringify(results.at(-1)));
    }
    await page.goto(`${host.url}#/home`);
    await page.getByRole('textbox', { name: 'Session title', exact: true }).fill(`Responsive ${width}`);
    await page.getByRole('button', { name: 'Start Session', exact: true }).click();
    await page.locator('textarea').waitFor();
    await check('tool-and-approval-controls-fit', async () => {
      for (const name of ['Tools', 'Control', 'Open Agent resources']) {
        const control = page.getByLabel(name, { exact: true });
        await control.waitFor({ timeout: 1200 });
        await withinViewport(page, control);
      }
      await page.getByLabel('Open Agent resources').click();
      await page.getByText('No installed Agent Plugins', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
    });
    await check('context-meter-does-not-invent-zero-before-first-request', async () => {
      const meter = page.getByRole('button', { name: 'Context usage unavailable', exact: true });
      await meter.click();
      const panel = page.getByText('Current context', { exact: true }).locator('../..');
      await withinViewport(page, panel);
      assert.doesNotMatch(await panel.innerText(), /0\/0|0%/);
      await meter.click();
    });
    await check('composition-stream-cancel', async () => {
      const input = page.locator('textarea');
      assert.equal(await page.getByRole('application').count(), 1);
      assert.equal(await page.getByRole('main', { name: 'Conversation workbench', exact: true }).count(), 1);
      assert.ok(await page.locator('[role="status"][aria-live="polite"]').count() > 0);
      await withinViewport(page, input);
      const before = host.runs.length;
      await input.fill(`${unicodeFixtures.input} ${width}`);
      await input.dispatchEvent('compositionstart', { data: '' });
      await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229 });
      await input.dispatchEvent('compositionend', { data: `${unicodeFixtures.input} ${width}` });
      await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229 });
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(host.runs.length, before, 'IME confirmation must not submit');
      assert.equal(await input.inputValue(), `${unicodeFixtures.input} ${width}`);
      await input.press('Enter');
      await page.getByText(`Partial reply for ${unicodeFixtures.input} ${width}`, { exact: true }).waitFor();
      assert.equal(host.runs.length, before + 1);
      assert.equal(host.runs.at(-1)!.finished, false, 'DOM updates before provider completion');
      const stop = page.getByRole('button', { name: 'Stop current turn', exact: true });
      await withinViewport(page, stop);
      await stop.click();
      await stop.waitFor({ state: 'hidden' });
      assert.equal(host.runs.at(-1)!.aborted, true);
    });
    await check('files-keyboard-and-overlay', async () => {
      if (width >= 1120) {
        const collapse = page.getByRole('button', { name: 'Collapse sidebar' });
        await collapse.click();
        await page.getByRole('complementary', { name: 'Projects and sessions' }).waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: 'Open projects and sessions' }).click();
        await collapse.waitFor();
      }
      const launcher = page.getByRole('button', { name: 'Open workspace panels', exact: true });
      await withinViewport(page, launcher);
      await launcher.click();
      const menu = page.getByRole('dialog', { name: 'More workspace tools' });
      await menu.waitFor();
      assert.equal(await menu.getByRole('button', { name: 'Files', exact: true }).count(), 0);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      const files = page.getByRole('button', { name: 'Files', exact: true });
      await withinViewport(page, files);
      await files.click();
      if (width >= 1120) {
        assert.equal(await files.getAttribute('aria-pressed'), 'true');
        await files.click();
        assert.equal(await files.getAttribute('aria-pressed'), 'false');
        await files.click();
      }
      const tree = page.getByRole('tree', { name: 'File tree' });
      await tree.getByRole('treeitem').filter({ hasText: 'example.txt' }).click();
      await page.getByText('original fixture bytes', { exact: true }).waitFor();
      await withinViewport(page, tree);
      await page.getByRole('button', { name: 'Close workspace resource panel', exact: true }).click();
      if (width < 1120) {
        const rail = page.getByRole('button', { name: 'Open projects and sessions', exact: true });
        await rail.click();
        const sidebar = page.getByRole('complementary', { name: 'Projects and sessions' });
        await sidebar.waitFor();
        const fold = sidebar.getByRole('button', { name: /^Collapse sessions in/ }).first();
        await fold.click();
        const expand = sidebar.getByRole('button', { name: /^Expand sessions in/ }).first();
        assert.equal(await expand.getAttribute('aria-expanded'), 'false');
        await expand.click();
        const close = sidebar.getByRole('button', { name: 'Close projects and sessions', exact: true });
        await withinViewport(page, close);
        await close.click();
        assert.equal(await rail.evaluate(node => node === document.activeElement), true);
        await rail.click();
        await page.keyboard.press('Escape');
        assert.equal(await rail.evaluate(node => node === document.activeElement), true);
        assert.ok(await rail.evaluate(node => parseFloat(getComputedStyle(node).outlineWidth) >= 2));
      }
    });
    await check('navigation-theme-production-css', async () => {
      if (width < 1120) await page.getByRole('button', { name: 'Open projects and sessions', exact: true }).click();
      await page.getByRole('button', { name: 'Cortx Home', exact: true }).click();
      const back = page.getByRole('button', { name: 'Back to session', exact: true });
      await withinViewport(page, back);
      await back.click();
      await page.locator('textarea').waitFor();
      if (width < 1120) {
        const rail = page.getByRole('button', { name: 'Open projects and sessions', exact: true });
        assert.equal(await rail.getAttribute('aria-expanded'), 'false', 'Back to session must close the navigation overlay without reload');
        await rail.click();
      }
      await page.getByRole('button', { name: 'Cortx Home', exact: true }).click();
      const settings = page.getByRole('button', { name: 'Settings', exact: true });
      await withinViewport(page, settings);
      await settings.click();
      for (const theme of ['dark', 'light'] as const) {
        await page.getByRole('radiogroup', { name: 'Color theme' }).getByRole('radio', { name: new RegExp(theme, 'i') }).click();
        await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
        await page.waitForFunction(theme => getComputedStyle(document.querySelector('[role="application"]')!).backgroundColor === (theme === 'dark' ? 'rgb(22, 22, 22)' : 'rgb(240, 240, 240)'), theme);
        const style = await page.getByRole('application').evaluate(node => {
          const css = getComputedStyle(node);
          return { background: css.backgroundColor, color: css.color };
        });
        assert.equal(style.background, theme === 'dark' ? 'rgb(22, 22, 22)' : 'rgb(240, 240, 240)');
        assert.equal(style.color, theme === 'dark' ? 'rgb(248, 248, 248)' : 'rgb(13, 13, 13)');
        await page.screenshot({ path: resolve(output, `${width}-${theme}.png`), fullPage: true });
      }
      // Controls can mount before the asynchronous Server profile selects its
      // stored theme. Hold that response to exercise the restore boundary.
      let releaseProfile!: () => void;
      const profileGate = new Promise<void>(done => { releaseProfile = done; });
      await page.route('**/admin/profile', async route => {
        await profileGate;
        await route.continue();
      });
      try {
        await Promise.all([page.waitForRequest('**/admin/profile'), page.reload()]);
        await page.getByRole('radiogroup', { name: 'Color theme' }).waitFor();
      } finally {
        releaseProfile();
        await page.unrouteAll({ behavior: 'wait' });
      }
      await page.getByRole('radio', { name: 'light', exact: true, checked: true }).waitFor();
      assert.equal(await page.getByRole('radio', { name: 'light', exact: true }).getAttribute('aria-checked'), 'true');
      await page.getByRole('radio', { name: 'system', exact: true }).click();
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await back.click();
      await page.locator('textarea').waitFor();
      if (width < 1120) assert.equal(await page.getByRole('button', { name: 'Open projects and sessions', exact: true }).getAttribute('aria-expanded'), 'false', 'Returning to a Session must not keep a full-screen navigation overlay');
      await withinViewport(page, page.locator('textarea'));
      const motion = await page.locator('[data-layout-mode] aside').first().evaluate(node => getComputedStyle(node).transitionDuration);
      assert.ok(motion.split(',').every(duration => parseFloat(duration) <= 0.00001), motion);
      assert.deepEqual(errors, []);
    });
    await page.close();
  }
  completed = true;
} catch (error) { results.push({ name: 'startup-or-navigation', passed: false, detail: String(error) }); }
finally {
  for (const cleanup of [() => browser?.close(), () => fixture?.close()]) {
    try { await cleanup(); }
    catch (error) { completed = false; results.push({ name: 'cleanup', passed: false, detail: String(error) }); }
  }
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'responsive-production', source: fixture?.source, completed, results }, null, 2));
}
if (!completed || results.some(result => !result.passed)) process.exitCode = 1;
