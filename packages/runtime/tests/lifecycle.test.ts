import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend, definePlugin } from '@nerax-ai/plugin';
import {
  AGENT_EVENT_OBSERVER,
  defineContributionBinding,
  type AgentEvent,
} from '@cortx-ai/sdk';
import type { LanguageClient } from '@synax-ai/core';
import { Cortx } from '@cortx-ai/core';
import { CortxHostScope, CortxRuntime, FileDurableRunStore, ProjectDomain } from '../src/index.js';

test('mounted observer stops on either factory cancellation or host scope close', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-observer-signal-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    root, runtimeDomainId: `observer:${crypto.randomUUID()}`, secretsBackend: new MemoryPluginSecretsBackend('observer'),
  }) });
  const factory = new AbortController();
  const observed: AgentEvent[] = [];
  const scopes: CortxHostScope[] = [];
  try {
    await project.register(definePlugin({
      manifest: { manifestVersion: 1, id: '@test/observer-signal', name: 'Observer signal', version: '1.0.0',
        runtime: { main: 'inline' }, contributes: {
          [AGENT_EVENT_OBSERVER]: [({ id: 'observe', executable: true })],
        },
      },
      setup(ctx) { ctx.bind(defineContributionBinding(AGENT_EVENT_OBSERVER, 'observe', () => ({
        signal: factory.signal, onAgentEvent: event => { observed.push(event); },
      }))); },
    }));
    const mount = async () => {
      const scope = new CortxHostScope(`observer:${scopes.length}`, 'session');
      scopes.push(scope);
      const extensions = await project.createAgentExtensions([{ use: '@test/observer-signal/observe' }], scope,
        { instanceId: scope.name, sessionId: 'observer', workingDirectory: root });
      return { scope, agent: new Cortx({} as LanguageClient, { model: 'test', extensions }) };
    };
    const event: AgentEvent = { type: 'session_lifecycle', phase: 'created', sessionId: 'observer' };
    const first = await mount(), second = await mount();
    first.agent.observe(event);
    second.agent.observe(event);
    expect(observed).toHaveLength(2);
    await first.scope.close();
    first.agent.observe(event);
    second.agent.observe(event);
    expect(observed).toHaveLength(3);
    factory.abort(new Error('factory disabled observer'));
    second.agent.observe(event);
    expect(second.scope.signal.aborted).toBe(false);
    expect(observed).toHaveLength(3);
    const third = await mount();
    third.agent.observe(event);
    expect(observed).toHaveLength(3);
  } finally {
    for (const scope of scopes) await scope.close();
    await project.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('session observers see create, restore and close once; restore and duplicate input do not resubmit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cortx-lifecycle-'));
  const observed: AgentEvent[] = [];
  const project = new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      root,
      runtimeDomainId: `lifecycle:${crypto.randomUUID()}`,
      secretsBackend: new MemoryPluginSecretsBackend('lifecycle'),
    }),
  });
  await project.register(
    definePlugin({
      manifest: {
        manifestVersion: 1,
        id: '@test/observer',
        name: 'Observer',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: {
          [AGENT_EVENT_OBSERVER]: [({ id: 'observe', executable: true })],
        },
      },
      setup(ctx) {
        ctx.bind(
          defineContributionBinding(AGENT_EVENT_OBSERVER, 'observe', () => ({
            onAgentEvent(event) {
              observed.push(event);
            },
          })),
        );
      },
    }),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  const language = {
    async *stream() {
      if (++requests === 1) await gate;
      yield { type: 'text-delta', id: 't', delta: 'done' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  } as unknown as LanguageClient;
  const config = {
    language,
    model: 'mock',
    projectDomain: project,
    toolMode: 'none' as const,
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    capabilities: { skills: false, subAgents: false, approval: false },
    contributions: [{ use: '@test/observer/observe' }],
    durableStore: new FileDurableRunStore(join(root, 'durable')),
  };
  let runtime = new CortxRuntime(config);
  const phases = () => observed.filter((e) => e.type === 'session_lifecycle').map((e) => e.phase);
  try {
    const session = await runtime.createSession({ id: 'lifecycle-session' });
    expect(phases()).toEqual(['created']);
    await runtime.prompt(session.id, 'initial', { commandId: 'prompt-once' });
    await runtime.prompt(session.id, 'initial', { commandId: 'prompt-once' });
    await runtime.followUp(session.id, 'next', 'follow-once', { commandId: 'follow-command' });
    await runtime.followUp(session.id, 'next', 'follow-once', { commandId: 'follow-command' });
    await runtime.followUp(session.id, 'next', 'follow-once', { commandId: 'same-input-other-command' });
    release();
    const deadline = Date.now() + 2000;
    while (runtime.getSession(session.id).isRunning && Date.now() < deadline) await Bun.sleep(5);
    expect(runtime.getSession(session.id).isRunning).toBe(false);
    const submissions = observed.filter((e) => e.type === 'input_submitted');
    expect(submissions.map((e) => [e.source, e.inputId])).toEqual([
      ['prompt', 'prompt-once'],
      ['follow_up', 'follow-once'],
    ]);
    await runtime.updateSession(session.id, { model: 'updated-mock' });
    await runtime.close();
    expect(phases()).toEqual(['created', 'closed']);
    runtime = new CortxRuntime(config);
    await runtime.restoreDurableSessions();
    await runtime.restoreDurableSessions();
    expect(phases()).toEqual(['created', 'closed', 'restored']);
    expect(observed.filter((e) => e.type === 'input_submitted')).toHaveLength(2);
    expect(runtime.getEventHistory(session.id).filter((e) => e.type === 'input_submitted')).toHaveLength(2);
    await runtime.close();
    expect(phases()).toEqual(['created', 'closed', 'restored', 'closed']);
  } finally {
    release();
    await runtime.close();
    await project.close();
    await rm(root, { recursive: true, force: true });
  }
});
