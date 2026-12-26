import { checkName } from './locales/zh-CN';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageClient } from '@synax-ai/core';
import type { LanguageMessage, SkillInfo } from '@cortx-ai/sdk';
import { CortxRuntime, FileDurableRunStore, RuntimeChildSessionPort } from '../src/index.js';
import * as runtimeApi from '../src/index.js';
import { installAgentPlugin } from '../src/assets/agent-plugin-registry.js';
import { createSkillExtensions } from '../src/capabilities/skills/extension.js';
import { parseInvocation } from '../src/capabilities/skills/substitute.js';

const roots: string[] = [];
const runtimes: CortxRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-plugin-session-')));
  roots.push(root);
  return root;
}

async function plugin(root: string, name: string, body = 'Inspect $ARGUMENTS') {
  const path = join(root, name);
  await mkdir(join(path, 'commands'), { recursive: true });
  await writeFile(
    join(path, 'plugin.json'),
    JSON.stringify({
      name,
      hooks: { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'NEVER_EXECUTE' }] }] } },
      mcpServers: { secret: { command: 'NEVER_EXECUTE', env: { TOKEN: 'do-not-project' } } },
    }),
  );
  await writeFile(join(path, 'commands', 'review.v2.md'), `---\ndescription: Review changes\n---\n${body}`);
  return path;
}

function createRuntime(root: string, options: { registryPath?: string; durablePath?: string } = {}) {
  const captured: unknown[] = [];
  const runtime = new CortxRuntime({
    // These parser/role tests exercise the explicit developer path entry.
    allowUninstalledPluginPaths: true,
    language: {
      stream: async function* (request: unknown) {
        captured.push(JSON.parse(JSON.stringify(request)));
        yield {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
        };
      },
    } as unknown as LanguageClient,
    model: 'test',
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    toolMode: 'none',
    capabilities: { skills: true, subAgents: false, approval: false },
    pluginRegistryPath: options.registryPath,
    durableStore: options.durablePath ? new FileDurableRunStore(options.durablePath) : undefined,
  });
  runtimes.push(runtime);
  return { runtime, captured };
}

