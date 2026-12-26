// Isolated process: mount the actual App and real SessionController. Only the
// unrelated product composition and display children are replaced; capture the
// original App's onChoose callback and its real actionError output.
import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { Text, render } from 'ink';
import type { ReactNode } from 'react';
import type { SessionCommandRecovery, CommandRecoveryChoice, WebRuntimeSessionInfo, WebSkillInfo } from '@cortx-ai/client';

const mode = process.argv[2] ?? 'switch';
Object.assign(globalThis, { window: new EventTarget() });
const skillRequests: ReturnType<typeof Promise.withResolvers<WebSkillInfo[]>>[] = [];

const exports = { ...await import('@cortx-ai/client') };
const { SessionController, CortxApiClient, FetchSseTransport } = exports;
let rejectRetry!: (error: Error) => void;
let requests = 0;
const response = new Promise<WebRuntimeSessionInfo>((_resolve, reject) => { rejectRetry = reject; });
function session(id: string): WebRuntimeSessionInfo {
  return { id, createdAt: 1, lastActivityAt: 1, workingDirectory: '/fixture', model: 'controlled', toolMode: 'none', approvalMode: 'interactive',
    runtimeIncarnation: 'fixture', projectionAsOfSequence: 0, eventRetention: { oldestAvailableSequence: 0, lastAvailableSequence: 0 },
    runPhase: 'idle', sessionHealth: 'healthy', resumable: false, acceptsPrompt: true, pendingInteraction: null, queuedInputs: [], isRunning: false, eventCount: 0 };
}
class Api extends CortxApiClient {
  override async getSession(id: string) { return session(id); }
  override async getSessionBaseline() { return { sessions: [], cursor: 'fixture', runtimeIncarnation: 'fixture' }; }
  override async getEventHistory() { return { events: [], replayComplete: true, page: { hasMoreBefore: false } }; }
  override async listSessionSkills() {
    if (!mode.startsWith('skills-')) return [];
    const request = Promise.withResolvers<WebSkillInfo[]>();
    skillRequests.push(request);
    return request.promise;
  }
  override async prompt() { if (++requests === 1) throw new Error('initial lost response'); return response; }
}
class Transport extends FetchSseTransport { override connect() { return { close() {}, done: Promise.resolve() }; } }
const controller = new SessionController({ api: new Api(), transport: new Transport() });
await controller.activate('original');
await controller.send('original input').catch(() => {});
const original = controller.getSnapshot().commandRecovery!;
const inertSnapshot = { phase: 'ready', error: null, projects: [], sessionsByProject: {}, activeProjectId: null, activeSessionId: 'original', draft: '' };
const inert = { getSnapshot: () => inertSnapshot, subscribe: () => () => {}, async start() {}, stop() {} };
mock.module('@cortx-ai/client', () => ({ ...exports, SessionController: class { constructor() { return controller; } }, AdminController: class { constructor() { return inert; } } }));
mock.module('../../web/src/startup', () => ({ resolveWebApiConnection: () => ({ apiKey: '', baseUrl: '' }), browserServerProfileBaseUrl: () => undefined }));
mock.module('../../web/src/features/sessions/product-workspace-controller', () => ({ ProductWorkspaceController: class { constructor() { return inert; } } }));
mock.module('../../web/src/workbench/extension-host', () => ({ ExtensionHostProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
mock.module('../../web/src/app/ProductShell', () => ({ ProductShell: ({ renderWorkbench }: { renderWorkbench: (navigation: object) => ReactNode }) => <>{renderWorkbench({})}</> }));
let shownSession: string | undefined;
let errorNotice: string | null | undefined;
let shownSkills: WebSkillInfo[] = [];
mock.module('../../web/src/components/DesktopWorkspace', () => ({ DesktopWorkspace: (props: { session?: WebRuntimeSessionInfo; errorNotice?: string | null; sessionSkills?: WebSkillInfo[] }) => {
  shownSession = props.session?.id; errorNotice = props.errorNotice; shownSkills = props.sessionSkills ?? []; return <Text>{props.errorNotice ?? 'NO ACTION ERROR'}</Text>;
} }));
let onChoose!: (pending: SessionCommandRecovery, choice: CommandRecoveryChoice) => Promise<void>;
mock.module('../../web/src/components/CommandRecoveryNotice', () => ({ CommandRecoveryNotice: (props: { onChoose: typeof onChoose }) => {
  onChoose = props.onChoose; return <Text>RECOVERY VISIBLE</Text>;
} }));
mock.module('../../web/src/features/settings/AdminSurface', () => ({ AdminSurface: () => null }));
const { App } = await import('../../web/src/App');
const stdin = new PassThrough(); Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
const stdout = new Writable({ write(_chunk, _encoding, done) { done(); } });
Object.assign(stdout, { columns: 150, rows: 50, isTTY: false });
const ink = render(<App />, { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream,
  stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
async function until(check: () => boolean) { const deadline = Date.now() + 2000; while (!check() && Date.now() < deadline) await Bun.sleep(5); assert.ok(check()); }
try {
  await until(() => Boolean(onChoose));
  await Bun.sleep(10); // Run App subscription effects before invoking its captured handler.
  if (mode === 'skills-reactivate') {
    await until(() => skillRequests.length === 1);
    await controller.activate('original');
    await until(() => skillRequests.length === 2);
    skillRequests[1]!.resolve([{ name: 'current', description: 'current resource', dirPath: '/fixture/current' }]);
    await until(() => shownSkills[0]?.name === 'current');
    skillRequests[0]!.resolve([{ name: 'stale', description: 'old resource', dirPath: '/fixture/old' }]);
    await Bun.sleep(30);
    assert.equal(shownSkills[0]?.name, 'current');
    console.log(`App recovery feedback ${mode}: passed`);
  } else if (mode === 'skills-retry') {
    await until(() => skillRequests.length === 1);
    const retry = onChoose(original, 'retry').catch(error => error);
    await until(() => requests === 2);
    skillRequests[0]!.resolve([{ name: 'current', description: 'current resource', dirPath: '/fixture/current' }]);
    await until(() => shownSkills[0]?.name === 'current');
    rejectRetry(new Error('retry failed'));
    assert.ok(await retry instanceof Error);
    console.log(`App recovery feedback ${mode}: passed`);
  } else {
    const retry = onChoose(original, 'retry').catch(error => error);
    await until(() => requests === 2);
    if (mode === 'reactivate') {
      await controller.activate('original');
      await Bun.sleep(10);
    } else if (mode !== 'same') {
      await controller.activate('replacement');
      await until(() => shownSession === 'replacement');
      if (mode === 'switch-back') { await controller.activate('original'); await until(() => shownSession === 'original'); }
    }
    rejectRetry(new Error('OLD RECOVERY FAILURE'));
    assert.ok(await retry instanceof Error);
    await Bun.sleep(30);
    assert.equal(errorNotice, mode === 'same' ? 'OLD RECOVERY FAILURE' : null,
      'the actual App recovery handler must not show an old owner failure in the current conversation');
    console.log(`App recovery feedback ${mode}: passed`);
  }
} finally { ink.unmount(); controller.close(); stdin.destroy(); stdout.destroy(); }
