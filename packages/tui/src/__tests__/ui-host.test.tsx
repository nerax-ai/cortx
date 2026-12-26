import { expect, test } from 'bun:test';
import { PassThrough, Writable } from 'node:stream';
import { Text, render } from 'ink';
import { useEffect } from 'react';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { ProjectDomain } from '@cortx-ai/runtime';
import { TuiRegistry } from '../tui-registry.js';
import { TuiStore } from '../store.js';
import { OutputRegion } from '../components/output-region.js';
import { TUI_RENDERER, defineTuiContributionBinding } from '../types/tui-plugin.js';
import { ContributionContent } from '../components/contribution-content.js';
import { InteractionInput } from '../components/interaction-input.js';
import { ContributionViews } from '../components/contribution-views.js';
import type { InteractionAnswer, InteractionRequest } from '@cortx-ai/sdk';
import type { DeclarativePlugin } from '@nerax-ai/plugin';

function rendererPlugin(mixed = false): DeclarativePlugin {
  return {
    manifest: {
      manifestVersion: 1, id: 'ui-test', name: 'UI test', version: '1.0.0', runtime: { main: 'inline' },
      contributes: {
        [TUI_RENDERER]: [{ id: 'text', executable: true }],
        ...(mixed ? { 'agent.tool': [{ id: 'tool', executable: true }] } : {}),
      },
    },
    setup(ctx) {
      ctx.bind(defineTuiContributionBinding(TUI_RENDERER, 'text', () => ({
        eventType: 'text', render: () => <Text>EXTERNAL VISIBLE TEXT</Text>,
      })));
      if (mixed) ctx.bind({ type: 'agent.tool', id: 'tool', factory: () => ({
        name: 'fixture', description: 'Controlled fixture', inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ success: true, output: 'fixture' }),
      }) });
    },
  };
}

test('a mixed Extension is projected, not rejected because it also supplies a tool', async () => {
  const registry = new TuiRegistry();
  try {
    await registry.registerPlugin(rendererPlugin(true));
    expect(registry.getRenderers('text')).toHaveLength(1);
  } finally { await registry.close(); }
});

