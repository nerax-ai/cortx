import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { ProjectDomain } from '@cortx-ai/runtime';
import { describe, expect, mock, test } from 'bun:test';
import type { AgentEvent, LanguageMessage } from '@cortx-ai/sdk';
import { sessionInfo } from './helpers/session-info.js';
import { createTuiHost } from '../tui-host.js';
import type { TuiSessionAdapter } from '../runtime-session.js';

function session(id: string, next?: TuiSessionAdapter) {
  const close = mock(async () => {});
  const value: TuiSessionAdapter = {
    mode: 'remote' as const,
    agentSessions: {} as TuiSessionAdapter['agentSessions'],
    supportsMessageRestore: false,
    getInfo: () => sessionInfo({
      id,
      createdAt: 1,
      lastActivityAt: 1,
      workingDirectory: '/repo',
      model: 'test',
      toolMode: 'none' as const,
      toolProfile: '@cortx-ai/workspace-tools/none',
      approvalMode: 'interactive' as const,
      capabilities: { skills: true, subAgents: true, approval: true },
      isRunning: false,
      eventCount: 0,
    }),
    subscribe: (_listener: (event: AgentEvent) => void) => ({ close: async () => {} }),
    prompt: async () => {},
    listSessions: async () => [],
    switchSession: async () => next ?? value,
    createSessionForWorkspace: async () => next ?? value,
    listAgents: async () => [],
    createAgentSession: async () => next ?? value,
    awaitInteractionHost: async () => {},
    listAgentPlugins: async () => [],
    installAgentPlugin: async () => ({
      id: 'test',
      name: 'test',
      installedAt: 1,
      status: 'available',
      resources: [],
      diagnostics: [],
    }),
    createSession: async () => next ?? value,
    manageAgentPlugin: async () => value.installAgentPlugin('unused'),
    updateAgentPlugin: async () => value.installAgentPlugin('unused'),
    uninstallAgentPlugin: async (id) => ({ id, cleanupPending: false }),
    steer: async () => {},
    followUp: async () => {},
    resume: async () => {},
    answerUser: async () => {},
    abort: async () => {},
    getAgentMessages: (): LanguageMessage[] => [],
    replaceAgentMessages: () => {},
    close,
  };
  return { value, close };
}

