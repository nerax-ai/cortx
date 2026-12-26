import { describe, expect, test } from 'bun:test';
import type { OperationsController, OperationsControllerSnapshot } from '@cortx-ai/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { BrowserPane } from '../src/features/browser/BrowserPane';
import { JobsPane } from '../src/features/jobs/JobsPane';
import { OperationCard } from '../src/features/jobs/OperationCard';
import { TerminalPane } from '../src/features/terminal/TerminalPane';
import { createDefaultWorkbenchRegistry } from '../src/workbench/contribution-registry';

describe('U9 Terminal, Jobs and Browser panes', () => {
  test('registers host-owned Terminal, Jobs and Browser navigation contributions', () => {
    expect(createDefaultWorkbenchRegistry().getSnapshot().slice(-3).map((item) => [item.id, item.content.kind])).toEqual([
      ['terminal', 'terminal'], ['jobs', 'jobs'], ['browser', 'browser'],
    ]);
  });

  test('uses one accessible Operation presenter with status, duration, target, workspace, controls and untrusted bounded output', () => {
    const html = renderToStaticMarkup(<OperationCard operation={operation()} controller={controller()} projectId="project-1" sessionId="session-1" />);
    expect(html).toContain('aria-label="Process Operation dev"');
    expect(html).toContain('Running');
    expect(html).toContain('dev');
    expect(html).toContain('/workspace');
    expect(html).toContain('workspace-only');
    expect(html).toContain('seatbelt');
    expect(html).toContain('Move to background');
    expect(html).toContain('Cancel process');
    expect(html).toContain('Untrusted terminal output');
    expect(html).toContain('&lt;script&gt;steal()&lt;/script&gt;');
    expect(html).not.toContain('<script>steal()');
  });

  test('renders functional panes and a credentialless browser sandbox without same-origin, downloads or top-navigation', () => {
    const terminal = renderToStaticMarkup(<TerminalPane controller={controller()} snapshot={snapshot()} projectId="project-1" sessionId="session-1" onOpenBrowser={() => undefined} />);
    const jobs = renderToStaticMarkup(<JobsPane controller={controller()} snapshot={snapshot()} projectId="project-1" sessionId="session-1" />);
    const browser = renderToStaticMarkup(<BrowserPane controller={controller()} snapshot={snapshot()} projectId="project-1" sessionId="session-1" />);
    expect(terminal).toContain('aria-label="Session terminal"');
    expect(terminal).toContain('Start foreground command');
    expect(terminal).toContain('Open local URL safely');
    expect(jobs).toContain('aria-label="Background jobs"');
    expect(jobs).toContain('Runtime-owned chronology');
    expect(browser).toContain('credentialless=""');
    expect(browser).toContain('sandbox="allow-scripts allow-forms"');
    expect(browser).not.toContain('allow-same-origin');
    expect(browser).not.toContain('allow-downloads');
    expect(browser).not.toContain('allow-top-navigation');
    expect(browser).toContain('Untrusted browser content');
  });

  test('does not frame blocked pages and offers an isolated-tab fallback plus a secure recovery action', () => {
    const blocked = snapshot();
    blocked.browserPreview = {
      ...blocked.browserPreview!,
      status: 'blocked',
      frameable: false,
      externalOpenRequired: true,
    };
    const browser = renderToStaticMarkup(<BrowserPane controller={controller()} snapshot={blocked} projectId="project-1" sessionId="session-1" />);
    expect(browser).not.toContain('<iframe');
    expect(browser).toContain('Open isolated preview tab');
    expect(browser).toContain('target="_blank"');
    expect(browser).toContain('Retry secure preview');
    expect(browser).not.toContain('href="http://127.0.0.1:4173/"');
  });

  test('does not confuse another Operation request with preview retry feedback', () => {
    const blocked = snapshot();
    blocked.browserPreview = { ...blocked.browserPreview!, status: 'blocked', frameable: false, externalOpenRequired: true };
    blocked.phase = 'failed';
    blocked.error = { kind: 'error', protocolVersion: 1, code: 'unauthorized', message: 'Unrelated process read failed', retryable: false };
    const failed = renderToStaticMarkup(<BrowserPane controller={controller()} snapshot={blocked} projectId="project-1" sessionId="session-1" />);
    expect(failed).not.toContain('Unrelated process read failed');
    blocked.phase = 'loading'; blocked.error = null;
    const loading = renderToStaticMarkup(<BrowserPane controller={controller()} snapshot={blocked} projectId="project-1" sessionId="session-1" />);
    expect(loading).toContain('Retry secure preview');
    expect(loading).not.toContain('Retrying secure preview…');
    expect(loading).not.toContain('disabled=""');
  });
});

function controller(): OperationsController {
  const resolved = Promise.resolve(undefined);
  return { startProcess: () => resolved, listOperations: () => resolved, readOperation: () => resolved, background: () => resolved, sendInput: () => resolved, cancel: () => resolved, retry: () => resolved, createBrowserPreview: () => resolved, selectOperation() {}, clearBrowserPreview() {} } as unknown as OperationsController;
}
function snapshot(): OperationsControllerSnapshot {
  return { revision: 1, phase: 'ready', error: null, operations: [operation()], activeOperationId: 'operation-1', generation: 1,
    browserPreview: { schemaVersion: 1, previewId: 'preview-1', sessionId: 'session-1', operationId: 'operation-1', generation: 1, sourceUrl: 'http://127.0.0.1:4173/', proxyUrl: 'https://preview-1.preview.test/', websocketProxyUrl: 'wss://preview-1.preview.test/', sandbox: { credentialless: true, allowSameOrigin: false, allowTopNavigation: false, allowDownloads: false, trust: 'untrusted' }, createdAt: 1, expiresAt: 9999999999999, status: 'ready', frameable: true, externalOpenRequired: false, provenance: { source: 'browser', trust: 'untrusted', url: 'http://127.0.0.1:4173/' } },
  };
}
function operation() {
  return { schemaVersion: 1 as const, operation: { schemaVersion: 1 as const, operationId: 'operation-1', kind: 'process', revision: 2, state: 'running' as const, owner: { type: 'session', id: 'session-1' }, createdAt: Date.now() - 1_000, updatedAt: Date.now(), resultArtifacts: [] }, projectId: 'project-1', sessionId: 'session-1', command: { text: 'dev', trust: 'untrusted' as const }, mode: 'foreground' as const, attempt: 1, target: { kind: 'terminal' as const, label: 'dev' }, workspace: { effectiveWorkspace: '/workspace', deniedPaths: ['/workspace/.cortx'], permissionBoundary: 'workspace-only' as const, isolation: 'seatbelt' }, output: { generation: 1, earliestSequence: 1, nextSequence: 2, chunks: [{ sequence: 1, stream: 'stdout' as const, text: '<script>steal()</script>', timestamp: 1 }], trust: 'untrusted' as const }, audit: { commandId: 'command-1', actorId: 'actor-1', principalId: 'principal-a', source: 'http' as const, effects: ['process.spawn' as const], startedAt: 1 }, controls: { input: true, background: true, cancel: true, retry: false }, notifications: [] };
}
