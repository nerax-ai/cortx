import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CortxRuntime, type RuntimeCommandOptions } from '../src/index.js';
import { Synax } from '@synax-ai/core';

async function fixture(run: (runtime: CortxRuntime, id: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'cortx-retry-only-'));
  const synax = new Synax({ providers: [], groups: [] });
  const language = synax.language;
  language.stream = async function* () {
    yield { type: 'finish', finishReason: 'stop', usage: {
      inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    } };
  };
  const runtime = new CortxRuntime({
    language,
    model: 'original', toolMode: 'none', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
    capabilities: { skills: false, subAgents: false, approval: false },
  });
  try { await run(runtime, (await runtime.createSession()).id); }
  finally { await runtime.close(); await synax.close(); await rm(root, { recursive: true, force: true }); }
}
function command(runtime: CortxRuntime, commandId: string, retryOnly = false): RuntimeCommandOptions {
  return { commandId, expectedRuntimeIncarnation: runtime.runtimeIncarnation, retryOnly };
}

test('a never-delivered retry-only command returns unknown without executing', async () => {
  await fixture(async (runtime, id) => {
    await expect(runtime.updateSession(id, { model: 'must-not-change' }, command(runtime, 'never-sent', true)))
      .rejects.toMatchObject({ kind: 'conflict', details: { reason: 'command_receipt_unavailable' } });
    expect(runtime.getSession(id).model).toBe('original');
    await expect(runtime.abort(id, command(runtime, 'never-aborted', true)))
      .rejects.toMatchObject({ kind: 'conflict', details: { reason: 'command_receipt_unavailable' } });
  });
});

test('after the actual 256 receipt limit an old retry cannot execute its side effect again', async () => {
  await fixture(async (runtime, id) => {
    await runtime.updateSession(id, { model: 'first' }, command(runtime, 'first'));
    await runtime.updateSession(id, { model: 'current' }, command(runtime, 'current'));
    for (let i = 0; i < 255; i++) await runtime.answer(id, 'not-pending', String(i), command(runtime, `answer-${i}`));
    await expect(runtime.updateSession(id, { model: 'first' }, command(runtime, 'first', true)))
      .rejects.toMatchObject({ kind: 'conflict', details: { reason: 'command_receipt_unavailable' } });
    expect(runtime.getSession(id).model).toBe('current');
  });
});

test('retained retry replays a result, while payload conflict and old incarnation still reject', async () => {
  await fixture(async (runtime, id) => {
    const accepted = await runtime.updateSession(id, { model: 'first' }, command(runtime, 'first'));
    await runtime.updateSession(id, { model: 'current' }, command(runtime, 'current'));
    expect(await runtime.updateSession(id, { model: 'first' }, command(runtime, 'first', true))).toEqual(accepted);
    expect(runtime.getSession(id).model).toBe('current');
    await expect(runtime.updateSession(id, { model: 'different' }, command(runtime, 'first', true))).rejects.toMatchObject({ kind: 'conflict' });
    await expect(runtime.updateSession(id, { model: 'first' }, { ...command(runtime, 'first', true), expectedRuntimeIncarnation: 'retired' })).rejects.toMatchObject({ kind: 'conflict' });
  });
});

test('retry-only requires both command identity and runtime fence', async () => {
  await fixture(async (runtime, id) => {
    for (const options of [{ retryOnly: true }, { commandId: 'id', retryOnly: true }]) {
      await expect(runtime.updateSession(id, { model: 'unsafe' }, options as RuntimeCommandOptions)).rejects.toMatchObject({ kind: 'invalid_request' });
    }
    expect(runtime.getSession(id).model).toBe('original');
  });
});

test('retry-only joins an existing in-flight command and validates its payload before queueing', async () => {
  await fixture(async (runtime, id) => {
    const first = runtime.updateSession(id, { model: 'accepted' }, command(runtime, 'pending'));
    const retry = runtime.updateSession(id, { model: 'accepted' }, command(runtime, 'pending', true));
    const conflict = runtime.updateSession(id, { model: 'wrong' }, command(runtime, 'pending', true));
    await expect(conflict).rejects.toMatchObject({ kind: 'conflict' });
    const [accepted, replay] = await Promise.all([first, retry]);
    expect(replay).toEqual(accepted);
    expect(runtime.getSession(id).model).toBe('accepted');
  });
});