describe('createTuiHost', () => {
  test('built-in commands belong to the host, not the persistent project catalog', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tui-restart-'));
    const projectDomain = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'test:tui-restart', root,
      secretsBackend: new MemoryPluginSecretsBackend('tui-restart'),
    }) });
    try {
      for (const id of ['first', 'second']) {
        const exit = mock(() => {});
        const host = await createTuiHost({ session: { ...session(id).value, projectDomain }, actions: { exit } });
        const command = host.registry.getCommands().find(item => item.name === '/exit')!;
        try {
          expect(await projectDomain.registry.listCatalog()).toEqual([]);
          await command.handler('', { abort() {} });
          expect(exit).toHaveBeenCalledTimes(1);
        } finally { await host.close(); }
        await expect(Promise.resolve().then(() => command.handler('', { abort() {} }))).rejects.toThrow();
      }
    } finally { await projectDomain.close(); await rm(root, { recursive: true, force: true }); }
  });

  test('UI attach failure is not treated as a lost command result', async () => {
    const first = session('first');
    first.value.awaitInteractionHost = async () => { throw new Error('attachment failed'); };
    const prompt = mock(async () => {}); first.value.prompt = prompt;
    const host = await createTuiHost({ session: first.value });
    try {
      await expect(host.sessions.prompt('not sent')).rejects.toThrow('attachment failed');
      expect(prompt).not.toHaveBeenCalled();
      expect(host.sessions.getCommandRecovery()).toBeUndefined();
    } finally { await host.close(); }
  });

  test('closing synchronously during recovery notification cannot execute the confirmed command', async () => {
    const first = session('first');
    const prompt = mock(async () => { throw new Error('lost response'); }); first.value.prompt = prompt;
    const host = await createTuiHost({ session: first.value });
    try {
      await expect(host.sessions.prompt('original')).rejects.toThrow('Result unknown');
      const unsubscribe = host.sessions.subscribeCommandRecovery(() => { void host.close(); });
      await expect(host.sessions.recoverCommand('new-confirmed')).rejects.toThrow('changed');
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(host.sessions.getCommandRecovery()).toBeUndefined();
      unsubscribe();
    } finally { await host.close(); }
  });

  test('late retry feedback is not displayed in the replacement Session', async () => {
    const next = session('next'); const first = session('first', next.value);
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, fail) => { reject = fail; });
    let attempts = 0;
    first.value.prompt = async () => { if (++attempts === 1) throw new Error('lost'); await pending; };
    const notices: string[] = []; const errors: string[] = [];
    const host = await createTuiHost({ session: first.value, actions: { showNotice: value => notices.push(value), showError: value => errors.push(value) } });
    try {
      await expect(host.sessions.prompt('original')).rejects.toThrow('Result unknown');
      const retry = host.registry.executeCommand('/retry', '', { abort() {} });
      await Bun.sleep(0); expect(attempts).toBe(2);
      await host.sessions.switchSession('next');
      reject(new Error('late transport failure')); await retry;
      expect(host.sessions.getCommandRecovery()).toBeUndefined();
      expect(notices).toEqual([]); expect(errors).toEqual([]);
    } finally { reject(new Error('closed')); await host.close(); }
  });

  test('Agent launch requires a mounted UI and sends only after that session is ready', async () => {
    const next = session('agent');
    const first = session('first', next.value);
    const host = await createTuiHost({ session: first.value });
    const prompt = mock(async () => {});
    next.value.prompt = prompt;
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { ready = resolve; });
    const requiredChecks: Array<boolean | undefined> = [];
    next.value.awaitInteractionHost = async required => { requiredChecks.push(required); await gate; };
    await expect(host.sessions.launchAgent('inspect', 'Read')).rejects.toThrow('attached TUI');
    const unsubscribe = host.sessions.subscribe(() => {});
    const launch = host.sessions.launchAgent('inspect', 'Read');
    await Bun.sleep(0);
    expect(host.sessions.current).toBe(next.value);
    expect(prompt).not.toHaveBeenCalled();
    ready(); await launch;
    expect(requiredChecks[0]).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledWith('Read', {});
    unsubscribe(); await host.close();
  });

  test('Agent ready failure preserves the selected idle session without retrying or deleting it', async () => {
    const next = session('agent');
    const first = session('first', next.value);
    const host = await createTuiHost({ session: first.value });
    const prompt = mock(async () => {}); next.value.prompt = prompt;
    next.value.awaitInteractionHost = async () => { throw new Error('ready failed'); };
    const unsubscribe = host.sessions.subscribe(() => {});
    await expect(host.sessions.launchAgent('inspect', 'Read')).rejects.toThrow('ready failed');
    expect(host.sessions.current).toBe(next.value);
    expect(prompt).not.toHaveBeenCalled();
    expect(next.close).not.toHaveBeenCalled();
    unsubscribe(); await host.close();
  });

  test('a failed UI subscription leaves the Agent idle and still closes the previous owner', async () => {
    const next = session('agent');
    const first = session('first', next.value);
    const host = await createTuiHost({ session: first.value });
    const prompt = mock(async () => {}); next.value.prompt = prompt;
    next.value.subscribe = () => { throw new Error('subscription failed'); };
    const unsubscribe = host.sessions.subscribe(value => { value.subscribe(() => {}); });
    await expect(host.sessions.launchAgent('inspect', 'Read')).rejects.toThrow('subscription failed');
    expect(host.sessions.current).toBe(next.value);
    expect(prompt).not.toHaveBeenCalled();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(next.close).not.toHaveBeenCalled();
    unsubscribe(); await host.close();
  });

  for (const action of ['switch', 'close'] as const) test(`${action} during Agent readiness cannot send the original task`, async () => {
    const other = session('other');
    const next = session('agent', other.value);
    const first = session('first', next.value);
    const host = await createTuiHost({ session: first.value });
    const prompt = mock(async () => {}); next.value.prompt = prompt; other.value.prompt = prompt;
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { ready = resolve; });
    next.value.awaitInteractionHost = () => gate;
    const unsubscribe = host.sessions.subscribe(() => {});
    const launch = host.sessions.launchAgent('inspect', 'Read').catch(error => error);
    await Bun.sleep(0);
    if (action === 'switch') await host.sessions.switchSession('other'); else await host.close();
    ready(); expect(await launch).toBeInstanceOf(Error);
    if (action === 'switch') expect(host.sessions.current).toBe(other.value);
    expect(prompt).not.toHaveBeenCalled();
    unsubscribe(); await host.close();
  });
  test('creates an isolated temporary plugin runtime domain per TUI instance', async () => {
    const firstSession = session('first');
    const secondSession = session('second');
    const first = await createTuiHost({ session: firstSession.value });
    const second = await createTuiHost({ session: secondSession.value });

    expect(first.runtimeDomainId).not.toBe(second.runtimeDomainId);
    expect(first.runtimeDomainId).toStartWith('cortx-tui:');
    expect(first.registry.getCommands().map((command) => command.name).sort()).toEqual([
      '/agent',
      '/agents',
      '/changes',
      '/clear',
      '/config',
      '/context',
      '/exit',
      '/extension',
      '/extensions',
      '/fork',
      '/help',
      '/inputs',
      '/plugin',
      '/plugins',
      '/quit',
      '/recovery',
      '/resume',
      '/retry',
      '/session',
      '/sessions',
      '/steer',
    ]);
    expect(first.registry.getRenderers()).toEqual([]);

    await first.close();
    await second.close();
  });

  test('queues Enter during a run and promotes the original ID without a second prompt', async () => {
    const initial = session('initial');
    const info = { ...initial.value.getInfo(), runId: 3, isRunning: true };
    initial.value.getInfo = () => info;
    const calls: string[] = [];
    initial.value.followUp = async (text, intent) => { calls.push(text + ':' + intent?.expectedRunId); };
    initial.value.inspectInputs = async change => {
      calls.push(change?.action + ':' + change?.inputId);
      return { ...info, inputReceipts: [{ inputId: 'item', message: 'stop', runId: 3, mode: 'steer',
        acceptedAt: 1, admissionSequence: 1, state: 'queued', delivery: 'accepted' }] };
    };
    const panels: string[] = [];
    const host = await createTuiHost({ session: initial.value, actions: { inspect: text => panels.push(text) } });
    try {
      await host.sessions.prompt('stop');
      await host.registry.executeCommand('/inputs', 'steer item', { abort() {} });
      expect(calls).toEqual(['stop:3', 'steer:item']);
      expect(panels[0]).toContain('Run 3 · Steer · Queued');
    } finally { await host.close(); }
  });

  test('recovery requires an explicit matching run confirmation', async () => {
    const initial = session('initial');
    const info = initial.value.getInfo();
    initial.value.getInfo = () => ({ ...info, runId: 3, recoveryReview: [{ id: 'c1', tool: 'save', status: 'unknown' }] });
    const calls: number[] = [];
    initial.value.abort = async (_, intent) => { calls.push(intent!.expectedRunId!); };
    const panels: string[] = [];
    const host = await createTuiHost({ session: initial.value, actions: { inspect: text => panels.push(text) } });
    try {
      for (const arg of ['', 'abandon 3', 'abandon 2 confirm', 'abandon 3 confirm'])
        await host.registry.executeCommand('/recovery', arg, { abort() {} });
      expect(calls).toEqual([3]);
      expect(panels[0]).toContain('save · c1 · External result unknown');
    } finally { await host.close(); }
  });

  test('context paging displays reduction metrics and safe original output only on demand', async () => {
    const initial = session('initial');
    initial.value.changeHistory = async before => ({ events: before ? [{
      sessionId: 'initial', runId: 1, sequence: 1, timestamp: 1,
      event: { type: 'tool_result', toolCallId: 'read', result: 'original\x1b[0m' },
    }] : [{
      sessionId: 'initial', runId: 1, sequence: 2, timestamp: 1,
      event: { type: 'context_reduced', iteration: 2, count: 1, first: 3, last: 3, savedCharacters: 3000 },
    }] });
    const panels: string[] = [];
    const host = await createTuiHost({ session: initial.value, actions: { inspect: text => panels.push(text) } });
    try {
      for (const arg of ['', 'show 1', 'close']) await host.registry.executeCommand('/context', arg, { abort() {} });
      expect(panels[0]).toContain('3000 characters saved');
      expect(panels[1]).toContain('original');
      expect(panels[1]).not.toContain('\x1b');
      expect(panels[2]).toBe('');
    } finally { await host.close(); }
  });

  test('fork needs a matching preview before changing sessions and never sends a prompt', async () => {
    const child = session('child');
    const initial = session('initial', child.value);
    let forks = 0;
    initial.value.forkPreviews = async () => [{ commandId: 'c', runId: 2, prompt: 'first', answer: 'done',
      point: { throughSequence: 8, expectedSequence: 9, expectedRuntimeIncarnation: 'i' } }];
    initial.value.forkAt = async () => { forks++; return 'child'; };
    const panels: string[] = [];
    const host = await createTuiHost({ session: initial.value, actions: { inspect: value => panels.push(value) } });
    try {
      for (const args of ['2 confirm', '', '2', '2 confirm'])
        await host.registry.executeCommand('/fork', args, { abort() {} });
      expect(forks).toBe(1);
      expect(panels[2]).toContain('Shared workspace');
      expect(host.sessions.current.getInfo().id).toBe('child');
    } finally { await host.close(); }
  });

  test('review runs and page through recorded changes without putting tool output in the prompt', async () => {
    const initial = session('initial');
    initial.value.changeHistory = async () => ({ events: [{
      sessionId: 'initial', runId: 9, sequence: 1, timestamp: 1,
      event: { type: 'tool_result', toolCallId: 'edit-a', result: 'not for review',
        details: { kind: 'file_edit', path: 'src/main.ts', lines: [{ kind: 'add', text: 'hello\x1b[0m' }] } },
    }] });
    const panels: string[] = [];
    const host = await createTuiHost({ session: initial.value, actions: { inspect: value => panels.push(value) } });
    try {
      for (const args of ['session', '9 #1', 'close'])
        expect(await host.registry.executeCommand('/changes', args, { abort() {} })).toBe(true);
      expect(panels[0]).toContain('src/main.ts · partial');
      expect(panels[1]).toContain('+hello');
      expect(panels[1]).not.toContain('\x1b');
      expect(panels[1]).not.toContain('not for review');
      expect(panels[2]).toBe('');
    } finally { await host.close(); }
  });

  test('switches the stable session authority without rebuilding the TUI host', async () => {
    const replacement = session('replacement');
    const initial = session('initial', replacement.value);
    const notices: string[] = [];
    const host = await createTuiHost({
      session: initial.value,
      actions: { showNotice: (message) => notices.push(message) },
    });
    const registry = host.registry;
    const commands = registry.getCommands();

    expect(await registry.executeCommand('/session', 'replacement', { abort: () => {} })).toBe(true);
    expect(host.sessions.current.getInfo().id).toBe('replacement');
    expect(host.registry).toBe(registry);
    expect(host.registry.getCommands()).toEqual(commands);
    expect(initial.close).toHaveBeenCalledTimes(1);
    expect(notices).toContain('Switched to session: replacement');

    await host.close();
    expect(replacement.close).toHaveBeenCalledTimes(1);
  });

  test('awaits all owners and aggregates close failures', async () => {
    const broken = session('broken');
    broken.close.mockImplementation(async () => {
      throw new Error('session close failed');
    });
    const host = await createTuiHost({ session: broken.value });

    await expect(host.close()).rejects.toThrow('TUI Host close failed');
    expect(broken.close).toHaveBeenCalledTimes(1);
    await expect(host.close()).rejects.toThrow('TUI Host close failed');
  });
});
