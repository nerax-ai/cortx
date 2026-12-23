import { expect, test } from 'bun:test';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';

interface Status {
  armed: { mode: string; sessionId: string } | null;
  held: { requestId: number; sessionId: string } | null;
  attempts: Array<{ id: number; sessionId: string; commandId: string; retryOnly?: boolean; forwarded: boolean; fault?: string; returnedStatus?: number }>;
  effects: Array<{ index: number; input: string }>;
  sessions: Array<{ id: string; isRunning: boolean; promptHistory: string[]; inputs: unknown[] }>;
}

test('isolated recovery fixture guards one-shot faults and exposes real receipts/effects without a replacement UI', async () => {
  let output = '';
  const child = Bun.spawn([process.execPath, '--no-env-file', resolve('scripts/ui-browser-fixture.ts'), '--recovery'], {
    stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, NO_COLOR: '1' },
  });
  const readOutput = (async () => { for await (const chunk of child.stdout) output += new TextDecoder().decode(chunk); })();
  const errors = new Response(child.stderr).text();
  let root: string | undefined;
  async function until(check: () => boolean | Promise<boolean>) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) { if (await check()) return; await Bun.sleep(10); }
    throw new Error(`Fixture did not settle: ${output}`);
  }
  try {
    await until(() => output.includes('RECOVERY_BROWSER_FIXTURE='));
    const base = /UI_BROWSER_FIXTURE=(http:\/\/127\.0\.0\.1:\d+)/.exec(output)![1]!;
    const info = JSON.parse(/RECOVERY_BROWSER_FIXTURE=(.+)/.exec(output)![1]!) as { root: string; projectId: string };
    root = info.root;
    const headers = { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' };
    const request = (path: string, body?: unknown, auth = true) => fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: auth ? headers : { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const status = async () => await (await request('/__recovery/status')).json() as Status;
    expect((await request('/')).status).toBe(404);
    expect((await request('/fixture.js')).status).toBe(404);
    expect((await request('/__recovery/status', undefined, false)).status).toBe(401);
    expect((await request('/__recovery/arm', { mode: 'request-loss', sessionId: 'none' }, false)).status).toBe(401);
    expect((await request('/__recovery/arm', { mode: 'invalid', sessionId: 'none' })).status).toBe(400);
    expect((await request('/__recovery/arm', { mode: 'request-loss', sessionId: 'none' })).status).toBe(404);
    expect((await request('/__recovery/release', { requestId: 1 })).status).toBe(409);
    // The real App creates Sessions from Product's canonical workspace, not
    // from the fixture's private startup metadata (which may contain aliases).
    const project = await (await request(`/projects/${info.projectId}`)).json() as {
      project: { revision: number; workspace: { canonicalPath: string } };
    };
    const create = async () => {
      const response = await request('/sessions', { workingDirectory: project.project.workspace.canonicalPath });
      expect(response.status, await response.clone().text()).toBe(201);
      return (await response.json() as { session: { id: string; runtimeIncarnation: string } }).session;
    };
    const a = await create(), b = await create();
    expect((await request('/__recovery/arm', { mode: ['request-loss'], sessionId: a.id })).status).toBe(400);
    expect((await status()).armed).toBeNull();
    const registration = await request(`/projects/${info.projectId}/sessions`, { commandId: 'fixture-product-session', sessionId: a.id,
      expectedProjectRevision: project.project.revision, title: 'Fixture A' });
    expect(registration.status).toBe(201);
    const arm = async (mode: string) => expect((await request('/__recovery/arm', { mode, sessionId: a.id })).status).toBe(200);
    const prompt = (session: typeof a, message: string, commandId: string, retryOnly?: boolean, auth = true) =>
      request(`/sessions/${session.id}/prompt`, { message, commandId, expectedRuntimeIncarnation: session.runtimeIncarnation, ...(retryOnly ? { retryOnly } : {}) }, auth);

    await arm('response-loss');
    expect((await request('/__recovery/arm', { mode: 'request-loss', sessionId: a.id })).status).toBe(409);
    expect((await prompt(a, 'unauthorized', 'forbidden', undefined, false)).status).toBe(401);
    expect((await status()).armed?.mode).toBe('response-loss');
    expect((await prompt(b, 'unrelated-session', 'other-command')).ok).toBe(true);
    expect((await status()).armed?.mode).toBe('response-loss');
    expect((await prompt(a, 'executed-once', 'same-receipt')).status).toBe(503);
    await until(async () => (await status()).effects.length === 2);
    expect((await prompt(a, 'executed-once', 'same-receipt', true)).ok).toBe(true);
    expect((await status()).effects).toHaveLength(2);
    expect((await status()).attempts.slice(-2).map(item => item.commandId)).toEqual(['same-receipt', 'same-receipt']);
    expect((await status()).attempts.at(-1)?.retryOnly).toBe(true);
    await until(async () => (await status()).sessions.every(item => !item.isRunning));

    await arm('request-loss');
    expect((await prompt(a, 'not-forwarded', 'missing-receipt')).status).toBe(503);
    expect((await status()).attempts.at(-1)?.forwarded).toBe(false);
    const missing = await prompt(a, 'not-forwarded', 'missing-receipt', true);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: { retryable: false, details: { reason: 'command_receipt_unavailable' } } });
    expect((await status()).effects).toHaveLength(2);
    expect((await prompt(a, 'not-forwarded', 'explicit-new')).ok).toBe(true);
    await until(async () => (await status()).effects.length === 3 && (await status()).sessions.every(item => !item.isRunning));

    await arm('delayed-failure');
    let resolved = false;
    const delayed = prompt(a, 'late-failure', 'held-command', true).then(response => { resolved = true; return response; });
    await until(async () => Boolean((await status()).held));
    const held = (await status()).held!;
    expect(resolved).toBe(false);
    expect((await request('/__recovery/release', { requestId: held.requestId }, false)).status).toBe(401);
    expect((await request('/__recovery/release', { requestId: held.requestId + 1 })).status).toBe(409);
    expect((await request('/__recovery/release', { requestId: held.requestId })).status).toBe(200);
    expect((await delayed).status).toBe(503);
    const completed = await status();
    expect(completed.held).toBeNull();
    expect(completed.effects).toHaveLength(3);
    expect(completed.sessions.find(item => item.id === a.id)?.promptHistory).toEqual(['executed-once', 'not-forwarded']);
    expect(completed.sessions.find(item => item.id === a.id)?.inputs).toHaveLength(2);

    // Closing the original fixture releases its held request and deletes only
    // its own temporary workspace; do not leave a gate alive after verification.
    await arm('delayed-failure');
    const closing = prompt(a, 'shutdown', 'shutdown-command').catch(() => undefined);
    await until(async () => Boolean((await status()).held));
    child.kill('SIGTERM');
    expect(await child.exited).toBe(0);
    await closing;
    await expect(access(root)).rejects.toThrow();
  } finally {
    if (child.exitCode === null) { child.kill('SIGTERM'); await child.exited; }
    await readOutput;
    const stderr = await errors;
    if (child.exitCode !== 0) throw new Error(output + stderr);
  }
}, 20000);

test('the original UI-host fixture remains the default mode', async () => {
  let output = '';
  const child = Bun.spawn([process.execPath, '--no-env-file', resolve('scripts/ui-browser-fixture.ts')], {
    stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, NO_COLOR: '1' },
  });
  const readOutput = (async () => { for await (const chunk of child.stdout) output += new TextDecoder().decode(chunk); })();
  const errors = new Response(child.stderr).text();
  try {
    const deadline = Date.now() + 10000;
    while (!output.includes('UI_BROWSER_FIXTURE=') && child.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
    const base = /UI_BROWSER_FIXTURE=(http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
    expect(base, output).toBeDefined();
    const page = await fetch(base!);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<title>UI host fixture</title>');
    expect((await fetch(`${base}/fixture.js`)).status).toBe(200);
    expect((await fetch(`${base}/fixture-status`)).status).toBe(200);
    expect((await fetch(`${base}/__recovery/status`, { headers: { Authorization: 'Bearer fixture-key' } })).status).toBe(404);
    expect(output).not.toContain('RECOVERY_BROWSER_FIXTURE=');
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    expect(await child.exited).toBe(0);
    await readOutput;
    await errors;
  }
}, 15000);
