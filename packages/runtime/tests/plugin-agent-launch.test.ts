import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LanguageClient } from '@synax-ai/core';
import type { LanguageMessage, Tool } from '@cortx-ai/sdk';
import { AGENT_TOOL, defineContributionBinding } from '@cortx-ai/sdk';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain, definePlugin } from '@nerax-ai/plugin';
import type { LanguageStreamPart } from '@synax-ai/sdk';
import { CortxRuntime, FileDurableRunStore, RuntimeChildSessionPort, installAgentPlugin, manageAgentPlugin } from '../src/index.js';
import { parseRuntimeSessionSnapshot } from '../src/durable/migrations.js';
import { ProjectDomain } from '../src/project-domain.js';

const roots: string[] = [];
const runtimes: CortxRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(frontmatter = '', body = 'You inspect production incidents.') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-agent-role-')));
  roots.push(root);
  const source = join(root, 'ops');
  await mkdir(join(source, 'agents'), { recursive: true });
  await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'ops' }));
  await writeFile(join(source, 'agents', 'inspect.md'), `---\nname: inspect\n${frontmatter}\n---\n${body}`);
  return { root, source };
}

const finish: LanguageStreamPart = { type: 'finish', finishReason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } };
function call(name: string, id: string, input = '{}'): LanguageStreamPart[] {
  return [
    { type: 'tool-input-start', id, toolName: name },
    { type: 'tool-input-delta', id, delta: input },
    { type: 'tool-input-end', id },
    { ...finish, finishReason: 'tool-calls' },
  ];
}

function setup(root: string, options: { durablePath?: string; responses?: LanguageStreamPart[][]; maxIterations?: number; subAgents?: boolean; projectDomain?: ProjectDomain } = {}) {
  const captured: Array<{ model: string; messages: LanguageMessage[]; tools?: Array<{ name: string }> }> = [];
  const executed: string[] = [];
  const tools: Tool[] = ['read', 'write', 'admin'].map((name) => ({
    name, description: name, inputSchema: { type: 'object', properties: {} },
    execute: async () => { executed.push(name); return { success: true, output: 'ok' }; },
  }));
  const runtime = new CortxRuntime({
    // Role/parser semantics use the explicit standalone developer-path mode.
    allowUninstalledPluginPaths: true,
    language: { stream: async function* (request: unknown) {
      const index = captured.length;
      captured.push(JSON.parse(JSON.stringify(request)));
      for (const event of options.responses?.[index] ?? [finish]) yield event;
    } } as unknown as LanguageClient,
    model: 'host-default', system: 'Host policy remains active.', maxIterations: options.maxIterations,
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], toolMode: 'none', approvalMode: 'deny',
    capabilities: { skills: true, approval: true, subAgents: options.subAgents ?? false }, tools,
    projectDomain: options.projectDomain,
    durableStore: options.durablePath ? new FileDurableRunStore(options.durablePath) : undefined,
  });
  runtimes.push(runtime);
  return { runtime, captured, executed };
}

