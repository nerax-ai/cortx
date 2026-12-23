import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CortxRuntime, installAgentPlugin } from '../dist/index.js';

test('built Node runtime keeps Session resources, structured output, streaming and cancellation isolated', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-node-platform-'));
  let runtime;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const captured = [];
  try {
    const source = join(root, 'source');
    await mkdir(join(source, 'commands'), { recursive: true });
    await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'shared' }));
    await writeFile(join(source, 'commands', 'one.md'), 'Only one');
    await writeFile(join(source, 'commands', 'two.md'), 'Only two');
    const registryPath = join(root, 'registry.json');
    const installed = await installAgentPlugin({ registryPath, sourcePath: source, creatorPrincipalId: 'admin' });
    runtime = new CortxRuntime({
      language: { async *stream(request) {
        captured.push(request);
        yield { type: 'text-delta', id: 'reply', delta: 'first' };
        await Promise.race([gate, new Promise((_, reject) => {
          const aborted = () => reject(request.abortSignal.reason);
          request.abortSignal.addEventListener('abort', aborted, { once: true });
          if (request.abortSignal.aborted) aborted();
          gate.then(() => request.abortSignal.removeEventListener('abort', aborted));
        })]);
        yield { type: 'text-delta', id: 'reply', delta: 'last' };
        yield { type: 'finish', finishReason: 'stop' };
      } },
      model: 'fixture', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
      pluginRegistryPath: registryPath, toolMode: 'none', maxSessions: 2,
      capabilities: { skills: true, subAgents: false, approval: true },
    });
    const sessions = await Promise.all(['one', 'two'].map((name, i) => runtime.createSession({
      creatorPrincipalId: `user-${i}`, plugins: [installed.id], pluginResources: [`shared:command:${name}`],
      model: `fixture-${i}`,
      responseFormat: { type: 'json-object' },
    })));
    const firstDeltas = sessions.map(session => new Promise(resolve => {
      const unsubscribe = runtime.subscribe(session.id, event => {
        if (event.type === 'text_delta') { unsubscribe(); resolve(event.delta); }
      });
    }));
    await Promise.all(sessions.map(session => runtime.prompt(session.id, 'hello')));
    assert.deepEqual(await Promise.all(firstDeltas), ['first', 'first']);
    assert.ok(sessions.every(session => runtime.getSession(session.id).isRunning));
    await assert.rejects(runtime.prompt(sessions[0].id, 'conflict'), { kind: 'session_busy' });
    await runtime.abort(sessions[0].id);
    assert.equal(runtime.getSession(sessions[1].id).isRunning, true);
    assert.equal(captured.find(request => request.model === 'fixture-1').abortSignal.aborted, false);
    release();
    for (let i = 0; sessions.some(session => runtime.getSession(session.id).isRunning) && i < 200; i++) await delay(5);
    assert.equal(runtime.getSession(sessions[1].id).isRunning, false);
    assert.ok(runtime.getEventHistory(sessions[1].id).some(event => event.type === 'done'));
    assert.ok(!runtime.getEventHistory(sessions[1].id).some(event => event.type === 'error'));
    assert.deepEqual(captured.map(request => request.responseFormat), [{ type: 'json-object' }, { type: 'json-object' }]);
    assert.deepEqual((await runtime.listSessionSkills(sessions[0].id)).map(skill => skill.name), ['shared:command:one']);
    assert.deepEqual((await runtime.listSessionSkills(sessions[1].id)).map(skill => skill.name), ['shared:command:two']);
  } finally {
    release();
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});