async function prompt(runtime: CortxRuntime, id: string, text: string) {
  await runtime.prompt(id, text);
  for (let count = 0; count < 100; count++) {
    if (!runtime.getSession(id).isRunning) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Mock runtime did not settle');
}

describe('Plugin resources in real runtime sessions', () => {
  test('retired distribution loaders and launch methods are no longer public', () => {
    for (const name of ['parseAgentSpec', 'loadAgentSpecFile', 'discoverAgentSpecs', 'parseSkillPackManifest', 'resolveSkillPack', 'installSkillPack', 'listInstalledSkillPacks', 'resolveSkillPackReference', 'resolveSkillPackReferences']) {
      expect(name in runtimeApi).toBe(false);
    }
    expect('launchAgentSpec' in CortxRuntime.prototype).toBe(false);
    expect('launchAgentSpecFile' in CortxRuntime.prototype).toBe(false);
  });

  test('retired SkillPack options fail explicitly instead of being silently ignored', async () => {
    const { runtime } = createRuntime(await fixture());
    await expect(runtime.createSession({ skillPacks: [] } as never)).rejects.toMatchObject({ kind: 'invalid_request' });
    const session = await runtime.createSession();
    await expect(runtime.updateSession(session.id, { skillPacks: [] } as never)).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(runtime.getSession(session.id)).not.toHaveProperty('skillPacks');
  });

  for (const schemaVersion of [0, 1, 2, 3]) test(`v${schemaVersion} legacy sessions retain inactive references across restore, copies, updates and restart`, async () => {
    const root = await fixture();
    const durablePath = join(root, 'durable');
    const missingSkillPath = join(root, 'removed-plugin', 'skills');
    const first = createRuntime(root, { durablePath });
    const metadata = { agentSpecId: 'opaque-preset-id', agentSpecRevision: 'rev-7', userNote: 'Keep me' };
    const session = await first.runtime.createSession({ metadata, system: 'Keep the original host policy.' });
    await prompt(first.runtime, session.id, 'Keep this historical request.');
    await first.runtime.close();
    const store = new FileDurableRunStore(durablePath);
    const snapshot = await store.loadRuntimeSession(session.id);
    expect(snapshot).toBeDefined();
    const legacyReferences = ['uninstalled-pack', './removed/path', 'missing-install-id'];
    await store.saveRuntimeSession({ ...snapshot, schemaVersion, skillPaths: [missingSkillPath], skillPacks: legacyReferences } as never);
    const childHistory = {
      schemaVersion: 1 as const, runId: 'past-child-run', parentSessionId: session.id,
      toolCallId: 'past-child-tool', description: 'Historical child', isBackground: false,
      status: 'completed' as const, output: 'Historical output', iterations: 1, toolCallCount: 0,
      startedAt: 1, completedAt: 2,
    };
    await store.saveSubAgentSession(childHistory);
    store.releaseOwnership();
    const second = createRuntime(root, { durablePath });
    expect((await second.runtime.restoreDurableSessions()).map(({ id }) => id)).toContain(session.id);
    const restored = second.runtime.getSession(session.id);
    expect(restored.skillPaths).toEqual([missingSkillPath]);
    expect(restored.promptHistory).toEqual(['Keep this historical request.']);
    expect(restored).not.toHaveProperty('skillPacks');
    expect(await store.loadRuntimeSession(session.id)).not.toHaveProperty('skillPacks');
    expect(restored.metadata).toEqual(metadata);
    expect(restored.system).toBe('Keep the original host policy.');
    expect(await store.loadRuntimeSession(session.id)).toHaveProperty('legacySkillPackReferences', legacyReferences);
    await second.runtime.updateSession(session.id, { model: 'other' });
    const copied = await second.runtime.duplicateSession(session.id);
    const forked = await second.runtime.forkSession(session.id);
    expect(second.runtime.getSession(forked.id).promptHistory).toEqual(['Keep this historical request.']);
    await second.runtime.close();
    const third = createRuntime(root, { durablePath });
    expect(await third.runtime.restoreDurableSessions()).toHaveLength(3);
    for (const id of [session.id, copied.id, forked.id]) {
      expect(third.runtime.getSession(id)).toMatchObject({ skillPaths: [missingSkillPath], metadata, model: 'other' });
      expect(third.runtime.getSession(id)).not.toHaveProperty('skillPacks');
      const persisted = await store.loadRuntimeSession(id);
      expect(persisted).toHaveProperty('legacySkillPackReferences', legacyReferences);
      expect(persisted).not.toHaveProperty('skillPacks');
      expect(persisted?.plugins ?? []).toEqual([]);
    }
    expect(third.runtime.getSession(session.id).promptHistory).toEqual(['Keep this historical request.']);
    expect(await store.listSubAgentSessions(session.id)).toEqual([childHistory]);
  });

  test('product child Sessions inherit loaded resources and reject reuse after the parent snapshot changes', async () => {
    const root = await fixture();
    const source = await plugin(root, 'ops', 'Saved: $ARGUMENTS');
    const { runtime, captured } = createRuntime(root);
    const parent = await runtime.createSession({ plugins: [source] });
    await rm(source, { recursive: true });
    const port = new RuntimeChildSessionPort(runtime);
    const input = {
      id: 'resource-child', creatorPrincipalId: 'owner', workingDirectory: root, model: 'test', toolMode: 'none',
      approvalMode: 'deny' as const, capabilities: { skills: true, subAgents: false, approval: false },
      plugins: [source], metadata: { parentSessionId: parent.id },
    };
    const child = await port.ensureSession(input);
    expect(runtime.getSession(child.id).plugins).toEqual([source]);
    await prompt(runtime, child.id, '/ops:command:review.v2 incident');
    expect(JSON.stringify(captured.at(-1))).toContain('Saved: incident');
    expect((await port.ensureSession(input)).id).toBe(child.id);
    await plugin(root, 'ops', 'Changed: $ARGUMENTS');
    await runtime.updateSession(parent.id, { plugins: [source] });
    await expect(port.ensureSession(input)).rejects.toMatchObject({ kind: 'conflict' });
  });

  test('mounts namespaced Commands directly, without flattening or leaking Hook/MCP declarations', async () => {
    const root = await fixture();
    const first = await plugin(root, 'one', 'First: $ARGUMENTS');
    const second = await plugin(root, 'two', 'Second: $ARGUMENTS');
    const { runtime, captured } = createRuntime(root);
    const session = await runtime.createSession({ plugins: [first, second] });
    const skills = await runtime.listSessionSkills(session.id);
    expect(skills.map((skill) => skill.name)).toContain('one:command:review.v2');
    expect(skills.map((skill) => skill.name)).toContain('two:command:review.v2');
    expect(session.skillPaths).toBeUndefined();
    expect(session.plugins).toEqual([first, second]);
    await prompt(runtime, session.id, '/two:command:review.v2 my diff');
    expect(JSON.stringify(captured.at(-1))).toContain('Second: my diff');
    expect(JSON.stringify(captured)).not.toContain('NEVER_EXECUTE');
    expect(JSON.stringify(captured)).not.toContain('do-not-project');
    expect(JSON.stringify(runtime.getSession(session.id))).not.toContain('do-not-project');
  });

  test('installed references, host rebuild, update, clone and fork preserve the loaded resource snapshot', async () => {
    const root = await fixture();
    const sourcePath = await plugin(root, 'ops', 'Original: $ARGUMENTS');
    const registryPath = join(root, 'inventory.json');
    await installAgentPlugin({ registryPath, sourcePath, id: 'local-ops' });
    const { runtime, captured } = createRuntime(root, { registryPath });
    const session = await runtime.createSession({ plugins: ['local-ops'] });
    const initial = await runtime.listSessionSkills(session.id);
    await rm(sourcePath, { recursive: true });
    await prompt(runtime, session.id, '/ops:command:review.v2 first');
    expect(JSON.stringify(captured.at(-1))).toContain('Original: first');
    await runtime.updateSession(session.id, { model: 'other' });
    const duplicate = await runtime.duplicateSession(session.id);
    const fork = await runtime.forkSession(session.id);
    for (const id of [session.id, duplicate.id, fork.id]) {
      expect(await runtime.listSessionSkills(id)).toEqual(initial);
      await prompt(runtime, id, '/ops:command:review.v2 again');
      expect(JSON.stringify(captured.at(-1))).toContain('Original: again');
    }
    await runtime.updateSession(session.id, { plugins: [] });
    expect((await runtime.listSessionSkills(session.id)).some((skill) => skill.name.startsWith('ops:'))).toBe(false);
  });

  test('durable restore keeps resources and history when the source is no longer installed', async () => {
    const root = await fixture();
    const sourcePath = await plugin(root, 'ops', 'Persisted: $ARGUMENTS');
    const durablePath = join(root, 'durable');
    const first = createRuntime(root, { durablePath });
    const session = await first.runtime.createSession({ plugins: [sourcePath] });
    await prompt(first.runtime, session.id, '/ops:command:review.v2 before');
    await first.runtime.close();
    await rm(sourcePath, { recursive: true });
    const second = createRuntime(root, { durablePath });
    expect((await second.runtime.restoreDurableSessions()).map(({ id }) => id)).toContain(session.id);
    expect(second.runtime.getSession(session.id).promptHistory).toContain('/ops:command:review.v2 before');
    await prompt(second.runtime, session.id, '/ops:command:review.v2 restored');
    expect(JSON.stringify(second.captured.at(-1))).toContain('Persisted: restored');
  });

  test('namespace conflicts fail atomically and a failed update retains old resources', async () => {
    const root = await fixture();
    const first = await plugin(root, 'ops');
    const second = await plugin(root, 'other');
    await writeFile(join(second, 'plugin.json'), JSON.stringify({ name: 'ops' }));
    const { runtime } = createRuntime(root);
    await expect(runtime.createSession({ plugins: [first, second] })).rejects.toThrow('namespace');
    const session = await runtime.createSession({ plugins: [first] });
    const before = await runtime.listSessionSkills(session.id);
    await expect(runtime.updateSession(session.id, { plugins: [first, second] })).rejects.toThrow('namespace');
    expect(await runtime.listSessionSkills(session.id)).toEqual(before);
  });
});

describe('Prompt resource invocation controls', () => {
  const resources: SkillInfo[] = [
    {
      name: 'ops:command:manual',
      description: 'Manual only',
      content: 'MANUAL_BODY',
      dirPath: '',
      modelInvocable: false,
      userInvocable: true,
    },
    {
      name: 'ops:skill:automatic',
      description: 'Model only',
      content: 'MODEL_BODY',
      dirPath: '',
      modelInvocable: true,
      userInvocable: false,
    },
  ];

  test('model-hidden resources cannot be guessed through the skill tool', async () => {
    const extensions = createSkillExtensions(resources);
    expect((await extensions.systemTransforms[0].transformSystem({ system: '' })).system).not.toContain('Manual only');
    const tool = extensions.tools[0];
    expect((await tool.execute({ name: 'ops:command:manual' }, {} as never)).success).toBe(false);
    expect((await tool.execute({ name: 'ops:skill:automatic' }, {} as never)).success).toBe(true);
  });

  test('user invocation checks its own flag independently of the model flag and preserves attachments', async () => {
    const extensions = createSkillExtensions(resources);
    const attachment = { type: 'file' as const, data: 'image-data', mimeType: 'image/png' };
    const messages = [
      { role: 'user', content: [{ type: 'text', text: '/ops:command:manual' }, attachment] },
    ] as LanguageMessage[];
    const manual = await extensions.messagesTransforms[0].transformMessages({ messages });
    expect(JSON.stringify(manual.messages)).toContain('MANUAL_BODY');
    expect(JSON.stringify(manual.messages)).toContain('image-data');
    expect(manual.messages[0].content[0]).toEqual({ type: 'text', text: 'MANUAL_BODY' });
    expect(JSON.stringify(messages)).toContain('/ops:command:manual');
    const automatic = await extensions.messagesTransforms[0].transformMessages({
      messages: [{ role: 'user', content: [{ type: 'text', text: '/ops:skill:automatic' }] }],
    });
    expect(JSON.stringify(automatic.messages)).not.toContain('MODEL_BODY');
    expect(JSON.stringify(automatic.messages)).toContain('not user-invocable');
  });

  test('slash invocation accepts the same namespaced identifiers as the loader', () => {
    expect(parseInvocation(`/ops.v2:command:${checkName}.v2 arg`)?.skillName).toBe(`ops.v2:command:${checkName}.v2`);
    expect(parseInvocation('Please /ops:command:manual')).toBeNull();
  });
});