async function settle(runtime: CortxRuntime, id: string) {
  for (let i = 0; i < 200; i++) {
    if (!runtime.getSession(id).isRunning) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Mock agent failed to settle');
}

describe('Markdown Agent launch', () => {
  test('revocation between Agent creation and first prompt cannot run a previously trusted Hook', async () => {
    const { root, source } = await fixture();
    await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'ops', hooks: { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: process.execPath,
      args: ['-e', "require('node:fs').appendFileSync('hook-effect','x')"] }] }] } } }));
    const registryPath = join(root, 'registry.json');
    const installed = await installAgentPlugin({ registryPath, sourcePath: source });
    await manageAgentPlugin({ registryPath, id: installed.id, change: { trust: { granted: true, fingerprint: installed.fingerprint! } } });
    const runtime = new CortxRuntime({ language: { async *stream() { yield finish; } } as unknown as LanguageClient,
      model: 'mock', defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], pluginRegistryPath: registryPath, toolMode: 'none',
      capabilities: { skills: false, subAgents: false, approval: false } });
    runtimes.push(runtime);
    const reference = { plugin: installed.id, id: 'inspect' };
    const control = await runtime.createSession({ agent: reference });
    const idle = await runtime.createSession({ agent: reference });
    await runtime.prompt(control.id, 'trusted control'); await settle(runtime, control.id);
    expect(await readFile(join(root, 'hook-effect'), 'utf8')).toBe('x');
    await manageAgentPlugin({ registryPath, id: installed.id, change: { trust: { granted: false, fingerprint: installed.fingerprint! } } });
    await runtime.prompt(idle.id, 'after revocation'); await settle(runtime, idle.id);
    expect(await readFile(join(root, 'hook-effect'), 'utf8')).toBe('x');
    expect(runtime.getSession(idle.id).agent).toBe('ops:agent:inspect');
  });
  test('creates a bound Agent session without sending a task, then uses the existing prompt command', async () => {
    const { root, source } = await fixture('tools: [read]\nmaxTurns: 3\nmodel: role-model');
    const { runtime, captured, executed } = setup(root, { responses: [call('read', 'one'), [finish]] });
    const session = await runtime.createSession({ agent: { plugin: source, id: 'inspect' }, approvalMode: 'full-access' });
    expect(session).toMatchObject({ agent: 'ops:agent:inspect', model: 'role-model', maxIterations: 3, runPhase: 'idle', promptHistory: [] });
    expect(captured).toEqual([]);
    expect(session.system).toContain('You inspect production incidents.');
    await runtime.prompt(session.id, 'Run after attachment');
    await settle(runtime, session.id);
    expect(captured[0].tools?.map(tool => tool.name)).toEqual(['read']);
    expect(executed).toEqual(['read']);
    expect(runtime.getSession(session.id).promptHistory).toEqual(['Run after attachment']);
  });

  test('rejects ambiguous inheritance and malformed Agent selection before allocating a session', async () => {
    const { root, source } = await fixture();
    const { runtime } = setup(root);
    const parent = await runtime.createSession();
    await expect(runtime.createSession({ agent: { plugin: source, id: 'inspect' } }, { inheritResourcesFrom: parent.id })).rejects.toThrow('inheritResourcesFrom');
    for (const agent of [null, {}, { plugin: source, id: '' }, { plugin: source, id: 'inspect', trust: true }]) {
      await expect(runtime.createSession({ agent } as never)).rejects.toThrow('agent');
    }
    expect(runtime.listSessions().map(item => item.id)).toEqual([parent.id]);
  });

  test('headless launch rejects an alternate Agent in session options', async () => {
    const { root, source } = await fixture();
    const { runtime } = setup(root);
    await expect(runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Immediate' }, { agent: { plugin: source, id: 'other' } })).rejects.toThrow('agent');
    expect(runtime.listSessions()).toEqual([]);
  });

  test('separates host options, role and user task without spreading external controls', async () => {
    const { root, source } = await fixture('model: role-model\nmaxTurns: 99\nworkingDirectory: /outside\napprovalMode: full-access\nprompt: external-task\ncapabilities: { approval: false }');
    const { runtime, captured } = setup(root, { maxIterations: 4 });
    const session = await runtime.launchAgent({ plugin: source, agent: 'ops:agent:inspect', prompt: 'Find the incident cause.' });
    await settle(runtime, session.id);
    expect(session).toMatchObject({ workingDirectory: root, model: 'role-model', approvalMode: 'deny', maxIterations: 4, agent: 'ops:agent:inspect' });
    expect(session.system).toContain('Host policy remains active.');
    expect(session.system).toContain('You inspect production incidents.');
    expect(session.system).not.toContain('Find the incident cause.');
    expect(runtime.getSession(session.id).promptHistory).toEqual(['Find the incident cause.']);
    expect(JSON.stringify(captured[0])).not.toContain('external-task');
    expect(JSON.stringify(captured[0].messages.at(-1))).toContain('Find the incident cause.');
  });

  test('host model wins, inherit selects host, and role maxTurns cannot expand the default limit', async () => {
    const { root, source } = await fixture('model: inherit\nmaxTurns: 100');
    const { runtime } = setup(root);
    const inherited = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' });
    expect(inherited.model).toBe('host-default');
    expect(inherited.maxIterations).toBe(20);
    await settle(runtime, inherited.id);
    const explicit = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' }, { model: 'selected', maxIterations: 3 });
    expect(explicit.model).toBe('selected');
    expect(explicit.maxIterations).toBe(3);
  });

  test('tool requests only narrow mounted tools; denied or unprovided names cannot execute even in full-access', async () => {
    const { root, source } = await fixture('tools: [Read, Write, Unprovided]\ndisallowedTools: [Write]');
    const { runtime, captured, executed } = setup(root, { responses: [call('write', 'one'), call('unprovided', 'two'), call('read', 'three'), [finish]] });
    const session = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' }, { approvalMode: 'full-access' });
    await settle(runtime, session.id);
    expect(captured[0].tools?.map((tool) => tool.name)).toEqual(['read']);
    expect(executed).toEqual(['read']);
  });

  test('role requests never disable host approval', async () => {
    const { root, source } = await fixture('tools: [read]\napprovalMode: full-access');
    const { runtime, executed } = setup(root, { responses: [call('read', 'one'), [finish]] });
    const session = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' });
    await settle(runtime, session.id);
    expect(executed).toEqual([]);
    expect(session.approvalMode).toBe('deny');
  });

  test('children inherit the tool ceiling, including newly assembled project tools', async () => {
    const { root, source } = await fixture('tools: [agent, Read, extensionRead]\ndisallowedTools: [extensionWrite]');
    const contributedExecutions: string[] = [];
    const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `role:${crypto.randomUUID()}`, root: join(root, 'extensions'),
      secretsBackend: new MemoryPluginSecretsBackend('agent-role-test'),
    }) });
    await project.register(definePlugin({
      manifest: { manifestVersion: 1, id: '@test/role-tools', name: 'Role tools', version: '1.0.0', runtime: { main: 'inline' }, contributes: {
        [AGENT_TOOL]: ['extensionRead', 'extensionWrite'].map((id) => ({ id, executable: true })),
      } },
      setup(ctx) {
        for (const name of ['extensionRead', 'extensionWrite']) ctx.bind(defineContributionBinding(AGENT_TOOL, name, () => ({
          name, inputSchema: { type: 'object', properties: {} },
          async execute() { contributedExecutions.push(name); return { success: true, output: name }; },
        })));
      },
    }));
    const { runtime, captured, executed } = setup(root, { subAgents: true, projectDomain: project, responses: [
      call('agent', 'child', JSON.stringify({ prompt: 'Check in child' })),
      call('write', 'denied-direct'), call('extensionWrite', 'denied-extension'),
      call('extensionRead', 'allowed-extension'), call('read', 'allowed-direct'), [finish], [finish],
    ] });
    try {
      const session = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Delegate' }, {
        approvalMode: 'full-access', contributions: [{ use: '@test/role-tools/extensionRead' }, { use: '@test/role-tools/extensionWrite' }],
      });
      await settle(runtime, session.id);
      expect(captured[0].tools?.map((tool) => tool.name).sort()).toEqual(['agent', 'extensionRead', 'read']);
      expect(captured[1].tools?.map((tool) => tool.name).sort()).toEqual(['extensionRead', 'read']);
      expect(captured).toHaveLength(7);
      expect(executed).toEqual(['read']);
      expect(contributedExecutions).toEqual(['extensionRead']);
    } finally {
      await runtime.close();
      await project.close();
    }
  });

  test('Product child Sessions retain the parent Agent tool ceiling after its source is removed', async () => {
    const { root, source } = await fixture('tools: [read]\ndisallowedTools: [admin]');
    const { runtime, captured, executed } = setup(root, { responses: [
      [finish], call('write', 'child-denied'), call('read', 'child-allowed'), [finish],
    ] });
    const parent = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' }, { approvalMode: 'full-access' });
    await settle(runtime, parent.id);
    await rm(source, { recursive: true });
    const port = new RuntimeChildSessionPort(runtime);
    const input = {
      id: 'role-child', creatorPrincipalId: 'owner', workingDirectory: root, model: 'host-default', toolMode: 'none',
      approvalMode: 'full-access' as const, capabilities: { skills: false, subAgents: false, approval: false },
      plugins: [source], metadata: { parentSessionId: parent.id },
    };
    const child = await port.ensureSession(input);
    expect(runtime.getSession(child.id).agent).toBe('ops:agent:inspect');
    await runtime.prompt(child.id, 'Work within the inherited ceiling');
    await settle(runtime, child.id);
    expect(captured.slice(1).every((request) => JSON.stringify(request.tools?.map(({ name }) => name)) === '["read"]')).toBe(true);
    expect(executed).toEqual(['read']);
    expect((await port.ensureSession(input)).id).toBe(child.id);
    await runtime.updateSession(parent.id, { plugins: [] });
    await expect(port.ensureSession({ ...input, plugins: [] })).rejects.toMatchObject({ kind: 'conflict' });
  });

  test('an empty tool list also removes the built-in Agent and Skill tools', async () => {
    const { root, source } = await fixture('tools: []');
    await mkdir(join(source, 'skills', 'guide'), { recursive: true });
    await writeFile(join(source, 'skills', 'guide', 'SKILL.md'), '---\nname: guide\ndescription: Guide\n---\nRead the guide.');
    const { runtime, captured, executed } = setup(root, { subAgents: true, responses: [call('agent', 'forged', '{"prompt":"escape"}'), call('read', 'forged-read'), [finish]] });
    const session = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' }, { approvalMode: 'full-access' });
    await settle(runtime, session.id);
    expect(captured.every((request) => !request.tools?.length)).toBe(true);
    expect(runtime.getSession(session.id).usage?.context?.breakdown?.find((entry) => entry.key === 'tools')?.count).toBe(0);
    expect(executed).toEqual([]);
  });

  test('the smaller role turn limit is enforced by the actual loop', async () => {
    const { root, source } = await fixture('tools: [read]\nmaxTurns: 1');
    const { runtime, captured, executed } = setup(root, { maxIterations: 5, responses: [call('read', 'once'), call('read', 'twice')] });
    const session = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' }, { approvalMode: 'full-access' });
    await settle(runtime, session.id);
    expect(captured).toHaveLength(1);
    expect(executed).toEqual(['read']);
    expect(session.maxIterations).toBe(1);
  });

  test('update, duplicate, fork and durable restore keep the same tool ceiling without rereading the source', async () => {
    const { root, source } = await fixture('tools: [read]\ndisallowedTools: [admin]');
    const durablePath = join(root, 'durable');
    const first = setup(root, { durablePath });
    const original = await first.runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' }, { approvalMode: 'full-access' });
    await settle(first.runtime, original.id);
    await rm(source, { recursive: true });
    await first.runtime.updateSession(original.id, { model: 'other', plugins: [] });
    const duplicate = await first.runtime.duplicateSession(original.id);
    const fork = await first.runtime.forkSession(original.id);
    for (const id of [original.id, duplicate.id, fork.id]) {
      expect(first.runtime.getSession(id).agent).toBe('ops:agent:inspect');
      await first.runtime.prompt(id, 'Again');
      await settle(first.runtime, id);
      expect(first.captured.at(-1)?.tools?.map((tool) => tool.name)).toEqual(['read']);
    }
    await first.runtime.close();
    const second = setup(root, { durablePath });
    expect(await second.runtime.restoreDurableSessions()).toHaveLength(3);
    await second.runtime.prompt(original.id, 'Restored');
    await settle(second.runtime, original.id);
    expect(second.captured.at(-1)?.tools?.map((tool) => tool.name)).toEqual(['read']);
    expect(second.runtime.getSession(original.id).promptHistory).toContain('Check');
  });

  test('preloads explicitly selected local Skills without turning Agent content into the user task', async () => {
    const { root, source } = await fixture('skills: [runbook]');
    await mkdir(join(source, 'skills', 'runbook'), { recursive: true });
    await writeFile(join(source, 'skills', 'runbook', 'SKILL.md'), '---\nname: runbook\ndescription: Incident runbook\n---\nStart with read-only diagnostics.');
    const { runtime } = setup(root);
    const session = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'The current task' });
    expect(session.system).toContain('Start with read-only diagnostics.');
    expect(session.system).toContain('ops:skill:runbook');
    expect(runtime.getSession(session.id).promptHistory).toEqual(['The current task']);
  });

  test('invalid selections and unsupported permission expressions fail before creating a session', async () => {
    const { root, source } = await fixture('disallowedTools: ["Bash(rm *)"]');
    const { runtime } = setup(root);
    await expect(runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' })).rejects.toThrow('tool name');
    await expect(runtime.launchAgent({ plugin: source, agent: 'unknown', prompt: 'Check' })).rejects.toThrow('not found');
    await expect(runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: ' ' })).rejects.toThrow('prompt');
    expect(runtime.listSessions()).toEqual([]);
    expect(await readFile(join(source, 'agents', 'inspect.md'), 'utf8')).toContain('Bash(rm *)');
  });

  test('missing preloaded Skills are errors, not silently ignored capabilities', async () => {
    const { root, source } = await fixture('skills: [missing]');
    const { runtime } = setup(root);
    await expect(runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' })).rejects.toThrow('Skill');
    expect(runtime.listSessions()).toEqual([]);
  });

  test('canonical resource IDs take precedence over another resource relative name', async () => {
    const { root, source } = await fixture();
    await writeFile(join(source, 'plugin.json'), JSON.stringify({ name: 'a' }));
    await mkdir(join(source, 'agents', 'a', 'agent'), { recursive: true });
    await writeFile(join(source, 'agents', 'a', 'agent', 'z.md'), 'Wrong role.');
    await writeFile(join(source, 'agents', 'z.md'), '---\nskills: ["a:skill:z"]\n---\nCorrect role.');
    await mkdir(join(source, 'skills', 'a', 'skill', 'z'), { recursive: true });
    await mkdir(join(source, 'skills', 'z'), { recursive: true });
    await writeFile(join(source, 'skills', 'a', 'skill', 'z', 'SKILL.md'), 'Wrong skill.');
    await writeFile(join(source, 'skills', 'z', 'SKILL.md'), 'Correct skill.');
    const { runtime } = setup(root);
    const session = await runtime.launchAgent({ plugin: source, agent: 'a:agent:z', prompt: 'Check' });
    expect(session.agent).toBe('a:agent:z');
    expect(session.system).toContain('Correct role.');
    expect(session.system).toContain('Correct skill.');
    expect(session.system).not.toContain('Wrong');
  });

  test('a model-disabled Skill cannot be preloaded by an Agent declaration', async () => {
    const { root, source } = await fixture('skills: [runbook]');
    await mkdir(join(source, 'skills', 'runbook'), { recursive: true });
    await writeFile(join(source, 'skills', 'runbook', 'SKILL.md'), '---\ndisable-model-invocation: true\n---\nUser-only runbook.');
    const { runtime } = setup(root);
    await expect(runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' })).rejects.toThrow('not model-invocable');
    expect(runtime.listSessions()).toEqual([]);
  });

  test('failed prompt admission discards only the newly created session', async () => {
    const { root, source } = await fixture();
    const { runtime } = setup(root);
    const existing = await runtime.createSession();
    runtime.prompt = async () => { throw new Error('Admission unavailable'); };
    await expect(runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' })).rejects.toThrow('Admission unavailable');
    expect(runtime.listSessions().map((session) => session.id)).toEqual([existing.id]);
  });

  test('malformed persisted restrictions fail closed rather than restoring an unrestricted Agent', async () => {
    const { root, source } = await fixture('tools: []');
    const durablePath = join(root, 'durable');
    const { runtime } = setup(root, { durablePath });
    const session = await runtime.launchAgent({ plugin: source, agent: 'inspect', prompt: 'Check' });
    await settle(runtime, session.id);
    const store = new FileDurableRunStore(durablePath);
    const snapshot = await store.loadRuntimeSession(session.id);
    expect(snapshot?.agentBinding?.requestedTools).toEqual([]);
    expect(parseRuntimeSessionSnapshot({ ...snapshot, agentBinding: { resourceId: 'ops:agent:inspect', requestedTools: 'read' } })).toBeUndefined();
  });
});
