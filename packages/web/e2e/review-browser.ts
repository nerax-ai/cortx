import { chromium, type Page } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PortableCommandEnvelope } from '@cortx-ai/sdk';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/review');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser({ reviewActions: true, userRequests: true });
const review = fixture.review!;
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.url);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Proposal review');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  const dialog = page.getByRole('dialog', { name: 'Authorize Action Proposal' });
  async function openReview(target: Page) {
    if (!await target.getByRole('region', { name: 'Session review summary' }).isVisible()) {
      await target.getByRole('button', { name: 'Open workspace panels' }).click();
      await target.getByRole('button', { name: 'Review', exact: true }).click();
    }
  }
  async function show(message: string) {
    review.control.now = Date.now();
    const proposal = await review.propose(fixture.projectId, sessionId, message);
    await openReview(page);
    await page.getByRole('button', { name: 'Retry / refresh', exact: true }).click();
    await page.getByRole('group', { name: `Action Proposal ${proposal.proposalId}`, exact: true }).getByRole('button', { name: 'Review action…', exact: true }).click();
    await dialog.waitFor();
    return proposal;
  }
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) {
      results.push({ name, passed: false, detail: String(error) });
      await page.clock.setFixedTime(new Date());
      await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
    console.log(JSON.stringify(results.at(-1)));
  }
  await check('agent-history-scope-is-read-only-and-independent-of-git', async () => {
    const url = '**/sessions/' + sessionId + '/events/history?*';
    await page.route(url, route => route.fulfill({ json: {
      page: { hasMoreBefore: false }, events: [{ sessionId, runId: 4, sequence: 1, timestamp: 1,
        event: { type: 'tool_result', toolCallId: 'edited-a', result: 'ok',
          details: { kind: 'file_edit', path: 'docs/test.txt', lines: [{ kind: 'add', text: 'recorded' }] } } }],
    } }));
    try {
      await page.getByRole('button', { name: 'Changes', exact: true }).click();
      await page.getByRole('button', { name: 'Agent history', exact: true }).click();
      const panel = page.getByRole('region', { name: 'Agent changes' });
      await panel.getByRole('combobox').selectOption('4');
      await panel.getByText('docs/test.txt · partial').click();
      await panel.getByText('Run 4 · file_edit · #1 · result').click();
      await panel.getByText('+recorded', { exact: true }).waitFor();
      assert.equal(await panel.getByText('Stage', { exact: true }).count(), 0);
      await page.getByRole('button', { name: 'Close workspace resource panel' }).click();
    } finally { await page.unroute(url); }
  });
  await check('binding-is-visible-escaped-and-cancel-does-not-authorize', async () => {
    const proposal = await show('<script>window.proposalInjection=true</script>');
    assert.equal(await dialog.evaluate(node => node.scrollTop), 0, 'Open at the action summary, not scrolled to the approval button');
    for (const name of ['Parameters', 'Effects', 'Resource revisions', 'Destinations', 'Egress policy']) await dialog.getByLabel(name, { exact: true }).waitFor();
    assert.match(await dialog.getByLabel('Parameters', { exact: true }).innerText(), /<script>/);
    assert.match(await dialog.innerText(), /fixture-agent.*principal web-fixture/);
    assert.equal(await page.evaluate(() => (window as unknown as { proposalInjection?: boolean }).proposalInjection), undefined);
    await page.screenshot({ path: resolve(output, 'proposal-binding.png'), fullPage: true });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(review.control.effects, 0);
    assert.equal((await review.proposals.get(proposal.proposalId))!.state, 'proposed');
    await page.waitForFunction(() => document.activeElement?.textContent === 'Review action…');
  });
  await check('approve-double-click-and-second-client-execute-only-once', async () => {
    const proposal = await show('One real file effect');
    // Independent clients avoid Playwright focus emulation keeping both pages'
    // SSE connections foreground-active in one HTTP/1 connection pool.
    const second = await browser!.newPage({ viewport: { width: 1440, height: 1000 } });
    second.setDefaultTimeout(6000);
    const gate = Promise.withResolvers<void>();
    try {
      await second.goto(page.url());
      try { await second.getByRole('main', { name: 'Conversation workbench' }).waitFor(); }
      catch (error) { await second.screenshot({ path: resolve(output, 'second-tab-startup.png'), fullPage: true }); console.log(await second.locator('body').innerText()); throw error; }
      await openReview(second);
      await second.getByRole('group', { name: `Action Proposal ${proposal.proposalId}`, exact: true }).getByRole('button').click();
      review.control.holdEffect = () => gate.promise;
      let requests = 0;
      await page.route('**/action-proposals/*/approve', async route => { requests++; await route.continue(); });
      await dialog.getByRole('button', { name: 'Approve once', exact: true }).evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
      await until(() => review.control.effects === 1);
      const secondDialog = second.getByRole('dialog', { name: 'Authorize Action Proposal' });
      const request = second.waitForRequest(request => request.url().includes('/action-proposals/'));
      const response = second.waitForResponse(response => response.url().includes('/action-proposals/'));
      await secondDialog.getByRole('button', { name: 'Approve once', exact: true }).click();
      await request;
      gate.resolve();
      assert.equal((await response).status(), 200);
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(requests, 1);
      // HTTP success precedes React's receipt handling and Dialog exit. Wait
      // for that success to settle; visibility during exit is not a failure.
      await secondDialog.waitFor({ state: 'hidden' });
      assert.equal(review.control.effects, 1);
      assert.equal(JSON.parse(await readFile(resolve(fixture.workspace, 'proposal-effect.json'), 'utf8')).message, 'One real file effect');
    } finally { gate.resolve(); review.control.holdEffect = undefined; await second.close(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  await check('lost-response-replays-the-same-proposal-without-a-second-effect', async () => {
    const proposal = await show('Lost response');
    const effects = review.control.effects;
    await page.route('**/action-proposals/*/approve', async route => {
      const result = await route.fetch(); assert.equal(result.status(), 200);
      await route.abort('failed');
    }, { times: 1 });
    await dialog.getByRole('button', { name: 'Approve once', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    assert.equal((await review.proposals.get(proposal.proposalId))!.state, 'executed');
    await page.clock.setFixedTime(new Date(proposal.expiresAt + 1));
    review.control.now = proposal.expiresAt + 1;
    await dialog.getByRole('button', { name: 'Retry this same Proposal', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.clock.setFixedTime(new Date());
    assert.equal(review.control.effects, effects + 1);
  });
  await check('disconnect-during-execution-and-expired-retry-preserve-the-original-receipt', async () => {
    const proposal = await show('In-flight expiry');
    const effects = review.control.effects;
    const gate = Promise.withResolvers<void>();
    const originalGet = review.proposals.get.bind(review.proposals);
    let reads = 0;
    review.proposals.get = async id => { const value = await originalGet(id); if (id === proposal.proposalId) reads++; return value; };
    let originalResponse: Promise<import('playwright').APIResponse> | undefined;
    review.control.holdEffect = () => gate.promise;
    try {
      await page.route('**/action-proposals/*/approve', async route => {
        originalResponse = route.fetch();
        // Break only the browser response while the real HTTP effect remains held.
        await until(() => review.control.effects === effects + 1);
        await route.abort('failed');
      }, { times: 1 });
      await dialog.getByRole('button', { name: 'Approve once', exact: true }).click();
      await dialog.getByRole('alert').waitFor();
      assert.equal((await originalGet(proposal.proposalId))!.state, 'executing');
      await page.clock.setFixedTime(new Date(proposal.expiresAt + 1));
      review.control.now = proposal.expiresAt + 1;
      reads = 0;
      await dialog.getByRole('button', { name: 'Retry this same Proposal', exact: true }).click();
      // Scope read + approval read + execute read: retry has reached the service.
      await until(() => reads >= 3);
      assert.equal((await originalGet(proposal.proposalId))!.state, 'executing');
      gate.resolve();
      const original = await originalResponse!;
      assert.equal(original.status(), 200);
      const receipt = await original.json();
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual((await originalGet(proposal.proposalId))!.executionReceipt, receipt);
      assert.equal(review.control.effects, effects + 1);
    } finally {
      gate.resolve(); await originalResponse?.catch(() => undefined);
      review.proposals.get = originalGet; review.control.holdEffect = undefined;
      await page.clock.setFixedTime(new Date());
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
  await check('other-identity-cannot-approve-the-displayed-binding', async () => {
    const proposal = await show('Owner only');
    const effects = review.control.effects;
    await page.route('**/action-proposals/*/approve', async route => {
      const result = await route.fetch({ headers: { ...route.request().headers(), authorization: `Bearer ${fixture.otherApiKey}` } });
      assert.equal(result.status(), 403);
      await route.fulfill({ response: result });
    }, { times: 1 });
    await dialog.getByRole('button', { name: 'Approve once', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    assert.equal(review.control.effects, effects);
    assert.equal((await review.proposals.get(proposal.proposalId))!.state, 'proposed');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  });
  await check('changed-parameters-and-expired-proposal-fail-without-effects', async () => {
    const proposal = await show('Original parameters');
    const effects = review.control.effects;
    const changed = structuredClone(proposal);
    const command = changed.parameters as unknown as PortableCommandEnvelope;
    command.input = { expectedRevision: review.control.revision, message: 'Not reviewed' };
    assert.equal((await review.proposals.compareAndSwap(proposal.proposalId, { revision: proposal.revision, state: proposal.state }, { ...changed, revision: changed.revision + 1 })).applied, true);
    await dialog.getByRole('button', { name: 'Approve once', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    assert.equal(review.control.effects, effects);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    const expired = await show('Will expire on server');
    review.control.now = expired.expiresAt + 1;
    await dialog.getByRole('button', { name: 'Approve once', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    assert.equal(review.control.effects, effects);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  });
  await check('ordinary-yes-answer-cannot-authorize-proposal', async () => {
    const proposal = await show('Not authorized by yes');
    const effects = review.control.effects;
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('main', { name: 'Conversation workbench' }).locator('textarea').fill('QUESTION This is not authorization');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const question = page.getByRole('dialog', { name: 'Input requested' });
    await question.getByRole('textbox').fill('yes');
    await question.getByRole('button', { name: 'Submit answer', exact: true }).click();
    await question.waitFor({ state: 'hidden' });
    await page.getByText('Tool round completed: QUESTION This is not authorization', { exact: true }).waitFor();
    assert.equal((await review.proposals.get(proposal.proposalId))!.state, 'proposed');
    assert.equal(review.control.effects, effects);
  });
  await check('approved-but-not-yet-executed-proposal-can-resume-after-reload', async () => {
    const proposal = await show('Resume an already approved action');
    const effects = review.control.effects;
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await review.approveOnly(proposal);
    await page.reload();
    await openReview(page);
    await page.getByRole('group', { name: `Action Proposal ${proposal.proposalId}`, exact: true }).getByRole('button').click();
    await dialog.getByRole('button', { name: 'Resume approved action', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(review.control.effects, effects + 1);
    assert.equal((await review.proposals.get(proposal.proposalId))!.state, 'executed');
  });
  await check('late-review-response-does-not-bring-old-approvals-into-new-session', async () => {
    const original = await show('Only belongs to the old Session');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    const held = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    await page.route(`**/sessions/${sessionId}/review?*`, async route => {
      const response = await route.fetch();
      arrived.resolve();
      await held.promise;
      try { await route.fulfill({ response }); } finally { delivered.resolve(); }
    }, { times: 1 });
    try {
      await page.getByRole('button', { name: 'Retry / refresh', exact: true }).click();
      await arrived.promise;
      await page.getByRole('button', { name: 'New session in Workbench fixture', exact: true }).click();
      await page.waitForFunction(old => { const selected = new URL(location.href).searchParams.get('session'); return selected && selected !== old; }, sessionId);
      const nextSession = new URL(page.url()).searchParams.get('session')!;
      const next = await review.propose(fixture.projectId, nextSession, 'New Session binding');
      await openReview(page);
      await page.getByRole('button', { name: 'Retry / refresh', exact: true }).click();
      const nextRow = page.getByRole('group', { name: `Action Proposal ${next.proposalId}`, exact: true });
      await nextRow.waitFor();
      held.resolve();
      await delivered.promise;
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await nextRow.getByRole('button').click();
      await dialog.getByLabel('Parameters', { exact: true }).getByText(/New Session binding/).waitFor();
      assert.equal(await page.getByRole('group', { name: `Action Proposal ${original.proposalId}`, exact: true }).count(), 0);
      assert.equal(await dialog.getByLabel('Parameters', { exact: true }).innerText().then(value => value.includes(sessionId)), false);
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    } finally { held.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  await page.screenshot({ path: resolve(output, 'review-complete.png'), fullPage: true });
} finally {
  await browser?.close();
  await fixture.close();
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'review', source: fixture.source, results }, null, 2));
}
if (results.some(result => !result.passed)) process.exitCode = 1;

async function until(condition: () => boolean) {
  const deadline = Date.now() + 6000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('Fixture condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