test('failed replacement preserves actual Ink views, renderers and commands until a new candidate activates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tui-active-candidate-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: root, root, secretsBackend: new MemoryPluginSecretsBackend(root),
  }) });
  const registry = new TuiRegistry({ projectDomain: project });
  const store = new TuiStore();
  const calls: string[] = [];
  let output = '';
  const stdin = new PassThrough();
  const stdout = new Writable({ write(chunk, _encoding, done) { output += String(chunk); done(); } });
  Object.assign(stdout, { columns: 100, rows: 40, isTTY: false });
  let ink: ReturnType<typeof render> | undefined;
  const candidate = (id: string, fail = false): DeclarativePlugin => ({
    manifest: { manifestVersion: 1, id: 'replaceable', name: 'Replaceable', version: id, runtime: { main: 'inline' }, contributes: {
      'tui.view': [{ id: `view-${id}`, executable: true }],
      'tui.renderer': [{ id: `renderer-${id}`, executable: true }],
      'runtime.command': [{ id: `command-${id}`, executable: true }],
    } },
    setup(ctx) {
      if (fail) throw new Error('Controlled candidate failure');
      ctx.bind(defineTuiContributionBinding('tui.view', `view-${id}`, () => ({
        title: id, scope: 'application', kind: 'panel', render: () => <Text>{`VIEW ${id}`}</Text>,
      })));
      ctx.bind(defineTuiContributionBinding('tui.renderer', `renderer-${id}`, () => ({
        eventType: 'text', render: () => <Text>{`RENDERER ${id}`}</Text>,
      })));
      ctx.bind({ type: 'runtime.command', id: `command-${id}`, factory: () => ({
        name: `/command-${id}`, description: id, handler() { calls.push(id); },
      }) });
    },
  });
  // A public no-contribution registration waits for the host refresh queue.
  const flush = (id: string) => registry.registerPlugin({
    manifest: { manifestVersion: 1, id, name: id, version: '1', runtime: { main: 'inline' } }, setup() {},
  });
  try {
    await registry.registerPlugin(candidate('a'));
    const before = registry.getSnapshot();
    ink = render(<><ContributionViews registry={registry} store={store} /><ContributionContent registry={registry}
      event={{ type: 'text', content: 'original' }} fallback={<Text>ORIGINAL</Text>} /></>, {
      stdout: stdout as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false,
    });
    await waitFor(() => output.includes('VIEW a') && output.includes('RENDERER a'));
    expect(output).toContain('VIEW a'); expect(output).toContain('RENDERER a');
    const replacement = await project.registry.register(candidate('b', true));
    if (!replacement.accepted) throw new Error('Replacement rejected');
    expect((await replacement.operation.wait()).status).toBe('failed');
    expect((await project.registry.snapshot()).plugins.replaceable).toMatchObject({ state: 'active', degraded: true });
    expect((await project.registry.getCatalogEntry('replaceable'))?.manifest.version).toBe('b');
    await flush('failed-refresh');
    expect(registry.getSnapshot()).toBe(before);
    expect(before.views[0].signal.aborted).toBe(false);
    expect(registry.getErrors()).toEqual([]);
    await before.commands[0].handler('', { abort() {} });
    expect(calls).toEqual(['a']);
    output = ''; store.reset('after-failure');
    await waitFor(() => output.includes('VIEW a'));
    expect(output).toContain('VIEW a'); expect(output).toContain('RENDERER a');
    expect(output).not.toContain('VIEW b');
    await project.register(candidate('c'));
    await flush('success-refresh');
    expect(before.views[0].signal.aborted).toBe(true);
    await expect(Promise.resolve().then(() => before.commands[0].handler('', { abort() {} }))).rejects.toThrow();
    expect(registry.getCommands().map(command => command.name)).toEqual(['/command-c']);
    await waitFor(() => output.includes('VIEW c') && output.includes('RENDERER c'));
    expect(output).toContain('VIEW c'); expect(output).toContain('RENDERER c');
    await registry.unregisterPlugin('replaceable');
    expect(registry.getSnapshot().views).toEqual([]);
    expect(registry.getRenderers()).toEqual([]);
    expect(registry.getCommands()).toEqual([]);
  } finally {
    ink?.unmount(); store.dispose(); await registry.close(); await project.close(); stdin.destroy(); stdout.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test('actual Ink output renders the contribution and returns to original content on uninstall', async () => {
  const registry = new TuiRegistry();
  const store = new TuiStore();
  const stdin = new PassThrough();
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, callback) { output += String(chunk); callback(); } });
  Object.assign(stdout, { columns: 100, rows: 40, isTTY: false });
  let instance: ReturnType<typeof render> | undefined;
  try {
    await registry.registerPlugin(rendererPlugin());
    store.dispatch({ type: 'text_delta', delta: 'ORIGINAL CONTENT' });
    store.dispatch({ type: 'done' });
    instance = render(<OutputRegion store={store} registry={registry} />, {
      stdout: stdout as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false,
    });
    await waitFor(() => output.includes('EXTERNAL VISIBLE TEXT'));
    expect(output).toContain('EXTERNAL VISIBLE TEXT');
    output = '';
    await registry.unregisterPlugin('ui-test');
    await waitFor(() => output.includes('ORIGINAL CONTENT'));
    expect(output).toContain('ORIGINAL CONTENT');
    expect(output).not.toContain('EXTERNAL VISIBLE TEXT');
  } finally {
    instance?.unmount(); store.dispose(); await registry.close(); stdin.destroy(); stdout.destroy();
  }
});

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 1_000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
}

