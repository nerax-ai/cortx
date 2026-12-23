import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/requests');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser({ userRequests: true });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.url);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Requests');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  async function prompt(text: string) {
    await page.getByRole('main', { name: 'Conversation workbench' }).locator('textarea').fill(text);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByRole('dialog').waitFor();
  }
  async function check(name: string, body: () => Promise<void>) {
    try { await body(); results.push({ name, passed: true }); }
    catch (error) {
      results.push({ name, passed: false, detail: String(error) });
      await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });
      await page.unrouteAll({ behavior: 'wait' });
      // Abort only this fixture's run; a failed scenario must not strand the next.
      const stop = page.getByRole('dialog').getByRole('button', { name: 'Stop run', exact: true });
      if (await stop.isVisible()) { await stop.click(); await page.getByRole('dialog').waitFor({ state: 'hidden' }); }
    }
    console.log(JSON.stringify(results.at(-1)));
  }
  await check('ordinary-question-is-not-tool-approval', async () => {
    await prompt('QUESTION Choose a region');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: 'Input requested', exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Allow', exact: true }).count(), 0);
    await dialog.getByRole('textbox').fill('region-west');
    await dialog.getByRole('button', { name: 'Submit answer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('Tool round completed: QUESTION Choose a region', { exact: true }).waitFor();
    assert.deepEqual(fixture.answers, ['region-west']);
    assert.deepEqual(fixture.writes, []);
  });
  await check('answer-failure-keeps-response-and-prevents-double-submit', async () => {
    await prompt('QUESTION Preserve my answer');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox').fill('keep this answer');
    const gate = Promise.withResolvers<void>();
    let requests = 0;
    await page.route(`**/sessions/${sessionId}/answer`, async route => {
      requests++;
      await gate.promise;
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-owned-fixture-credential' } });
      assert.equal(response.status(), 401);
      await route.fulfill({ response });
    });
    try {
      await dialog.getByRole('button', { name: 'Submit answer', exact: true }).evaluate(node => {
        (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click();
      });
      await page.waitForFunction(() => document.querySelector('[role="dialog"] button:last-child')?.hasAttribute('disabled'));
    } finally { gate.resolve(); }
    await dialog.getByRole('alert').waitFor();
    assert.equal(requests, 1);
    assert.equal(await dialog.getByRole('textbox').inputValue(), 'keep this answer');
    await page.unroute(`**/sessions/${sessionId}/answer`);
    await dialog.getByRole('button', { name: 'Check original answer receipt', exact: true }).click();
    await dialog.getByRole('alert').getByText(/Command result is unknown or expired/).waitFor();
    assert.equal(fixture.answers.includes('keep this answer'), false, 'Receipt lookup cannot issue a new answer');
    await dialog.getByRole('button', { name: 'Send a new answer…', exact: true }).click();
    await dialog.getByRole('button', { name: 'I reviewed the request — send again', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('Tool round completed: QUESTION Preserve my answer', { exact: true }).waitFor();
    assert.equal(fixture.answers.at(-1), 'keep this answer');
  });
  await check('tool-approval-shows-input-and-deny-prevents-write', async () => {
    await prompt('APPROVAL <script>window.fixtureInjection = true</script>');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: 'Approval required', exact: true }).waitFor();
    await dialog.getByText('fixture_write', { exact: true }).waitFor();
    await dialog.getByLabel('Tool input').waitFor();
    assert.match(await dialog.getByLabel('Tool input').textContent() ?? '', /<script>/);
    assert.equal(await page.evaluate(() => (window as unknown as { fixtureInjection?: boolean }).fixtureInjection), undefined);
    await dialog.getByRole('button', { name: 'Deny', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('Tool round completed: APPROVAL <script>window.fixtureInjection = true</script>', { exact: true }).waitFor();
    assert.deepEqual(fixture.writes, []);
  });
  await check('allow-executes-once-and-stop-does-not-authorize', async () => {
    await prompt('APPROVAL accepted once');
    await page.getByRole('dialog').getByRole('button', { name: 'Allow', exact: true }).evaluate(node => {
      (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click();
    });
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByText('Tool round completed: APPROVAL accepted once', { exact: true }).waitFor();
    assert.deepEqual(fixture.writes, ['APPROVAL accepted once']);
    assert.equal(await readFile(resolve(fixture.workspace, 'approved.txt'), 'utf8'), 'APPROVAL accepted once');
    await prompt('APPROVAL must not execute');
    await page.getByRole('dialog').getByRole('button', { name: 'Stop run', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(fixture.writes, ['APPROVAL accepted once']);
  });
  await check('failed-stop-recovers-inside-the-pending-request-dialog', async () => {
    await prompt('APPROVAL Stop with a lost command');
    await page.route(`**/sessions/${sessionId}/abort`, route => route.abort('failed'), { times: 1 });
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Stop run', exact: true }).click();
    await dialog.getByRole('button', { name: 'Check original receipt (no new execution)', exact: true }).waitFor();
    for (const name of ['Allow', 'Deny', 'Stop run']) assert.equal(await dialog.getByRole('button', { name, exact: true }).isDisabled(), true);
    await dialog.getByRole('button', { name: 'Check original receipt (no new execution)', exact: true }).click();
    await dialog.getByRole('button', { name: 'Execute again as a new intent…', exact: true }).waitFor();
    const { session } = await fixture.request(`/sessions/${sessionId}`);
    assert.equal(session.isRunning, true, 'Receipt check must not implicitly abort');
    await dialog.getByRole('button', { name: 'Execute again as a new intent…', exact: true }).click();
    await dialog.getByRole('button', { name: 'I checked the effects — execute again', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(fixture.writes, ['APPROVAL accepted once']);
  });
  await check('stale-request-binding-is-rejected-at-execution', async () => {
    await prompt('APPROVAL cannot reuse an earlier run');
    await page.route(`**/sessions/${sessionId}/answer`, async route => {
      const body = route.request().postDataJSON();
      assert.equal(typeof body.expectedRequest?.runId, 'number', 'Web sends the displayed Runtime occurrence');
      assert.equal(body.expectedRequest.requestId, body.toolCallId);
      const response = await route.fetch({ postData: JSON.stringify({ ...body,
        expectedRequest: { ...body.expectedRequest, runId: body.expectedRequest.runId - 1 } }) });
      assert.equal(response.status(), 409);
      await route.fulfill({ response });
    }, { times: 1 });
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
    await dialog.getByRole('alert').getByText(/Pending request changed/).waitFor();
    assert.deepEqual(fixture.writes, ['APPROVAL accepted once']);
    await dialog.getByRole('button', { name: 'Stop run', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(fixture.writes, ['APPROVAL accepted once']);
  });
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  await page.screenshot({ path: resolve(output, 'requests-complete.png'), fullPage: true });
} finally {
  await browser?.close();
  await fixture.close();
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'requests', source: fixture.source, results }, null, 2));
}
if (results.some(result => !result.passed)) process.exitCode = 1;
