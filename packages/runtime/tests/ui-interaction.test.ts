import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentEvent, AgentLanguageClient, InteractionResult, Tool } from '@cortx-ai/sdk';
import { CortxRuntime } from '../src/runtime.js';
import { ProjectDomain } from '../src/project-domain.js';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';

function language(): AgentLanguageClient {
  let call = 0;
  return { async *stream() {
    if (call++ === 0) {
      yield { type: 'tool-input-start', id: 'ask-call', toolName: 'ask' };
      yield { type: 'tool-input-delta', id: 'ask-call', delta: '{}' };
      yield { type: 'tool-input-end', id: 'ask-call' };
    } else {
      yield { type: 'text-start', id: 'text' };
      yield { type: 'text-delta', id: 'text', delta: 'done' };
      yield { type: 'text-end', id: 'text' };
    }
    yield { type: 'finish', finishReason: call === 1 ? 'tool-calls' : 'stop', usage: {
      inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined },
    } };
  } };
}
async function within(predicate: () => boolean) {
  const end = Date.now() + 1500;
  while (!predicate() && Date.now() < end) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

for (const mode of ['headless', 'answered', 'disconnect'] as const) test(`real Runtime typed interaction ${mode} has one outcome and no stranded pending state`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-runtime-'));
  let outcome: InteractionResult | undefined;
  let legacyFailure: string | undefined;
  const tool: Tool = { name: 'ask', description: 'Fixture', inputSchema: { type: 'object', properties: {} }, async execute(_input, ctx) {
    outcome = await ctx.ui!.interact({ kind: 'confirm', prompt: 'Continue?' });
    if (mode === 'headless') try { await ctx.askUser!('Legacy?'); } catch (error) { legacyFailure = (error as Error).message; }
    return { success: true, output: outcome.status };
  } };
  // Runtime's current assembly type is the nominal Synax class; this controlled
  // fixture implements only the Agent loop's actual stream port.
  const runtime = new CortxRuntime({ language: language() as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'], model: 'fixture', toolMode: 'none', approvalMode: 'interactive', workspaceProviderRequired: false,
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], capabilities: { skills: false, subAgents: false, approval: false } });
  const events: AgentEvent[] = [];
  let detach: (() => void) | undefined;
  try {
    const session = await runtime.createSession({ tools: [tool] });
    runtime.subscribe(session.id, event => events.push(event));
    if (mode !== 'headless') detach = runtime.attachInteractionHost(session.id);
    await runtime.prompt(session.id, 'ask');
    if (mode !== 'headless') {
      await within(() => Boolean(runtime.getSession(session.id).pendingRequests?.length));
      const request = runtime.getSession(session.id).pendingRequests![0];
      if (mode === 'disconnect') detach!();
      else expect(await runtime.answerInteraction(session.id, request.requestId, { status: 'answered', value: true })).toBe(true);
      expect(await runtime.answerInteraction(session.id, request.requestId, { status: 'answered', value: false })).toBe(false);
    }
    await within(() => events.some(event => event.type === 'done') && !runtime.getSession(session.id).isRunning);
    expect(outcome).toEqual(mode === 'headless' ? { status: 'unavailable' } : mode === 'disconnect' ? { status: 'aborted' } : { status: 'answered', value: true });
    expect(runtime.getSession(session.id)).toMatchObject({ runPhase: 'idle', pendingRequests: [], pendingInteraction: null });
    expect(events.filter(event => event.type === 'interaction_result')).toHaveLength(mode === 'headless' ? 0 : 1);
    if (mode === 'headless') {
      expect(legacyFailure).toBe('UI interaction unavailable');
      expect(events.some(event => event.type === 'user_request' || event.type === 'user_question')).toBe(false);
    }
  } finally { detach?.(); await runtime.close(); await rm(root, { recursive: true, force: true }); }
});

