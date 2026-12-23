import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { CortxApiClient, RemoteRuntimeClient } from '../packages/client/dist/index.js';
import { startWorkbenchBrowser } from '../packages/web/e2e/workbench-browser';

// Reuse the product browser fixture and public clients. No parallel Runtime or
// direct writes to its inventory, grants, Session records or command receipts.
const output = resolve(process.env.CORTX_E2E_OUTPUT ?? 'output/playwright/consumer-composition');
await mkdir(output, { recursive: true });
const fixture = await startWorkbenchBrowser({ production: true, durable: true });
const api = new CortxApiClient(fixture.apiKey, fixture.baseURL);
const remote = new RemoteRuntimeClient({ apiKey: fixture.apiKey, baseUrl: fixture.baseURL });
const results: Array<{ name: string; passed: boolean; detail?: string }> = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let sessionId: string | undefined;
async function until(check: () => Promise<boolean> | boolean, label: string) {
  const deadline = Date.now() + 10_000;
  while (!await check()) {
    if (Date.now() >= deadline) throw Error(`Timed out: ${label}`);
    await Bun.sleep(20);
  }
}
async function check(name: string, action: () => Promise<void>) {
  try { await action(); results.push({ name, passed: true }); }
  catch (error) { results.push({ name, passed: false, detail: String(error) }); throw error; }
  finally { console.log(JSON.stringify(results.at(-1))); }
}
try {
  const source = join(fixture.workspace, 'composition-plugin');
  await mkdir(join(source, '.claude-plugin'), { recursive: true });
  await mkdir(join(source, 'agents'));
  await mkdir(join(source, 'hooks'));
  await writeFile(join(source, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'composition', version: '1.0.0' }));
  await writeFile(join(source, 'agents', 'inspector.md'), '---\nname: inspector\ndescription: Inspect the owned composition fixture\ntools: []\n---\nOnly inspect the owned fixture.');
  await writeFile(join(source, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: process.execPath, args: ['${PLUGIN_ROOT}/hook.cjs'] }] }],
  } }));
  await writeFile(join(source, 'hook.cjs'), "require('node:fs').appendFileSync('composition-hook-count', 'executed\\n');");
  const countHooks = async () => (await readFile(join(fixture.workspace, 'composition-hook-count'), 'utf8')).trim().split('\n').length;
  browser = await chromium.launch({ channel: process.platform === 'darwin' ? 'chrome' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let pluginId = '', fingerprint = '', agentId = '';
  const openPlugins = () => page.getByRole('button', { name: 'Agent Plugins', exact: true }).click();
  const card = () => page.getByRole('article', { name: `Agent Plugin ${pluginId}`, exact: true });
  await check('api-install-and-fingerprint-trust-are-the-same-web-and-remote-inventory', async () => {
    await assert.rejects(new CortxApiClient('invalid-owned-key', fixture.baseURL).listAgentPlugins(), { status: 401 });
    const installed = await api.installAgentPlugin({ path: source, id: 'composition' });
    pluginId = installed.id; fingerprint = installed.fingerprint!;
    assert.equal(installed.format, 'claude');
    assert.equal(installed.trusted, false);
    assert.deepEqual(installed.resources.map(item => item.kind).sort(), ['agent', 'hook']);
    assert.deepEqual(await remote.listAgentPlugins(), await api.listAgentPlugins());
    await page.goto(fixture.url);
    await page.getByRole('button', { name: 'Capabilities', exact: true }).click();
    await openPlugins();
    await card().getByRole('heading').filter({ hasText: 'No valid trust' }).waitFor();
    await api.manageAgentPlugin(pluginId, { trust: { fingerprint, granted: true } });
    await page.reload();
    await openPlugins();
    await card().getByRole('heading').filter({ hasText: 'Current content trusted' }).waitFor();
    assert.equal((await remote.listAgentPlugins())[0]?.trusted, true);
    const agent = (await api.listAgents()).find(item => item.plugin === pluginId);
    assert.ok(agent); agentId = agent.id;
    assert.deepEqual(await remote.listAgents(), await api.listAgents());
  });
  await check('web-launch-renders-incremental-text-before-provider-finish-and-remote-sees-the-same-session', async () => {
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Cross-client parent');
    await page.getByRole('button', { name: 'Start Session', exact: true }).click();
    await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    await page.getByRole('button', { name: 'Open Agent resources', exact: true }).click();
    await page.getByTitle(`${pluginId}/${agentId}`, { exact: true }).click();
    await page.locator('textarea').fill('Cross-client inspection');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('Partial reply for Cross-client inspection', { exact: true }).waitFor();
    await page.getByText('Reasoning for Cross-client inspection', { exact: true }).waitFor();
    sessionId = new URL(page.url()).searchParams.get('session')!;
    assert.ok(sessionId);
    const current = await remote.getSession(sessionId);
    assert.equal(current.agent, agentId);
    assert.ok(current.plugins?.includes(pluginId));
    assert.notEqual(current.runPhase, 'idle');
    assert.equal(fixture.runs.length, 1);
    assert.equal(fixture.runs[0]!.finished, false);
    assert.equal(await countHooks(), 1);
  });
  await check('reload-recovers-the-original-run-and-completed-history-without-resubmission', async () => {
    const before = await remote.getSession(sessionId!);
    assert.ok(before.runtimeIncarnation);
    assert.equal(typeof before.runStartedAt, 'number');
    assert.equal(before.isRunning, true);
    await page.reload();
    await page.getByRole('main', { name: 'Conversation workbench' }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('session'), sessionId);
    const after = await api.getSession(sessionId!);
    assert.equal(after.runtimeIncarnation, before.runtimeIncarnation);
    assert.equal(after.runStartedAt, before.runStartedAt);
    assert.equal(after.isRunning, true);
    assert.equal(fixture.runs.length, 1);
    fixture.runs[0]!.release();
    await page.getByText('Partial reply for Cross-client inspection — complete', { exact: true }).waitFor();
    await until(async () => (await remote.getSession(sessionId!)).runPhase === 'idle', 'first run settles');
    await page.reload();
    await page.getByText('Partial reply for Cross-client inspection — complete', { exact: true }).waitFor();
    assert.match(JSON.stringify(await api.getEventHistory(sessionId!)), /Cross-client inspection/);
    assert.equal(fixture.runs.length, 1);
    assert.equal(await countHooks(), 1);
  });
  await check('remote-prompt-and-cancel-project-into-the-existing-web-session-once', async () => {
    await remote.prompt(sessionId!, 'Remote client follow-up');
    await page.getByText('Partial reply for Remote client follow-up', { exact: true }).waitFor();
    assert.equal(fixture.runs.length, 2);
    assert.equal(fixture.runs[1]!.finished, false);
    assert.equal(await countHooks(), 2);
    await remote.abort(sessionId!);
    await until(() => fixture.runs[1]!.aborted, 'Provider observes cancellation');
    await until(async () => (await api.getSession(sessionId!)).runPhase === 'idle', 'cancelled run settles');
    await page.getByRole('button', { name: 'Send', exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('session'), sessionId);
    assert.equal(fixture.runs.length, 2);
  });
  await check('api-revocation-removes-hook-execution-and-uninstall-removes-resources-without-deleting-history-or-source', async () => {
    await api.manageAgentPlugin(pluginId, { trust: { fingerprint, granted: false } });
    assert.equal((await remote.listAgentPlugins())[0]?.trusted, false);
    await page.getByRole('button', { name: 'Capabilities', exact: true }).click();
    await openPlugins();
    // Cross-client resource inventory is read on demand, not a pushed catalog.
    await page.getByRole('button', { name: 'Refresh inventory', exact: true }).click();
    await card().getByRole('heading').filter({ hasText: 'No valid trust' }).waitFor();
    await remote.prompt(sessionId!, 'Revoked executable resource');
    await until(() => fixture.runs.length === 3 && fixture.runs[2]!.partial, 'text run after revocation');
    assert.equal(await countHooks(), 2, 'revoked executable Hook must not run again');
    await remote.abort(sessionId!);
    await until(async () => (await api.getSession(sessionId!)).runPhase === 'idle', 'revoked run settles');
    const history = await api.getEventHistory(sessionId!);
    assert.ok(history.events.length > 0);
    assert.match(JSON.stringify(history.events), /Partial reply for Cross-client inspection — complete/);
    assert.match(JSON.stringify(history.events), /Reasoning for Cross-client inspection/);
    assert.equal((await api.uninstallAgentPlugin(pluginId)).cleanupPending, false);
    await page.reload();
    await openPlugins();
    const manager = page.getByRole('region', { name: 'Agent Plugins', exact: true });
    await manager.waitFor();
    await manager.getByRole('button', { name: 'Refresh inventory', exact: true }).click();
    await manager.getByRole('status').filter({ hasText: 'Inventory refreshed.' }).waitFor();
    await card().waitFor({ state: 'hidden' });
    assert.deepEqual(await api.listAgentPlugins(), []);
    assert.deepEqual(await remote.listAgentPlugins(), []);
    assert.equal((await remote.listAgents()).some(item => item.plugin === pluginId), false);
    assert.equal((await api.getSession(sessionId!)).id, sessionId);
    assert.deepEqual((await api.getEventHistory(sessionId!)).events, history.events);
    await page.getByRole('button', { name: 'Back to session', exact: true }).click();
    await page.getByText('Partial reply for Cross-client inspection — complete', { exact: true }).waitFor();
    const reasoning = page.getByRole('button', { name: /Provider reasoning/ }).first();
    assert.equal(await reasoning.getAttribute('aria-expanded'), 'false');
    await reasoning.click();
    await page.getByText('Reasoning for Cross-client inspection', { exact: true }).waitFor();
    assert.match(await readFile(join(source, '.claude-plugin', 'plugin.json'), 'utf8'), /composition/);
    assert.equal(await countHooks(), 2);
    assert.equal(fixture.runs.length, 3);
  });
  assert.deepEqual(errors, []);
  await page.screenshot({ path: join(output, 'composition.png'), fullPage: true });
} finally {
  try { await remote.close(); await browser?.close(); }
  finally {
    try { await fixture.close(); }
    finally { await writeFile(join(output, 'results.json'), JSON.stringify({ source: fixture.source, environment: 'owned-loopback-public-api-remote-client-original-web-local-synax', sessionId, results }, null, 2)); }
  }
}