test('actual Ink tool rendering selects the exact tool match, never another tool renderer', async () => {
  const registry = new TuiRegistry();
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, callback) { output += String(chunk); callback(); } });
  Object.assign(stdout, { columns: 100, rows: 40, isTTY: false });
  const stdin = new PassThrough();
  let instance: ReturnType<typeof render> | undefined;
  try {
    await registry.registerPlugin({ manifest: { manifestVersion: 1, id: 'tool-renderers', name: 'Tools', version: '1', runtime: { main: 'inline' }, contributes: {
      'tui.renderer': [{ id: 'a', executable: true }, { id: 'b', executable: true }],
    } }, setup(ctx) {
      for (const name of ['a', 'b']) ctx.bind(defineTuiContributionBinding(TUI_RENDERER, name, () => ({ eventType: 'tool_result', toolName: name, render: () => <Text>{`TOOL ${name}`}</Text> })));
    } });
    instance = render(<ContributionContent registry={registry} toolName="b" event={{ type: 'tool_result', toolCallId: 'b1', result: 'original' }} fallback={<Text>ORIGINAL</Text>} />, {
      stdout: stdout as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false,
    });
    await waitFor(() => output.includes('TOOL b'));
    expect(output).toContain('TOOL b'); expect(output).not.toContain('TOOL a');
  } finally { instance?.unmount(); await registry.close(); stdin.destroy(); stdout.destroy(); }
});

test('actual Ink keyboard confirm emits a typed boolean answer without the legacy string gate', async () => {
  const request: InteractionRequest = { requestId: 'ink-confirm', kind: 'interaction', prompt: 'Proceed in Ink?', interaction: { kind: 'confirm', prompt: 'Proceed in Ink?' }, context: { sessionId: 'ink-session' } };
  const answers: Array<{ id: string; answer: InteractionAnswer }> = [];
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, callback) { output += String(chunk); callback(); } });
  Object.assign(stdout, { columns: 100, rows: 40, isTTY: false });
  const instance = render(<InteractionInput request={request} onAnswer={async (id, answer) => { answers.push({ id, answer }); }} />, {
    stdout: stdout as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false,
  });
  try {
    await waitFor(() => output.includes('Proceed in Ink?'));
    expect(output).toContain('Y yes');
    stdin.write('y');
    await waitFor(() => answers.length > 0);
    expect(answers).toEqual([{ id: request.requestId, answer: { status: 'answered', value: true } }]);
  } finally { instance.unmount(); stdin.destroy(); stdout.destroy(); }
});

test('delayed same-name command factories never publish a first-wins partial batch', async () => {
  const registry = new TuiRegistry();
  const snapshots: string[][] = [];
  registry.subscribe(() => snapshots.push(registry.getCommands().map(command => command.name)));
  let firstReady = false; let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const registration = registry.registerPlugin({ manifest: { manifestVersion: 1, id: 'conflict', name: 'Conflict', version: '1', runtime: { main: 'inline' }, contributes: { 'runtime.command': [{ id: 'first', executable: true }, { id: 'second', executable: true }] } }, setup(ctx) {
    ctx.bind({ type: 'runtime.command', id: 'first', factory: () => { firstReady = true; return { name: '/same', description: 'first', handler() {} }; } });
    ctx.bind({ type: 'runtime.command', id: 'second', factory: async () => { await delayed; return { name: '/same', description: 'second', handler() {} }; } });
  } });
  const settled = registration.catch(error => error);
  try {
    await waitFor(() => firstReady); expect(firstReady).toBe(true);
    expect(registry.getCommands()).toEqual([]);
    release(); expect(await settled).toBeInstanceOf(Error);
    expect(snapshots.flat()).not.toContain('/same'); expect(registry.getCommands()).toEqual([]);
  } finally { release(); await settled; await registry.close(); }
});

