// Separate process: observe every render of the real Provider, including the
// committed project switch before its passive effect creates a replacement.
import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { Text, render } from 'ink';
import { CortxApiClient } from '@cortx-ai/client';

const snapshot = { connected: true, items: [], commands: [{ name: '/fixture', owner: 'fixture', contributionId: 'command', generation: 1 }], diagnostics: [] };
class Runtime {
  constructor(readonly connection: object, readonly projectId: string) {}
  subscribe = () => () => {};
  getSnapshot = () => snapshot;
  start() {}
  close() { return Promise.resolve(); }
  setProjection() {}
  setLiveUpdates() {}
}
mock.module('@cortx-ai/client/web-extension', () => ({ WebExtensionRuntime: Runtime }));
Object.assign(globalThis, { document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } });
Object.assign(globalThis, { window: new EventTarget() });
Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
const { ExtensionHostProvider, useWebExtensions } = await import('../../web/src/workbench/extension-host');
const observed: Array<{ project: string; runtime?: string; sameApi: boolean; commands: number }> = [];
function Probe({ project, api }: { project: string; api: CortxApiClient }) {
  const host = useWebExtensions();
  observed.push({ project, runtime: host.runtime?.projectId, sameApi: !host.runtime || host.runtime.connection === api.connection, commands: host.snapshot.commands.length });
  return <Text>{project}</Text>;
}
function App({ project, api }: { project: string; api: CortxApiClient }) {
  return <ExtensionHostProvider projectId={project} api={api}><Probe project={project} api={api} /></ExtensionHostProvider>;
}
const stdin = new PassThrough(); Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
const stdout = new Writable({ write(_chunk, _encoding, done) { done(); } });
Object.assign(stdout, { columns: 100, rows: 30, isTTY: false });
const api = new CortxApiClient();
const ink = render(<App project="old" api={api} />, { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream,
  stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
async function until(check: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  assert.ok(check());
}
try {
  await until(() => observed.some(item => item.runtime === 'old'));
  ink.rerender(<App project="new" api={api} />);
  await until(() => observed.some(item => item.runtime === 'new'));
  const replacement = new CortxApiClient();
  const before = observed.length;
  ink.rerender(<App project="new" api={replacement} />);
  await until(() => observed.slice(before).some(item => item.runtime === 'new' && item.sameApi));
  assert.ok(observed.every(item => item.sameApi && (item.runtime === undefined ? item.commands === 0 : item.runtime === item.project)), JSON.stringify(observed));
  console.log('Extension host ownership: passed');
} finally { ink.unmount(); ink.cleanup(); }
