import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';

export async function runFilesBrowser(fixture: { url: string; workspace: string; source: unknown }) {
  const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/files');
  await mkdir(output, { recursive: true });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let chrome: ReturnType<typeof spawn> | undefined;
  let launchError: Error | undefined;
  const profile = await mkdtemp(resolve(tmpdir(), 'cortx-files-browser-'));
  const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
  const requests: Array<{ page: string; path: string; status: number }> = [];
  try {
    // Native visibility requires noDefaults on a CDP default context: focus
    // emulation belongs to Playwright's session and cannot be undone by another
    // CDP session. This fresh profile never attaches to the user's browser.
    chrome = spawn(
      process.env.CORTX_E2E_CHROME ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
      [
        `--user-data-dir=${profile}`,
        // Headless Chrome preserves native tab visibility even on a macOS desktop
        // that reports both tabs visible. Keep the real hidden-state assertions.
        '--headless=new',
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--window-size=1440,1000',
        'about:blank',
      ],
      { stdio: 'ignore', env: { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, TMPDIR: process.env.TMPDIR } },
    );
    chrome.once('error', (error) => {
      launchError = error;
    });
    const deadline = Date.now() + 15_000;
    let port = '';
    while (!port) {
      port = await readFile(resolve(profile, 'DevToolsActivePort'), 'utf8').then(
        (value) => value.split('\n')[0]!,
        () => '',
      );
      if (launchError || chrome.exitCode !== null || Date.now() > deadline)
        throw new Error('Isolated Chrome startup failed', { cause: launchError });
      if (!port) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });
    const context = browser.contexts()[0]!;
    const page = await context.newPage();
    page.on('response', (response) => {
      if (!response.url().includes('node_modules'))
        requests.push({ page: 'first', path: new URL(response.url()).pathname, status: response.status() });
    });
    page.setDefaultTimeout(10_000);
    await page.goto(fixture.url);
    await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('File editing');
    await page.getByRole('button', { name: 'Start Session', exact: true }).click();
    await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    await page.getByText('Live', { exact: true }).waitFor();
    const url = page.url();
    async function edit(target: typeof page, path: string, editable = true) {
      if (!(await target.getByRole('tree', { name: 'File tree' }).isVisible())) {
        await target.getByRole('button', { name: 'Files', exact: true }).click();
      }
      await target.getByRole('treeitem').filter({ hasText: path }).click();
      await target.getByRole('button', { name: 'Edit text', exact: true }).click();
      if (editable) await target.getByRole('textbox', { name: 'File content' }).waitFor();
    }
    let second: typeof page | undefined;
    try {
      await edit(page, 'example.txt');
      second = await context.newPage();
      await second.bringToFront();
      await page.waitForFunction(() => document.visibilityState === 'hidden', undefined, { polling: 100 });
      second.on('response', (response) => {
        if (!response.url().includes('node_modules'))
          requests.push({ page: 'second', path: new URL(response.url()).pathname, status: response.status() });
      });
      second.setDefaultTimeout(10_000);
      await second.goto(url);
      try {
        await second.getByText('Live', { exact: true }).waitFor();
      } catch (error) {
        console.log(
          JSON.stringify({
            visibility: [
              await page.evaluate(() => document.visibilityState),
              await second.evaluate(() => document.visibilityState),
            ],
          }),
        );
        await second.screenshot({ path: resolve(output, 'second.png'), fullPage: true });
        throw error;
      }
      await edit(second, 'example.txt');
      await page.bringToFront();
      await second.waitForFunction(() => document.visibilityState === 'hidden', undefined, { polling: 100 });
      await page.getByRole('textbox', { name: 'File content' }).fill('first tab saved\n');
      await page.getByRole('button', { name: 'Save file', exact: true }).click();
      await page.getByText('Saved and verified.', { exact: true }).waitFor();
      assert.equal(await readFile(resolve(fixture.workspace, 'example.txt'), 'utf8'), 'first tab saved\n');
      await page.getByRole('button', { name: 'Close editor', exact: true }).click();
      await page.getByText('first tab saved', { exact: true }).waitFor();
      const refresh = await page.getByRole('region', { name: 'Workspace files' }).getByRole('button', { name: 'Refresh', exact: true }).boundingBox();
      const closePanel = await page.getByRole('button', { name: 'Close workspace resource panel' }).boundingBox();
      assert.ok(refresh && closePanel && refresh.x + refresh.width <= closePanel.x, 'Refresh and panel close targets must not overlap');
      await second.bringToFront();
      await second.getByRole('textbox', { name: 'File content' }).fill('second tab draft\n');
      await second.getByRole('button', { name: 'Save file', exact: true }).click();
      await second.getByRole('alert').filter({ hasText: 'changed' }).waitFor();
      assert.equal(await second.getByRole('textbox', { name: 'File content' }).inputValue(), 'second tab draft\n');
      assert.equal(await readFile(resolve(fixture.workspace, 'example.txt'), 'utf8'), 'first tab saved\n');
      results.push({ name: 'two-tabs-conflict-preserves-draft-and-disk', passed: true });
    } catch (error) {
      results.push({ name: 'two-tabs-conflict-preserves-draft-and-disk', passed: false, detail: String(error) });
      await page.screenshot({ path: resolve(output, 'file-editor.png'), fullPage: true });
    } finally {
      await second?.close();
      await page.bringToFront();
    }

    for (const [name, original, replacement] of [
      ['format.json', '{  "x": 1 }\r\n', '{  "x": 2 }\r\n'],
      [
        'source.html',
        '<script>window.untrustedExecuted = true</script><b>original</b>',
        '<script>window.untrustedExecuted = true</script><b>edited</b>',
      ],
      ['bom.txt', '\ufefforiginal\r\n', '\ufeffedited\r\n'],
      ['cr.txt', 'original\rline\r', 'edited\rline\r'],
      ['empty.txt', 'erase me', ''],
    ]) {
      try {
        await writeFile(resolve(fixture.workspace, name!), original!);
        await page
          .getByRole('region', { name: 'Workspace files' })
          .getByRole('button', { name: 'Refresh', exact: true })
          .click();
        await edit(page, name!);
        assert.equal(
          await page.getByRole('textbox', { name: 'File content' }).inputValue(),
          original!.replace(/\r\n|\r/g, '\n'),
        );
        await page.getByRole('textbox', { name: 'File content' }).fill(replacement!);
        await page.getByRole('button', { name: 'Save file', exact: true }).click();
        await page.getByText('Saved and verified.', { exact: true }).waitFor();
        assert.equal(await readFile(resolve(fixture.workspace, name!), 'utf8'), replacement);
        assert.equal(await page.evaluate(() => 'untrustedExecuted' in window), false);
        await page.getByRole('button', { name: 'Close editor', exact: true }).click();
        results.push({ name: `raw-edit-${name}`, passed: true });
      } catch (error) {
        results.push({ name: `raw-edit-${name}`, passed: false, detail: String(error) });
        await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });
        break;
      }
    }
    try {
      await writeFile(resolve(fixture.workspace, 'binary.bin'), new Uint8Array([0, 1, 2, 255]));
      await page
        .getByRole('region', { name: 'Workspace files' })
        .getByRole('button', { name: 'Refresh', exact: true })
        .click();
      await edit(page, 'binary.bin', false);
      await page.getByRole('alert').filter({ hasText: 'UTF-8' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Save file', exact: true }).isEnabled(), false);
      await page.getByRole('button', { name: 'Close editor', exact: true }).click();
      await edit(page, 'example.txt');
      await page.getByRole('textbox', { name: 'File content' }).fill('unsaved draft');
      await page.getByRole('button', { name: 'Close editor', exact: true }).click();
      await page.getByRole('button', { name: 'Keep editing', exact: true }).click();
      assert.equal(await page.getByRole('textbox', { name: 'File content' }).inputValue(), 'unsaved draft');
      await page.getByRole('button', { name: 'Close editor', exact: true }).click();
      await page.getByRole('button', { name: 'Discard and close', exact: true }).click();
      assert.equal(await readFile(resolve(fixture.workspace, 'example.txt'), 'utf8'), 'first tab saved\n');
      results.push({ name: 'binary-rejected-and-dirty-close-protected', passed: true });
      await page.screenshot({ path: resolve(output, 'files-complete.png'), fullPage: true });
    } catch (error) {
      results.push({ name: 'binary-rejected-and-dirty-close-protected', passed: false, detail: String(error) });
    }
    try {
      await edit(page, 'example.txt');
      await page.getByRole('textbox', { name: 'File content' }).fill('committed with lost response\n');
      let saves = 0;
      await page.route('**/workspace/save', async (route) => {
        saves++;
        const response = await route.fetch();
        assert.equal(response.status(), 200); // The actual server committed the write.
        await route.abort('failed'); // Lose only the response; never fake success.
      });
      await page.getByRole('button', { name: 'Save file', exact: true }).click();
      await page.getByRole('button', { name: 'Verify saved content', exact: true }).waitFor();
      assert.equal(await readFile(resolve(fixture.workspace, 'example.txt'), 'utf8'), 'committed with lost response\n');
      assert.equal(
        await page.getByRole('textbox', { name: 'File content' }).inputValue(),
        'committed with lost response\n',
      );
      assert.equal(await page.getByRole('button', { name: 'Save file', exact: true }).isEnabled(), false);
      await page.getByRole('button', { name: 'Verify saved content', exact: true }).click();
      await page.getByText('Saved and verified.', { exact: true }).waitFor();
      assert.equal(saves, 1);
      await page.unroute('**/workspace/save');
      await page.getByRole('button', { name: 'Close editor', exact: true }).click();
      results.push({ name: 'lost-save-response-verified-without-resubmitting', passed: true });
    } catch (error) {
      results.push({ name: 'lost-save-response-verified-without-resubmitting', passed: false, detail: String(error) });
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
        const exited = once(chrome, 'exit');
        chrome.kill();
        await exited;
      }
      await rm(profile, { recursive: true, force: true });
    }
    await writeFile(
      resolve(output, 'results.json'),
      JSON.stringify({ suite: 'files', source: fixture.source, results }, null, 2),
    );
    await writeFile(resolve(output, 'network.json'), JSON.stringify(requests, null, 2));
  }
  console.log(JSON.stringify(results, null, 2));
  if (results.some((result) => !result.passed)) process.exitCode = 1;
}
