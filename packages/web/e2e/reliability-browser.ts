import { chromium, type Browser, type Page } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/reliability');
await mkdir(output, { recursive: true });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
let completed = false;
try {
  fixture = await startWorkbenchBrowser({ production: true, durable: true });
  const host = fixture;
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const ui = page;
  ui.setDefaultTimeout(8000);
  const errors: string[] = [];
  ui.on('pageerror', error => errors.push(error.message));
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); throw error; }
    finally {
      console.log(JSON.stringify(results.at(-1)));
      await ui.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });
    }
  }
  await check('incompatible-protocol', async () => {
    let handshakes = 0;
    const mutations: string[] = [];
    ui.on('request', request => { if (request.method() !== 'GET' && request.method() !== 'OPTIONS') mutations.push(new URL(request.url()).pathname); });
    await ui.route('**/protocol/handshake', async route => {
      handshakes++;
      // Real Server rejection, not a fabricated client response or diagnostics flag.
      const response = await route.fetch({ headers: { ...route.request().headers(), 'x-cortx-protocol-version': '999' } });
      assert.equal(response.status(), 426);
      await route.fulfill({ response });
    });
    await ui.goto(host.url);
    await ui.getByText('Connection failed', { exact: true }).waitFor();
    await ui.getByText(/protocol versions are incompatible/).waitFor();
    assert.ok(handshakes > 0);
    assert.equal(await ui.getByRole('button', { name: 'Start Session', exact: true }).count(), 0);
    assert.deepEqual(mutations, []);
    await ui.unrouteAll({ behavior: 'wait' });
    await ui.getByRole('button', { name: 'Retry', exact: true }).click();
    await ui.getByRole('button', { name: 'Start Session', exact: true }).waitFor();
  });
  await ui.getByRole('textbox', { name: 'Session title', exact: true }).fill('Recovery conversation');
  await ui.getByRole('button', { name: 'Start Session', exact: true }).click();
  await ui.locator('textarea').waitFor();
  const sessionId = new URL(ui.url()).searchParams.get('session')!;
  assert.ok(sessionId);
  async function send(prompt: string) {
    await ui.locator('textarea').fill(prompt);
    await ui.getByRole('button', { name: 'Send', exact: true }).click();
    await ui.getByText(`Partial reply for ${prompt}`, { exact: true }).waitFor();
    assert.equal(host.runs.at(-1)!.finished, false);
  }
  async function finish(prompt: string) {
    host.runs.at(-1)!.release();
    await ui.getByText(`Partial reply for ${prompt} — complete`, { exact: true }).waitFor();
    await ui.getByRole('button', { name: 'Stop current turn', exact: true }).waitFor({ state: 'hidden' });
  }
  await check('offline-reconnect', async () => {
    await send('NO_REASONING complete while offline');
    const run = host.runs.at(-1)!;
    await ui.locator('textarea').fill('keep this offline draft');
    await ui.context().setOffline(true);
    // Browser offline emulation may leave an already-open SSE socket alive.
    // Drop the real socket too, without restarting or cancelling the Runtime.
    await host.disconnectSockets();
    await ui.getByRole('button', { name: 'Recover event stream', exact: true }).waitFor();
    assert.equal(await ui.locator('textarea').inputValue(), 'keep this offline draft');
    run.release();
    await ui.context().setOffline(false);
    await ui.getByText('Partial reply for NO_REASONING complete while offline — complete', { exact: true }).waitFor();
    await ui.getByText('Live', { exact: true }).waitFor();
    assert.equal(host.runs.filter(run => run.prompt === 'NO_REASONING complete while offline').length, 1);
    assert.equal(await ui.locator('textarea').inputValue(), 'keep this offline draft');
    assert.equal(await ui.getByRole('button', { name: /^Provider reasoning/ }).count(), 0);
    await send('after reconnect'); await finish('after reconnect');
  });
  await check('server-restart-resume', async () => {
    const previous = (await host.request(`/sessions/${sessionId}`)).session.runtimeIncarnation;
    await send('interrupted during restart');
    await ui.locator('textarea').fill('draft survives Server restart');
    const before = host.runs.length;
    await host.restart();
    const restored = (await host.request(`/sessions/${sessionId}`)).session;
    assert.notEqual(restored.runtimeIncarnation, previous);
    assert.equal(restored.id, sessionId);
    await ui.getByText('Live', { exact: true }).waitFor();
    await ui.getByRole('button', { name: 'Stop current turn', exact: true }).waitFor({ state: 'hidden' });
    assert.equal(host.runs.length, before, 'Restoring facts must not automatically submit the interrupted prompt');
    assert.equal(new URL(ui.url()).searchParams.get('session'), sessionId);
    assert.equal(await ui.locator('textarea').inputValue(), 'draft survives Server restart');
    await ui.reload();
    await ui.getByText('Partial reply for after reconnect — complete', { exact: true }).waitFor();
    assert.equal(await ui.locator('textarea').inputValue(), 'draft survives Server restart');
    await send('after Server restart'); await finish('after Server restart');
  });
  await check('long-session', async () => {
    // Seed 70 real turns through the same Server protocol, not fake DOM/history.
    // Then prove pagination/reload and further input with the actual browser.
    for (let index = 0; index < 70; index++) {
      const current = (await host.request(`/sessions/${sessionId}`)).session;
      const prompt = `NO_REASONING history-${index}`;
      await host.request(`/sessions/${sessionId}/prompt`, { method: 'POST', body: JSON.stringify({
        message: prompt, commandId: crypto.randomUUID(), expectedRuntimeIncarnation: current.runtimeIncarnation,
      }) });
      const deadline = Date.now() + 8000;
      while (host.runs.at(-1)?.prompt !== prompt) {
        if (Date.now() > deadline) throw new Error('History fixture prompt did not start');
        await Bun.sleep(10);
      }
      host.runs.at(-1)!.release();
      while ((await host.request(`/sessions/${sessionId}`)).session.runPhase !== 'idle') {
        if (Date.now() > deadline) throw new Error('History fixture prompt did not settle');
        await Bun.sleep(10);
      }
    }
    await ui.reload();
    await ui.getByText('Partial reply for NO_REASONING history-69 — complete', { exact: true }).waitFor();
    const earlier = ui.getByRole('button', { name: /^Load (older|earlier)/ });
    assert.ok(await earlier.count(), 'Long conversation must expose the existing history window');
    for (let page = 0; page < 12 && !await ui.getByText('Partial reply for NO_REASONING history-0 — complete', { exact: true }).isVisible(); page++) {
      await earlier.click();
    }
    await ui.getByText('Partial reply for NO_REASONING history-0 — complete', { exact: true }).waitFor();
    assert.equal(await ui.getByText('Partial reply for NO_REASONING history-0 — complete', { exact: true }).count(), 1);
    await send('after long history'); await finish('after long history');
    assert.equal(new URL(ui.url()).searchParams.get('session'), sessionId);
  });
  assert.deepEqual(errors, []);
  completed = true;
} catch (error) { console.error(error); process.exitCode = 1; }
finally {
  for (const cleanup of [() => browser?.close(), () => fixture?.close()]) {
    try { await cleanup(); }
    catch (error) { completed = false; results.push({ name: 'cleanup', passed: false, detail: String(error) }); }
  }
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'reliability', source: fixture?.source, completed, results }, null, 2));
}
if (!completed || results.some(result => !result.passed)) process.exitCode = 1;