test('actual Ink views preserve application effects, remount session effects, and clean both on uninstall', async () => {
  const registry = new TuiRegistry(); const store = new TuiStore();
  const mounted = { application: 0, session: 0 }; const disposed = { application: 0, session: 0 };
  function Marker({ scope, sessionId }: { scope: 'application' | 'session'; sessionId?: string }) {
    useEffect(() => { mounted[scope]++; return () => { disposed[scope]++; }; }, []);
    return <Text>{`${scope} view ${sessionId}`}</Text>;
  }
  const stdin = new PassThrough(); let output = '';
  const stdout = new Writable({ write(chunk, _encoding, callback) { output += String(chunk); callback(); } });
  Object.assign(stdout, { columns: 100, rows: 40, isTTY: false });
  let instance: ReturnType<typeof render> | undefined;
  try {
    await registry.registerPlugin({ manifest: { manifestVersion: 1, id: 'views', name: 'Views', version: '1', runtime: { main: 'inline' }, contributes: { 'tui.view': [{ id: 'application', executable: true }, { id: 'session', executable: true }] } }, setup(ctx) {
      for (const scope of ['application', 'session'] as const) ctx.bind(defineTuiContributionBinding('tui.view', scope, () => ({ title: scope, scope, kind: 'panel', render: ({ state }) => <Marker scope={scope} sessionId={state.sessionId} /> })));
    } });
    store.reset('one');
    instance = render(<ContributionViews registry={registry} store={store} />, { stdout: stdout as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
    await waitFor(() => mounted.session === 1); expect(mounted).toEqual({ application: 1, session: 1 });
    output = ''; store.reset('two');
    await waitFor(() => mounted.session === 2);
    expect(output).toContain('application view two'); expect(output).toContain('session view two');
    expect(mounted).toEqual({ application: 1, session: 2 }); expect(disposed).toEqual({ application: 0, session: 1 });
    await registry.unregisterPlugin('views'); await waitFor(() => disposed.application === 1);
    expect(disposed).toEqual({ application: 1, session: 2 });
  } finally { instance?.unmount(); store.dispose(); await registry.close(); stdin.destroy(); stdout.destroy(); }
});

for (const kind of ['select', 'input', 'notify', 'cancel'] as const) test(`actual Ink keyboard ${kind} returns the typed result`, async () => {
  const interaction: InteractionRequest['interaction'] = kind === 'select' ? { kind, prompt: 'Keyboard fixture', options: [{ id: 'east', label: 'East' }, { id: 'west', label: 'West' }] }
    : kind === 'input' ? { kind, prompt: 'Keyboard fixture', maxLength: 3 }
    : kind === 'notify' ? { kind, prompt: 'Keyboard fixture' } : { kind: 'confirm', prompt: 'Keyboard fixture' };
  const request: InteractionRequest = { requestId: `ink-${kind}`, kind: 'interaction', prompt: interaction.prompt, interaction, context: { sessionId: 'ink-session' } };
  const answers: InteractionAnswer[] = [];
  const stdin = new PassThrough(); Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = ''; const stdout = new Writable({ write(chunk, _encoding, callback) { output += String(chunk); callback(); } }); Object.assign(stdout, { columns: 100, rows: 40, isTTY: false });
  const instance = render(<InteractionInput request={request} onAnswer={async (_id, answer) => { answers.push(answer); }} />, { stdout: stdout as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
  try {
    await waitFor(() => output.includes('Keyboard fixture'));
    if (kind === 'select') { stdin.write('\u001b[B'); await Bun.sleep(10); }
    if (kind === 'input') { stdin.write('hello'); await Bun.sleep(10); }
    stdin.write(kind === 'cancel' ? '\u001b' : '\r');
    await waitFor(() => answers.length > 0);
    expect(answers).toEqual([kind === 'cancel' ? { status: 'cancelled' } : { status: 'answered', value: kind === 'select' ? 'west' : kind === 'input' ? 'hel' : null }]);
  } finally { instance.unmount(); stdin.destroy(); stdout.destroy(); }
});

test('localized approval hints retain the original prompt and typed answer', async () => {
  const { DisplayLocaleContext, zhCN } = await import('../display-locale.js');
  const prompt = zhCN['picker.title'];
  const request: InteractionRequest = { requestId: 'localized-confirm', kind: 'interaction', prompt, interaction: { kind: 'confirm', prompt }, context: { sessionId: 'session' } };
  const answers: InteractionAnswer[] = [];
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, callback) { output += String(chunk); callback(); } });
  Object.assign(stdout, { columns: 100, rows: 40, isTTY: false });
  const instance = render(<DisplayLocaleContext.Provider value="zh-CN"><InteractionInput request={request} onAnswer={async (_id, answer) => { answers.push(answer); }} /></DisplayLocaleContext.Provider>, {
    stdout: stdout as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false,
  });
  try {
    await waitFor(() => output.includes(zhCN['interaction.confirm']));
    expect(output).toContain(prompt);
    expect(output).toContain(zhCN['interaction.confirm']);
    stdin.write('y');
    await waitFor(() => answers.length > 0);
    expect(answers).toEqual([{ status: 'answered', value: true }]);
  } finally { instance.unmount(); stdin.destroy(); stdout.destroy(); }
});
