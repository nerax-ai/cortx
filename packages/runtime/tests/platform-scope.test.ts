import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageClient } from '@synax-ai/core';
import type { LanguageRequest } from '@synax-ai/sdk';
import { CortxRuntime } from '../src/runtime.js';
import { FileDurableRunStore } from '../src/durable/file-store.js';
import { installAgentPlugin, manageAgentPlugin, readAgentPluginInventory } from '../src/assets/agent-plugin-registry.js';
import { parseRuntimeSessionSnapshot } from '../src/durable/migrations.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(durable = false, hooks = false) {
  const root = await mkdtemp(join(tmpdir(), 'cortx-platform-scope-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(join(source, 'skills', 'one'), { recursive: true });
  await mkdir(join(source, 'skills', 'two'), { recursive: true });
  await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'shared', ...(hooks ? {
    hooks: { hooks: { UserPromptSubmit: [{ hooks: ['FIRST', 'SECOND'].map(text => ({
      type: 'command', command: process.execPath,
      args: ['-e', `console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:'${text}_HOOK'}}))`],
    })) }] } },
  } : {}) }));
  await writeFile(join(source, 'skills', 'one', 'SKILL.md'), '---\nname: one\n---\nONLY_ONE');
  await writeFile(join(source, 'skills', 'two', 'SKILL.md'), '---\nname: two\n---\nONLY_TWO');
  const registryPath = join(root, 'registry.json');
  const installed = await installAgentPlugin({ registryPath, sourcePath: source, creatorPrincipalId: 'owner' });
  const requests: LanguageRequest[] = [];
  const store = durable ? new FileDurableRunStore({ root: join(root, 'state') }) : undefined;
  const create = () => {
    const runtime = new CortxRuntime({
      language: { async *stream(request: LanguageRequest) {
        requests.push(structuredClone({ ...request, abortSignal: undefined }));
        yield { type: 'text-delta', id: 'reply', delta: '{"ok":true}' };
        yield { type: 'finish', finishReason: 'stop' };
      } } as LanguageClient,
      model: 'fixture', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
      pluginRegistryPath: registryPath, toolMode: 'none',
      capabilities: { skills: true, subAgents: false, approval: true }, durableStore: store,
    });
    cleanups.push(() => runtime.close());
    return runtime;
  };
  return { root, source, registryPath, installed, requests, create, store };
}

async function run(runtime: CortxRuntime, id: string, succeeds = true) {
  await runtime.prompt(id, 'hello');
  for (let i = 0; runtime.getSession(id).isRunning && i < 500; i++) await Bun.sleep(5);
  expect(runtime.getSession(id).isRunning).toBe(false);
  expect(runtime.getEventHistory(id).some(event => event.type === 'error')).toBe(!succeeds);
}

test('two Sessions independently attenuate one installed Plugin without mutating its inventory', async () => {
  const f = await fixture();
  const runtime = f.create();
  const selected = ['shared:skill:one'];
  const a = await runtime.createSession({ creatorPrincipalId: 'alice', plugins: [f.installed.id], pluginResources: selected });
  selected.push('shared:skill:two');
  const b = await runtime.createSession({ creatorPrincipalId: 'bob', plugins: [f.installed.id], pluginResources: ['shared:skill:two'] });
  const empty = await runtime.createSession({ plugins: [f.installed.id], pluginResources: [] });
  expect(a.pluginResources).toEqual(['shared:skill:one']);
  expect(b.pluginResources).toEqual(['shared:skill:two']);
  expect((await runtime.listSessionSkills(a.id)).map(skill => skill.name)).toEqual(['shared:skill:one']);
  expect((await runtime.listSessionSkills(b.id)).map(skill => skill.name)).toEqual(['shared:skill:two']);
  expect(await runtime.listSessionSkills(empty.id)).toEqual([]);
  expect((await readAgentPluginInventory(f.registryPath))[0]?.selection).toBeUndefined();
  await expect(runtime.createSession({ creatorPrincipalId: 'bob' }, { inheritResourcesFrom: a.id })).rejects.toThrow('principal');
  await expect(runtime.createSession({ pluginResources: ['shared:skill:two'] }, { inheritResourcesFrom: a.id })).rejects.toThrow('expand');
  const child = await runtime.createSession({ pluginResources: [] }, { inheritResourcesFrom: a.id });
  expect(child.creatorPrincipalId).toBe('alice');
  expect(await runtime.listSessionSkills(child.id)).toEqual([]);
  await runtime.updateSession(a.id, { pluginResources: [] });
  expect(await runtime.listSessionSkills(a.id)).toEqual([]);
  expect((await runtime.listSessionSkills(b.id)).map(skill => skill.name)).toEqual(['shared:skill:two']);
  await expect(runtime.createSession({ plugins: [f.installed.id], pluginResources: ['shared:skill:missing'] })).rejects.toThrow();
});