test('a real Extension tool retains current lease attribution and pending UI aborts on disable before a fresh run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-extension-revoke-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ui-extension-revoke', root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('ui-extension-revoke') }) });
  const outcomes: InteractionResult[] = [];
  const modelTools: unknown[] = [];
  await project.register({ manifest: { manifestVersion: 1, id: 'ask-extension', name: 'Ask', version: '1', runtime: { main: 'inline' }, contributes: { 'agent.tool': [{ id: 'ask', executable: true }] } }, setup(ctx) {
    ctx.bind({ type: 'agent.tool', id: 'ask', factory: () => ({ name: 'ask', inputSchema: { type: 'object', properties: {} }, contribution: { owner: 'forged', generation: 999 }, async execute(_input: Record<string, unknown>, ctx: import('@cortx-ai/sdk').ToolContext) {
      const outcome = await ctx.ui!.interact({ kind: 'confirm', prompt: 'Extension question' });
      outcomes.push(outcome); return { success: true, output: outcome.status };
    } }) });
  } });
  const fixture: AgentLanguageClient = { async *stream(request) {
    modelTools.push(...request.tools ?? []);
    if (request.messages.at(-1)?.role !== 'tool') {
      yield { type: 'tool-input-start', id: 'ask-call', toolName: 'ask' };
      yield { type: 'tool-input-delta', id: 'ask-call', delta: '{}' };
      yield { type: 'tool-input-end', id: 'ask-call' };
    }
    yield { type: 'finish', finishReason: request.messages.at(-1)?.role === 'tool' ? 'stop' : 'tool-calls', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } };
  } };
  const runtime = new CortxRuntime({ language: fixture as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'], model: 'fixture', projectDomain: project,
    contributions: [{ use: 'ask-extension/ask' }], toolMode: 'none', workspaceProviderRequired: false, defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], capabilities: { skills: false, subAgents: false, approval: false } });
  const events: AgentEvent[] = [];
  let detach: (() => void) | undefined;
  try {
    const session = await runtime.createSession();
    runtime.subscribe(session.id, event => events.push(event));
    detach = runtime.attachInteractionHost(session.id);
    await runtime.prompt(session.id, 'first');
    await within(() => Boolean(runtime.getSession(session.id).pendingRequests?.length));
    const first = runtime.getSession(session.id).pendingRequests![0];
    const lease = await project.resolveContribution('agent.tool', 'ask-extension/ask');
    expect(first.context).toMatchObject({ sessionId: session.id, runId: 1, toolCallId: 'ask-call', owner: lease.canonicalId, generation: lease.generation });
    const disabled = await project.registry.disable('ask-extension');
    if (!disabled.accepted) throw new Error('Disable rejected');
    await disabled.operation.wait();
    await within(() => !runtime.getSession(session.id).isRunning);
    expect(outcomes).toEqual([{ status: 'aborted' }]);
    expect(runtime.getSession(session.id)).toMatchObject({ runPhase: 'idle', pendingRequests: [], pendingInteraction: null });
    expect(events.filter(event => event.type === 'interaction_result' && event.requestId === first.requestId)).toHaveLength(1);
    expect(await runtime.answerInteraction(session.id, first.requestId, { status: 'answered', value: true })).toBe(false);
    const enabled = await project.registry.enable('ask-extension');
    if (!enabled.accepted) throw new Error('Enable rejected');
    await enabled.operation.wait();
    await runtime.prompt(session.id, 'second');
    await within(() => Boolean(runtime.getSession(session.id).pendingRequests?.length));
    const second = runtime.getSession(session.id).pendingRequests![0];
    expect(second.context).toMatchObject({ sessionId: session.id, runId: 2, toolCallId: 'ask-call', owner: 'ask-extension/ask' });
    expect(second.context.generation).toBeGreaterThan(first.context.generation!);
    expect(await runtime.answerInteraction(session.id, second.requestId, { status: 'answered', value: false })).toBe(true);
    await within(() => !runtime.getSession(session.id).isRunning);
    expect(outcomes).toEqual([{ status: 'aborted' }, { status: 'answered', value: false }]);
    expect(modelTools.length).toBeGreaterThan(0);
    for (const tool of modelTools) expect(tool).not.toHaveProperty('contribution');
  } finally { detach?.(); await runtime.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});

for (const background of [false, true]) test(`real Runtime ${background ? 'background child cannot ask after parent run ends' : 'foreground child answers through parent UI owner'}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-ui-runtime-child-'));
  let outcome: InteractionResult | undefined;
  let release!: () => void;
  const afterParent = new Promise<void>(resolve => { release = resolve; });
  const fixture: AgentLanguageClient = { async *stream(request) {
    const parent = request.tools?.some(tool => tool.name === 'agent');
    const done = request.messages.at(-1)?.role === 'tool';
    if (!done) {
      if (!parent && background) await afterParent;
      const id = parent ? 'agent-call' : 'child-ask';
      yield { type: 'tool-input-start', id, toolName: parent ? 'agent' : 'ask' };
      yield { type: 'tool-input-delta', id, delta: parent ? JSON.stringify({ prompt: 'Child question', run_in_background: background }) : '{}' };
      yield { type: 'tool-input-end', id };
    }
    yield { type: 'finish', finishReason: done ? 'stop' : 'tool-calls', usage: { inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined } } };
  } };
  const runtime = new CortxRuntime({ language: fixture as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'], model: 'fixture', toolMode: 'none', workspaceProviderRequired: false,
    defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], capabilities: { skills: false, subAgents: true, approval: false } });
  let detach: (() => void) | undefined;
  try {
    const session = await runtime.createSession({ tools: [{ name: 'ask', inputSchema: {}, async execute(_input, ctx) {
      outcome = await ctx.ui!.interact({ kind: 'confirm', prompt: 'Nested Runtime' });
      return { success: true, output: outcome.status };
    } }] });
    detach = runtime.attachInteractionHost(session.id);
    await runtime.prompt(session.id, 'Delegate');
    if (background) {
      await within(() => !runtime.getSession(session.id).isRunning);
      release();
      await within(() => Boolean(outcome));
      expect(outcome).toEqual({ status: 'aborted' });
    } else {
      await within(() => Boolean(runtime.getSession(session.id).pendingRequests?.length));
      const pending = runtime.getSession(session.id).pendingRequests![0];
      expect(pending.context).toMatchObject({ sessionId: session.id, runId: 1, toolCallId: 'agent-call' });
      expect(await runtime.answerInteraction(session.id, pending.requestId, { status: 'answered', value: true })).toBe(true);
      await within(() => !runtime.getSession(session.id).isRunning);
      expect(outcome).toEqual({ status: 'answered', value: true });
    }
    expect(runtime.getSession(session.id)).toMatchObject({ pendingRequests: [], pendingInteraction: null, runPhase: 'idle' });
  } finally { release(); detach?.(); await runtime.close(); await rm(root, { recursive: true, force: true }); }
});
