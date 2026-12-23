import { chromium, type Page } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startWorkbenchBrowser } from './workbench-browser';

const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/orchestration');
await mkdir(output, { recursive: true });
let fixture: Awaited<ReturnType<typeof startWorkbenchBrowser>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let completed = false;
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
const releases: Array<() => void> = [];
async function bounded<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 8000); })]); }
  finally { clearTimeout(timer); }
}
try {
  fixture = await startWorkbenchBrowser({ production: true, actionCapabilities: ['process.spawn', 'process.signal'] });
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page: Page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const host = fixture;
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const network: Array<{ method: string; path: string; status: number }> = [];
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (/^\/(sessions|projects|templates|workflows)\b/.test(path)) network.push({ method: response.request().method(), path, status: response.status() });
  });
  async function check(name: string, action: () => Promise<void>) {
    try { await action(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, detail: String(error) }); }
    await page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });
    console.log(JSON.stringify(results.at(-1)));
  }
  async function openPanel(name: string) {
    const close = page.getByRole('button', { name: 'Close orchestration workbench', exact: true });
    if (await close.isVisible()) await close.click();
    await page.getByRole('button', { name: 'Open workspace panels', exact: true }).click();
    await page.getByRole('button', { name: new RegExp(`^${name}(?: open)?$`) }).click();
  }
  await page.goto(`${host.url}#/home`);
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Orchestration parent');
  await page.getByRole('button', { name: 'Start Session', exact: true }).click();
  await page.locator('textarea').waitFor();
  const parentUrl = page.url();
  const sessionId = new URL(parentUrl).searchParams.get('session')!;
  const hub = page.getByRole('dialog', { name: 'Orchestration workbench', exact: true });
  const context = async () => (await host.request(`/sessions/${sessionId}/orchestration`)).context;
  await check('goal-plan-approve-complete-and-reload', async () => {
    await openPanel('Planning');
    await hub.getByRole('textbox', { name: 'Goal title', exact: true }).fill('Verify isolated workspace');
    await hub.getByRole('button', { name: 'Create Goal', exact: true }).click();
    await hub.getByRole('button', { name: 'Update Goal', exact: true }).waitFor();
    assert.equal((await context()).goal.title, 'Verify isolated workspace');
    await hub.getByRole('textbox', { name: 'Plan title', exact: true }).fill('Safe verification');
    await hub.getByRole('textbox', { name: 'First plan step', exact: true }).fill('Read fixture file');
    await hub.getByRole('button', { name: 'Create Plan', exact: true }).click();
    await hub.getByRole('button', { name: 'Approve Plan', exact: true }).click();
    await hub.getByText('approved', { exact: true }).waitFor();
    await hub.getByRole('button', { name: 'Mark complete', exact: true }).click();
    await hub.getByRole('button', { name: 'Complete Plan', exact: true }).click();
    await hub.getByRole('button', { name: 'Complete Plan', exact: true }).waitFor({ state: 'hidden' });
    const saved = await context();
    assert.equal(saved.plan.completionState, 'completed');
    assert.equal(saved.plan.steps[0].status, 'completed');
    await page.reload();
    await page.locator('textarea').waitFor();
    await openPanel('Planning');
    await page.waitForFunction(() => (document.querySelector('input[aria-label="Goal title"]') as HTMLInputElement)?.value === 'Verify isolated workspace');
    await hub.getByText('Read fixture file', { exact: true }).waitFor();
    assert.equal((await context()).plan.planId, saved.plan.planId);
  });
  await check('template-create-search-and-apply-an-ordinary-session', async () => {
    if (!(await hub.isVisible())) await openPanel('Planning');
    await hub.getByRole('button', { name: 'Template Library', exact: true }).click();
    await hub.getByRole('textbox', { name: 'Template name', exact: true }).fill('Reusable verification');
    await hub.getByRole('button', { name: 'Save Template', exact: true }).click();
    const template = hub.getByRole('article').filter({ hasText: 'Reusable verification' });
    await template.waitFor();
    await hub.getByRole('textbox', { name: 'Search templates', exact: true }).fill('Reusable verification');
    await hub.getByRole('button', { name: 'Search', exact: true }).click();
    await template.getByRole('button', { name: 'Apply to new Session', exact: true }).click();
    await page.waitForURL(url => url.searchParams.has('session') && url.searchParams.get('session') !== sessionId);
    const createdId = new URL(page.url()).searchParams.get('session')!;
    const created = await host.request(`/sessions/${createdId}`);
    assert.equal(created.session.id, createdId);
    await page.locator('textarea').waitFor();
    assert.equal(await hub.isVisible(), false, 'Applying a template must return to its new conversation');
    await page.goto(parentUrl);
    await page.locator('textarea').waitFor();
    await openPanel('Planning');
  });
  await check('workflow-start-and-cancel-persisted-operation', async () => {
    await page.goto(parentUrl);
    await page.locator('textarea').waitFor();
    if (!(await hub.isVisible())) await openPanel('Planning');
    await hub.getByRole('button', { name: 'Workflows', exact: true }).click();
    await hub.getByRole('textbox', { name: 'Workflow name', exact: true }).fill('Fixture review workflow');
    await hub.getByRole('button', { name: 'Save workflow', exact: true }).click();
    await hub.getByRole('article').filter({ hasText: 'Fixture review workflow' }).getByRole('button', { name: 'Start in this Session', exact: true }).click();
    const cancel = hub.getByRole('button', { name: 'Cancel', exact: true });
    await cancel.waitFor();
    const before = (await context()).workflowRuns;
    assert.equal(before.length, 1);
    await cancel.click();
    await hub.getByText('cancelled', { exact: true }).waitFor();
    assert.equal((await context()).workflowRuns[0].operation.state, 'cancelled');
  });
  await check('automation-draft-activate-pause-and-explicit-run', async () => {
    if (!(await hub.isVisible())) await openPanel('Planning');
    await hub.getByRole('button', { name: 'Automations', exact: true }).click();
    await hub.getByRole('textbox', { name: 'Automation name', exact: true }).fill('Fixture daily check');
    await hub.getByRole('button', { name: 'Create draft', exact: true }).click();
    const item = hub.getByRole('article').filter({ hasText: 'Fixture daily check' });
    await item.getByText(/draft ·/).waitFor();
    const list = async () => (await host.request(`/projects/${host.projectId}/automations`)).automations;
    const draft = (await list())[0];
    assert.equal(draft.runs.length, 0);
    await item.getByRole('button', { name: 'Activate', exact: true }).click();
    await item.getByRole('button', { name: 'Pause', exact: true }).click();
    await item.getByText(/paused ·/).waitFor();
    assert.equal((await list())[0].state, 'paused');
    await item.getByRole('button', { name: 'Run now', exact: true }).click();
    await item.getByText(/^Session /).waitFor();
    const after = (await list())[0];
    assert.equal(after.runs.length, 1);
    assert.ok(after.runs[0].sessionId);
    assert.equal(after.state, 'paused', 'Explicit run must not enable periodic scheduling');
  });
  await check('child-session-create-message-and-interrupt', async () => {
    if (await hub.isVisible()) await hub.getByRole('button', { name: 'Close orchestration workbench', exact: true }).click();
    await page.goto(parentUrl);
    await page.locator('textarea').waitFor();
    await openPanel('Agents');
    const agents = page.getByRole('dialog', { name: 'Parallel agents', exact: true });
    await agents.getByRole('textbox', { name: 'Child session title', exact: true }).fill('Fixture child');
    await agents.getByRole('textbox', { name: 'Child session prompt', exact: true }).fill('Read only child verification');
    await agents.getByRole('button', { name: 'Create child Session', exact: true }).click();
    await agents.getByRole('button', { name: 'Open child conversation', exact: true }).waitFor();
    await agents.getByRole('textbox', { name: 'Message child', exact: true }).fill('Keep scope read only');
    await agents.getByRole('button', { name: 'Message child', exact: true }).click();
    await agents.getByText(/Keep scope read only/).waitFor();
    await agents.getByRole('button', { name: 'Interrupt', exact: true }).click();
    await agents.getByText(/Interrupted from parent Session/).waitFor();
    await agents.getByRole('button', { name: 'Open child conversation', exact: true }).click();
    await page.waitForURL(url => url.searchParams.has('session') && url.searchParams.get('session') !== sessionId);
    await page.locator('textarea').waitFor();
    assert.equal(await agents.isVisible(), false);
    assert.ok(new URL(page.url()).hash.startsWith('#/session/'));
  });
  await check('late-parent-planning-response-cannot-populate-child-session', async () => {
    const childId = new URL(page.url()).searchParams.get('session')!;
    assert.notEqual(childId, sessionId);
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), delivered = Promise.withResolvers<void>();
    releases.push(() => release.resolve());
    await page.route(`**/sessions/${sessionId}/orchestration`, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      arrived.resolve();
      await release.promise;
      await route.fulfill({ response });
      delivered.resolve();
    });
    try {
      await page.goto(parentUrl);
      await page.locator('textarea').waitFor();
      await bounded(arrived.promise, 'Parent query did not arrive');
      await page.getByRole('complementary', { name: 'Projects and sessions' }).getByRole('button', { name: /^Fixture child / }).click();
      await page.waitForURL(url => url.searchParams.get('session') === childId);
      await openPanel('Planning');
      await hub.getByRole('button', { name: 'Create Goal', exact: true }).waitFor();
      release.resolve();
      await bounded(delivered.promise, 'Parent query did not settle');
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await hub.getByRole('button', { name: 'Create Goal', exact: true }).isVisible(), true);
      assert.equal(await hub.getByRole('button', { name: 'Update Goal', exact: true }).count(), 0);
      assert.equal(await hub.getByText('Read fixture file', { exact: true }).count(), 0);
    } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  await check('inactive-poll-cannot-read-current-operations-through-the-old-session', async () => {
    const childId = new URL(page.url()).searchParams.get('session')!;
    assert.notEqual(childId, sessionId);
    if (await hub.isVisible()) await hub.getByRole('button', { name: 'Close orchestration workbench', exact: true }).click();
    const rail = page.getByRole('complementary', { name: 'Projects and sessions' });
    await rail.getByRole('button', { name: /^Orchestration parent / }).click();
    await page.waitForURL(url => url.searchParams.get('session') === sessionId);
    await openPanel('Terminal');
    const terminal = page.getByRole('region', { name: 'Session terminal' });
    await terminal.getByRole('textbox', { name: 'Command', exact: true }).fill("printf 'POLLING_OWNER\\n'; sleep 60");
    await terminal.getByRole('button', { name: 'Start foreground command', exact: true }).click();
    await terminal.getByRole('article').getByText('Running', { exact: true }).waitFor();
    const operations = await host.request(`/sessions/${sessionId}/operations`);
    const operationId = operations.operations[0].operation.operationId;
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), delivered = Promise.withResolvers<void>();
    releases.push(() => release.resolve());
    const requests: string[] = [];
    const track = (request: import('playwright').Request) => { requests.push(new URL(request.url()).pathname); };
    page.on('request', track);
    await page.route(`**/sessions/${childId}/operations?*`, async route => {
      const response = await route.fetch();
      arrived.resolve();
      await bounded(release.promise, 'Old poll was not released');
      await route.fulfill({ response }); delivered.resolve();
    });
    try {
      await rail.getByRole('button', { name: /^Fixture child / }).click();
      await bounded(arrived.promise, 'Child poll did not arrive');
      await rail.getByRole('button', { name: /^Orchestration parent / }).click();
      await page.waitForURL(url => url.searchParams.get('session') === sessionId);
      await terminal.getByRole('article').getByText('Running', { exact: true }).waitFor();
      release.resolve(); await bounded(delivered.promise, 'Child poll did not settle');
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(requests.includes(`/sessions/${childId}/operations/${operationId}`), false, 'An inactive effect must not issue a read for another Session’s operation');
      await terminal.getByRole('button', { name: 'Cancel process', exact: true }).click();
      await terminal.getByRole('article').getByText('Cancelled', { exact: true }).waitFor();
    } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); page.off('request', track); }
  });
  await check('late-template-application-must-not-navigate-away-from-selected-session', async () => {
    await page.goto(parentUrl);
    await page.locator('textarea').waitFor();
    await openPanel('Planning');
    await hub.getByRole('button', { name: 'Template Library', exact: true }).click();
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    releases.push(() => release.resolve());
    await page.route('**/templates/*/apply', async route => {
      const response = await route.fetch();
      assert.ok(response.ok());
      arrived.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      await hub.getByRole('button', { name: 'Apply to new Session', exact: true }).first().click();
      await bounded(arrived.promise, 'Template application did not reach the server');
      await hub.getByRole('button', { name: 'Close orchestration workbench', exact: true }).click();
      await page.getByRole('complementary', { name: 'Projects and sessions' }).getByRole('button', { name: /^Fixture child / }).click();
      await page.waitForURL(url => url.searchParams.get('session') !== sessionId);
      const selectedUrl = page.url();
      const delivered = page.waitForResponse(response => response.url().endsWith('/apply'));
      release.resolve();
      await (await delivered).finished();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(page.url(), selectedUrl, 'A completed command may create a Session, but its closed panel cannot navigate');
    } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  for (const spec of [
    { tab: 'Template Library', input: 'Template name', button: 'Save Template', path: '/templates' },
    { tab: 'Workflows', input: 'Workflow name', button: 'Save workflow', path: '/workflows' },
    { tab: 'Automations', input: 'Automation name', button: 'Create draft', path: `/projects/${host.projectId}/automations` },
  ]) {
    await check(`closed-${spec.tab.toLowerCase().replaceAll(' ', '-')}-cannot-refresh-old-project`, async () => {
      await page.goto(parentUrl);
      await page.locator('textarea').waitFor();
      await openPanel('Planning');
      await hub.getByRole('button', { name: spec.tab, exact: true }).click();
      // Wait for initial authoritative lists before recording the follow-up.
      await hub.getByRole('button', { name: 'Apply to new Session', exact: true, includeHidden: true }).first().waitFor({ state: 'attached' });
      await hub.getByRole('textbox', { name: spec.input, exact: true }).fill(`Late ${spec.tab}`);
      const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      releases.push(() => release.resolve());
      let lateReads = 0, closed = false;
      await page.route(`**${spec.path}*`, async route => {
        if (route.request().method() !== 'POST') {
          if (closed) lateReads++;
          return route.continue();
        }
        const response = await route.fetch();
        assert.ok(response.ok());
        arrived.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
      try {
        await hub.getByRole('button', { name: spec.button, exact: true }).click();
        await bounded(arrived.promise, `${spec.tab} create did not arrive`);
        await hub.getByRole('button', { name: 'Close orchestration workbench', exact: true }).click();
        closed = true;
        const delivered = page.waitForResponse(response => new URL(response.url()).pathname === spec.path && response.request().method() === 'POST');
        release.resolve(); await (await delivered).finished();
        await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        assert.equal(lateReads, 0, 'Unmounted panels must not launch a new project selection/query');
      } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
    });
  }
  await check('template-submit-is-single-flight-and-keeps-new-draft', async () => {
    await page.goto(parentUrl); await page.locator('textarea').waitFor();
    await openPanel('Planning');
    await hub.getByRole('button', { name: 'Template Library', exact: true }).click();
    await hub.getByRole('textbox', { name: 'Template name', exact: true }).fill('Single intent');
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    releases.push(() => release.resolve());
    let writes = 0;
    await page.route('**/templates', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      writes++;
      const response = await route.fetch();
      arrived.resolve(); await release.promise;
      await route.fulfill({ response });
    });
    try {
      await hub.getByRole('button', { name: 'Save Template', exact: true }).evaluate(button => {
        (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click();
      });
      await bounded(arrived.promise, 'Template submit did not arrive');
      assert.equal(await hub.getByRole('button', { name: 'Save Template', exact: true }).isDisabled(), true);
      await hub.getByRole('textbox', { name: 'Template name', exact: true }).fill('Next draft');
      release.resolve();
      await hub.getByRole('article').filter({ hasText: 'Single intent' }).waitFor();
      assert.equal(writes, 1);
      assert.equal(await hub.getByRole('textbox', { name: 'Template name', exact: true }).inputValue(), 'Next draft');
    } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  for (const edited of [false, true]) await check(`late-planning-load-${edited ? 'preserves-draft' : 'hydrates-title'}`, async () => {
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    releases.push(() => release.resolve());
    await page.route(`**/sessions/${sessionId}/orchestration`, async route => {
      const response = await route.fetch(); arrived.resolve(); await release.promise;
      await route.fulfill({ response });
    });
    try {
      await page.goto(parentUrl); await page.reload();
      await page.locator('textarea').waitFor();
      await bounded(arrived.promise, 'Planning query did not arrive');
      await openPanel('Planning');
      const title = hub.getByRole('textbox', { name: 'Goal title', exact: true });
      if (edited) await title.fill('Keep my unsaved goal');
      release.resolve();
      await hub.getByRole('button', { name: 'Update Goal', exact: true }).waitFor();
      assert.equal(await title.inputValue(), edited ? 'Keep my unsaved goal' : 'Verify isolated workspace');
    } finally { release.resolve(); await page.unrouteAll({ behavior: 'wait' }); }
  });
  for (const close of [false, true]) await check(`child-create-${close ? 'cannot-refresh-after-close' : 'preserves-next-draft'}`, async () => {
    await page.goto(parentUrl); await page.locator('textarea').waitFor();
    await openPanel('Agents');
    const agents = page.getByRole('dialog', { name: 'Parallel agents', exact: true });
    const title = agents.getByRole('textbox', { name: 'Child session title', exact: true });
    const prompt = agents.getByRole('textbox', { name: 'Child session prompt', exact: true });
    await title.fill(`Delayed child ${close}`); await prompt.fill('Read only');
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    releases.push(() => release.resolve());
    let closed = false, lateReads = 0;
    await page.route(`**/sessions/${sessionId}/children*`, async route => {
      if (route.request().method() !== 'POST') {
        if (closed) lateReads++;
        return route.continue();
      }
      const response = await route.fetch(); assert.ok(response.ok());
      arrived.resolve(); await release.promise; await route.fulfill({ response });
    });
    try {
      await agents.getByRole('button', { name: 'Create child Session', exact: true }).click();
      await bounded(arrived.promise, 'Child create did not arrive');
      if (close) { await agents.getByRole('button', { name: 'Close parallel agents', exact: true }).click(); closed = true; }
      else { await title.fill('Next child draft'); await prompt.fill('Next bounded prompt'); }
      const delivered = page.waitForResponse(response => new URL(response.url()).pathname === `/sessions/${sessionId}/children` && response.request().method() === 'POST');
      release.resolve(); await (await delivered).finished();
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      if (close) assert.equal(lateReads, 0);
      else {
        assert.equal(await title.inputValue(), 'Next child draft');
        assert.equal(await prompt.inputValue(), 'Next bounded prompt');
      }
    } finally {
      release.resolve(); await page.unrouteAll({ behavior: 'wait' });
      if (await agents.isVisible()) await agents.getByRole('button', { name: 'Close parallel agents', exact: true }).click();
    }
  });
  await check('failed-template-create-preserves-input-and-can-retry', async () => {
    await page.goto(parentUrl); await page.locator('textarea').waitFor();
    await openPanel('Planning');
    await hub.getByRole('button', { name: 'Template Library', exact: true }).click();
    const name = hub.getByRole('textbox', { name: 'Template name', exact: true });
    const save = hub.getByRole('button', { name: 'Save Template', exact: true });
    await name.fill('Keep failed template');
    await page.route('**/templates', async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), authorization: 'Bearer invalid-fixture-credential' } });
      assert.equal(response.status(), 401);
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await save.click(); await hub.getByRole('alert').waitFor();
      assert.equal(await name.inputValue(), 'Keep failed template');
      assert.equal(await save.isEnabled(), true);
      await save.click();
      await hub.getByRole('article').filter({ hasText: 'Keep failed template' }).waitFor();
      await hub.getByRole('alert').waitFor({ state: 'hidden' });
    } finally { await page.unrouteAll({ behavior: 'wait' }); }
  });
  assert.deepEqual(errors, [], 'No uncaught browser exceptions');
  await writeFile(resolve(output, 'network.json'), JSON.stringify(network, null, 2));
  completed = true;
} catch (error) { results.push({ name: 'startup-or-exception', passed: false, detail: String(error) }); }
finally {
  for (const release of releases) release();
  for (const cleanup of [() => browser?.close(), () => fixture?.close()]) {
    try { await cleanup(); }
    catch (error) { completed = false; results.push({ name: 'cleanup', passed: false, detail: String(error) }); }
  }
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ suite: 'orchestration', source: fixture?.source, completed, results }, null, 2));
}
if (!completed || results.some(result => !result.passed)) process.exitCode = 1;