test('selection and structured output survive copy and durable restore and reach the actual Core model request', async () => {
  const f = await fixture(true);
  const runtime = f.create();
  const responseFormat = { type: 'json-schema' as const, name: 'answer', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } };
  const session = await runtime.createSession({ creatorPrincipalId: 'alice', plugins: [f.installed.id], pluginResources: ['shared:skill:one'], responseFormat });
  responseFormat.schema.required.push('mutated');
  await run(runtime, session.id);
  expect(f.requests[0]?.responseFormat?.schema?.required).toEqual(['ok']);
  const copied = await runtime.duplicateSession(session.id);
  expect(copied.pluginResources).toEqual(['shared:skill:one']);
  await runtime.close();
  const restored = f.create();
  await restored.restoreDurableSessions();
  expect(restored.getSession(session.id).pluginResources).toEqual(['shared:skill:one']);
  expect(restored.getSession(session.id).creatorPrincipalId).toBe('alice');
  await run(restored, session.id);
  expect(f.requests.at(-1)?.responseFormat?.schema?.required).toEqual(['ok']);
});

test('a Session allowlist cannot bypass installation policy, trust or the immutable creator identity', async () => {
  const f = await fixture(false, true);
  const runtime = f.create();
  const hooks = f.installed.plugin.resources.filter(resource => resource.kind === 'hook');
  expect(hooks).toHaveLength(2);
  const allowed = hooks[0]!;
  const blocked = hooks[1]!;
  const untrusted = await runtime.createSession({ creatorPrincipalId: 'owner', plugins: [f.installed.id], pluginResources: [allowed.id] });
  await run(runtime, untrusted.id);
  expect(JSON.stringify(f.requests.at(-1))).not.toContain('_HOOK');
  await manageAgentPlugin({ registryPath: f.registryPath, id: f.installed.id, creatorPrincipalId: 'owner', change: {
    trust: { granted: true, fingerprint: f.installed.fingerprint! }, selection: [allowed.id],
  } });
  await expect(runtime.createSession({ plugins: [f.installed.id], pluginResources: [blocked.id] })).rejects.toThrow();
  const owner = await runtime.createSession({ creatorPrincipalId: 'owner', plugins: [f.installed.id], pluginResources: [allowed.id] });
  await run(runtime, owner.id);
  const text = JSON.stringify(f.requests.at(-1));
  expect(text).toContain('FIRST_HOOK');
  expect(text).not.toContain('SECOND_HOOK');
  const other = await runtime.createSession({ creatorPrincipalId: 'other', plugins: [f.installed.id], pluginResources: [allowed.id] });
  const before = f.requests.length;
  await run(runtime, other.id, false);
  expect(f.requests).toHaveLength(before);
  expect(runtime.getEventHistory(other.id).filter(event => event.type === 'error').map(event => event.error.message)).toContain('Host denied Hook execution');
});

