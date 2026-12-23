import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/interactions');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser({ userRequests: true });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.url);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Typed interactions');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  const dialog = page.getByRole('dialog');
  async function prompt(text: string) {
    await page.getByRole('main', { name: 'Conversation workbench' }).locator('textarea').fill(text);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await dialog.getByText(text, { exact: true }).waitFor();
  }
  async function completed(text: string) {
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText(`Tool round completed: ${text}`, { exact: true }).waitFor();
  }
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true }); throw error; }
    finally { console.log(JSON.stringify(results.at(-1))); }
  }
  await check('typed-answer-double-click-is-one-command-and-input-is-locked', async () => {
    const text = 'INTERACTION input single command';
    await prompt(text);
    await dialog.getByRole('textbox').fill('east');
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const commands: unknown[] = [];
    await page.route(`**/sessions/${sessionId}/answer`, async route => {
      commands.push(route.request().postDataJSON()); started.resolve(); await release.promise;
      await route.continue();
    });
    try {
      await dialog.getByRole('button', { name: 'Submit', exact: true }).evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
      await started.promise;
      assert.equal(await dialog.getByRole('textbox').isDisabled(), true);
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(commands.length, 1);
    } finally { release.resolve(); }
    await completed(text);
    await page.unroute(`**/sessions/${sessionId}/answer`);
    assert.deepEqual(fixture.interactions.at(-1)?.result, { status: 'answered', value: 'east' });
  });
  await check('unknown-answer-can-only-check-original-receipt-until-explicit-new-intent', async () => {
    const text = 'INTERACTION input preserve original';
    await prompt(text);
    await dialog.getByRole('textbox').fill('keep this answer');
    const commands: Array<{ commandId: string; retryOnly?: boolean; answer: unknown }> = [];
    await page.route(`**/sessions/${sessionId}/answer`, async route => {
      commands.push(route.request().postDataJSON());
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-fixture-key' } });
      assert.equal(response.status(), 401); await route.fulfill({ response });
    });
    await dialog.getByRole('button', { name: 'Submit', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    await page.unroute(`**/sessions/${sessionId}/answer`);
    await page.route(`**/sessions/${sessionId}/answer`, async route => { commands.push(route.request().postDataJSON()); await route.continue(); });
    assert.equal(await dialog.getByRole('textbox').inputValue(), 'keep this answer');
    assert.equal(await dialog.getByRole('textbox').isDisabled(), true);
    await dialog.getByRole('button', { name: 'Check original answer result', exact: true }).click();
    await dialog.getByRole('alert').getByText(/Command result is unknown or expired/).waitFor();
    assert.equal(commands[1]!.commandId, commands[0]!.commandId);
    assert.equal(commands[1]!.retryOnly, true);
    assert.deepEqual(commands[1]!.answer, commands[0]!.answer);
    assert.equal(fixture.interactions.some(item => item.prompt === text), false);
    await dialog.getByRole('button', { name: 'Resubmit…', exact: true }).click();
    // A real queued-input change refreshes the Session projection. Only reorder
    // JSON object fields in one HTTP response; values and array order are intact.
    // Later refreshes must not leave extra fulfill callbacks during teardown.
    const refreshed = Promise.withResolvers<void>();
    await page.route(`**/sessions/${sessionId}`, async route => {
      const response = await route.fetch();
      const reorder = (value: unknown): unknown => Array.isArray(value) ? value.map(reorder)
        : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reorder(item)])) : value;
      await route.fulfill({ response, json: reorder(await response.json()) });
      refreshed.resolve();
    }, { times: 1 });
    const { session } = await fixture.request(`/sessions/${sessionId}`);
    const inputId = crypto.randomUUID();
    await fixture.request(`/sessions/${sessionId}/follow-up`, { method: 'POST', body: JSON.stringify({
      commandId: crypto.randomUUID(), runtimeIncarnation: session.runtimeIncarnation, inputId, message: 'Pending projection refresh' }) });
    await refreshed.promise;
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    assert.equal(await dialog.getByRole('textbox').inputValue(), 'keep this answer');
    assert.equal(await dialog.getByRole('textbox').isDisabled(), true);
    await dialog.getByRole('button', { name: 'I checked the current request; resubmit', exact: true }).waitFor();
    await fixture.request(`/sessions/${sessionId}/follow-up/${inputId}/cancel`, { method: 'POST', body: JSON.stringify({
      commandId: crypto.randomUUID(), runtimeIncarnation: session.runtimeIncarnation }) });
    await dialog.getByRole('button', { name: 'I checked the current request; resubmit', exact: true }).click();
    await completed(text);
    assert.notEqual(commands[2]!.commandId, commands[0]!.commandId);
    assert.equal(fixture.interactions.filter(item => item.prompt === text).length, 1);
    // Projection refreshes can still be in flight after the answer completes.
    // Drain their fulfill callbacks before disabling interception or a late
    // callback will try to fulfill a request Playwright has already released.
    await page.unrouteAll({ behavior: 'wait' });
  });
  await check('confirm-select-notify-and-cancel-keep-their-typed-meaning', async () => {
    for (const [kind, button, result] of [
      ['confirm', 'No', { status: 'answered', value: false }],
      ['select', 'West', { status: 'answered', value: 'west' }],
      ['notify', 'Got it', { status: 'answered', value: null }],
      ['input', 'Cancel', { status: 'cancelled' }],
    ] as const) {
      const text = `INTERACTION ${kind} semantics`;
      await prompt(text);
      assert.equal(await dialog.getByRole('button', { name: 'Allow', exact: true }).count(), 0);
      await dialog.getByRole('button', { name: button, exact: true }).click();
      await completed(text);
      assert.deepEqual(fixture.interactions.at(-1)?.result, result);
    }
  });
  await check('a-late-answer-failure-cannot-contaminate-another-session-dialog', async () => {
    const { session: other } = await fixture.request('/sessions', { method: 'POST', body: JSON.stringify({ workingDirectory: fixture.workspace }) });
    const { project } = await fixture.request(`/projects/${fixture.projectId}`);
    await fixture.request(`/projects/${fixture.projectId}/sessions`, { method: 'POST', body: JSON.stringify({ commandId: crypto.randomUUID(),
      expectedProjectRevision: project.revision, sessionId: other.id, title: 'Other interaction owner' }) });
    await prompt('INTERACTION input old owner');
    await dialog.getByRole('textbox').fill('old answer');
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    await page.route(`**/sessions/${sessionId}/answer`, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-fixture-key' } });
      assert.equal(response.status(), 401); started.resolve(); await release.promise;
      try { await route.fulfill({ response }); } finally { delivered.resolve(); }
    });
    try {
      await dialog.getByRole('button', { name: 'Submit', exact: true }).click();
      await started.promise;
      await page.evaluate(({ projectId, sessionId }) => {
        const next = new URL(location.href); next.searchParams.set('project', projectId); next.searchParams.set('session', sessionId); next.hash = `/session/${sessionId}`;
        history.pushState({}, '', next); dispatchEvent(new PopStateEvent('popstate'));
      }, { projectId: fixture.projectId, sessionId: other.id });
      await dialog.waitFor({ state: 'hidden' });
      const text = 'INTERACTION input new owner';
      await prompt(text);
      await dialog.getByRole('textbox').fill('new draft');
      release.resolve(); await delivered.promise;
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await dialog.getByRole('alert').count(), 0);
      assert.equal(await dialog.getByRole('textbox').inputValue(), 'new draft');
      await dialog.getByRole('button', { name: 'Submit', exact: true }).click();
      await completed(text);
      assert.deepEqual(fixture.interactions.at(-1)?.result, { status: 'answered', value: 'new draft' });
    } finally { release.resolve(); await page.unroute(`**/sessions/${sessionId}/answer`); }
  });
  assert.deepEqual(errors, []);
  await page.screenshot({ path: resolve(output, 'interactions.png'), fullPage: true });
} finally {
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ source: fixture.source, environment: 'owned-loopback-real-server-local-synax', results }, null, 2));
  await browser?.close(); await fixture.close();
}