test('publishing an immutable installation revision leaves an existing Session prompt snapshot unchanged', async () => {
  const f = await fixture();
  const runtime = f.create();
  const old = await runtime.createSession({ plugins: [f.installed.id], pluginResources: ['shared:skill:one'] });
  await writeFile(join(f.source, 'skills', 'one', 'SKILL.md'), '---\nname: one\n---\nVERSION_TWO');
  const revision = await installAgentPlugin({ registryPath: f.registryPath, sourcePath: f.source, id: 'shared-v2', creatorPrincipalId: 'owner' });
  const next = await runtime.createSession({ plugins: [revision.id], pluginResources: ['shared:skill:one'] });
  expect((await runtime.listSessionSkills(old.id))[0]?.content).toBe('ONLY_ONE');
  expect((await runtime.listSessionSkills(next.id))[0]?.content).toBe('VERSION_TWO');
  await manageAgentPlugin({ registryPath: f.registryPath, id: revision.id, creatorPrincipalId: 'owner', change: { enabled: false } });
  await expect(runtime.createSession({ plugins: [revision.id] })).rejects.toThrow();
  expect((await runtime.listSessionSkills(old.id))[0]?.content).toBe('ONLY_ONE');
});

test('invalid output formats and malformed durable allowlists fail closed', async () => {
  const f = await fixture(true);
  const runtime = f.create();
  for (const responseFormat of [null, {}, { type: 'json-schema' }, { type: 'text', strict: 'yes' }]) {
    await expect(runtime.createSession({ responseFormat: responseFormat as never })).rejects.toThrow('responseFormat');
  }
  const session = await runtime.createSession();
  const snapshot = await f.store!.loadRuntimeSession(session.id);
  expect(parseRuntimeSessionSnapshot(snapshot)?.id).toBe(session.id);
  expect(parseRuntimeSessionSnapshot({ ...snapshot, pluginResources: null })).toBeUndefined();
  expect(parseRuntimeSessionSnapshot({ ...snapshot, pluginResources: [42] })).toBeUndefined();
  expect(parseRuntimeSessionSnapshot({ ...snapshot, responseFormat: { type: 'json-schema' } })).toBeUndefined();
});

test('a bound Markdown Agent cannot silently retain role content after its resources change', async () => {
  const f = await fixture();
  await mkdir(join(f.source, 'agents'));
  await writeFile(join(f.source, 'agents', 'inspect.md'), '---\nname: inspect\nskills: [one]\n---\nInspect using the required skill.');
  const installed = await installAgentPlugin({ registryPath: f.registryPath, sourcePath: f.source, id: 'agent-revision', creatorPrincipalId: 'owner' });
  const runtime = f.create();
  const selection = ['shared:agent:inspect', 'shared:skill:one'];
  await expect(runtime.createSession({ agent: { plugin: installed.id, id: 'inspect' }, pluginResources: ['shared:agent:inspect'] })).rejects.toThrow('Skill');
  const session = await runtime.createSession({ agent: { plugin: installed.id, id: 'inspect' }, pluginResources: selection });
  expect(session.system).toContain('ONLY_ONE');
  await expect(runtime.updateSession(session.id, { pluginResources: [] })).rejects.toThrow('bound Agent');
  await expect(runtime.updateSession(session.id, { plugins: [] })).rejects.toThrow('bound Agent');
  await expect(runtime.createSession({ pluginResources: [] }, { inheritResourcesFrom: session.id })).rejects.toThrow('bound Agent');
  await runtime.updateSession(session.id, { pluginResources: selection.slice().reverse(), model: 'another-model' });
  expect(runtime.getSession(session.id).model).toBe('another-model');
  expect(runtime.getSession(session.id).pluginResources?.slice().sort()).toEqual(selection.slice().sort());
  const copy = await runtime.duplicateSession(session.id);
  expect(copy.system).toContain('ONLY_ONE');
  expect(copy.pluginResources).toEqual(runtime.getSession(session.id).pluginResources);
});
