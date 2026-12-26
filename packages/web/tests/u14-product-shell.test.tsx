import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { HttpProductTransport, WorkbenchController, type WebRuntimeSessionInfo } from '@cortx-ai/client';
import type { PortableProject, PortableProjectSession } from '@cortx-ai/sdk';
import { appRouteHash, parseAppRoute } from '../src/app/routes';
import { selectionForRoute } from '../src/app/ProductShell';
import { buildDiscoveryItems, searchAnchorDestination } from '../src/app/GlobalDiscovery';
import { HomeScreen } from '../src/features/home/HomeScreen';
import { buildCanonicalSessionCollections } from '../src/features/home/session-index';
import { formatComposerSubmission, prepareComposerAttachments, safeAttachmentName } from '../src/features/composer/attachments';
import { uploadComposerAttachment } from '../src/features/composer/attachment-upload';
import { resolveComposerRuntimeActions } from '../src/features/composer/runtime-actions';
import { composerTriggerAtCursor, mergeComposerTriggerItems } from '../src/features/composer/trigger-items';
import { normalizeSessionUiState } from '../src/features/conversation/session-ui-state';
import { boundedConversationWindow, groupConversationTurns } from '../src/features/conversation/turn-groups';
import { sandboxedActiveDocument } from '../src/features/conversation/sanitize';
import { SessionLifecycleActions } from '../src/features/sessions/SessionLifecycleActions';
import { resolveWebApiConnection, validateServerProfileBaseUrl } from '../src/startup';

describe('U14 product shell and daily workbench', () => {
  test('Session rail navigation updates the canonical route instead of activating out of band', () => {
    const desktopWorkspace = readFileSync(new URL('../src/components/DesktopWorkspace.tsx', import.meta.url), 'utf8');
    expect(desktopWorkspace).toContain('navigation.openSession(sessionId);');
    expect(desktopWorkspace).not.toContain('await onSelectSession(sessionId);');
  });

  test('canonical Home collections deduplicate Session rows and preserve Project, ordering, selection, and archive rules', () => {
    const projects = [project('project-a', 'Alpha'), project('project-b', 'Beta')];
    const attention = productSession('session-attention', 'project-b', 'Needs answer', { updatedAt: 8 });
    const running = productSession('session-running', 'project-a', 'Running', { updatedAt: 9 });
    const pinned = productSession('session-pinned', 'project-a', 'Pinned', { pinned: true, updatedAt: 10 });
    const archived = productSession('session-archived', 'project-b', 'Archived', { state: 'archived', updatedAt: 30 });
    const collections = buildCanonicalSessionCollections({
      projects,
      sessionsByProject: { 'project-a': [running, pinned, running], 'project-b': [archived, attention] },
      runtimeSessions: [session('session-attention', { runPhase: 'waiting_user', pendingInteraction: { requestId: 'q', kind: 'question', prompt: 'Choose', runId: 1, runtimeIncarnation: 'runtime', createdAt: 1 } }), session('session-running', { isRunning: true, runPhase: 'running' })],
      activeSessionId: archived.sessionId,
    });

    expect(collections.all.map((row) => row.productSession.sessionId)).toEqual(['session-attention', 'session-running', 'session-pinned', 'session-archived']);
    expect(new Set(collections.all.map((row) => row.productSession.sessionId)).size).toBe(collections.all.length);
    expect(collections.attention[0]).toMatchObject({ productSession: { sessionId: 'session-attention' }, project: { projectId: 'project-b' }, attention: 'question' });
    expect(collections.running.map((row) => row.productSession.sessionId)).toEqual(['session-running']);
    expect(collections.archived[0]).toMatchObject({ productSession: { sessionId: 'session-archived' }, selected: true });
    expect(collections.recent.some((row) => row.productSession.sessionId === 'session-archived')).toBe(false);
  });

  test('Session lifecycle has a labelled keyboard menu trigger; browser coverage exercises its portalled actions', () => {
    const active = productSession('session-active', 'project-a', 'Active session');
    const activeHtml = renderToStaticMarkup(<SessionLifecycleActions
      session={active}
      onRename={() => undefined}
      onSetPinned={() => undefined}
      onDuplicate={() => undefined}
      onFork={() => undefined}
      onArchive={() => undefined}
      onRestore={() => undefined}
      onTrash={() => undefined}
      onDelete={() => undefined}
      onExport={() => undefined}
      loadArtifacts={async () => []}
    />);
    const trashedHtml = renderToStaticMarkup(<SessionLifecycleActions
      session={{ ...active, state: 'trashed' }}
      onRename={() => undefined}
      onSetPinned={() => undefined}
      onDuplicate={() => undefined}
      onFork={() => undefined}
      onArchive={() => undefined}
      onRestore={() => undefined}
      onTrash={() => undefined}
      onDelete={() => undefined}
      onExport={() => undefined}
      loadArtifacts={async () => []}
    />);

    expect(activeHtml).toContain('Actions for Active session');
    expect(activeHtml).toContain('aria-haspopup="menu"');
    expect(trashedHtml).toContain('Actions for Active session');
    expect(trashedHtml).toContain('aria-haspopup="menu"');
  });

  test('Home renders real onboarding, Project trust, Session creation, attention, and archived navigation', () => {
    const alpha = project('project-a', 'Alpha');
    const html = renderToStaticMarkup(<HomeScreen
      projects={[alpha]}
      sessionsByProject={{ 'project-a': [productSession('session-1', 'project-a', 'Fix shell'), productSession('session-2', 'project-a', 'Old session', { state: 'archived' })] }}
      runtimeSessions={[session('session-1', { runPhase: 'waiting_approval', pendingInteraction: { requestId: 'a', kind: 'approval', prompt: 'Allow?', runId: 1, runtimeIncarnation: 'runtime', createdAt: 1 } })]}
      activeSessionId="session-1"
      providerReady={false}
      onOpenCapabilities={() => undefined}
      onCreateProject={() => undefined}
      onCreateSession={() => undefined}
      onOpenProject={() => undefined}
      onOpenSession={() => undefined}
    />);
    expect(html).toContain('Provider validation');
    expect(html).not.toContain('First run');
    expect(html).toContain('Open Provider setup');
    expect(html).toContain('Trust and add Project');
    expect(html).toContain('Start Session');
    expect(html).toContain('Needs attention');
    expect(html).toContain('Archived');
    expect(html).toContain('Alpha');
  });

  test('stable hash routes cover Home, Project, Session Workbench, Capabilities, Plugins alias, and Settings', () => {
    expect(parseAppRoute('#/home')).toEqual({ kind: 'home' });
    expect(parseAppRoute('#/project/project%2Fone')).toEqual({ kind: 'project', projectId: 'project/one' });
    expect(parseAppRoute('#/workbench/session-1')).toEqual({ kind: 'session', sessionId: 'session-1' });
    expect(parseAppRoute('#/plugins')).toEqual({ kind: 'capabilities' });
    expect(parseAppRoute('#/settings')).toEqual({ kind: 'settings' });
    expect(appRouteHash({ kind: 'session', sessionId: 'session/1' })).toBe('#/session/session%2F1');
  });

  test('browser back and direct hash navigation reconcile the selected Project or Session', () => {
    expect(selectionForRoute({ kind: 'session', sessionId: 'session-b' }, 'project-a', 'session-a')).toEqual({ kind: 'session', id: 'session-b' });
    expect(selectionForRoute({ kind: 'session', sessionId: 'session-a' }, 'project-a', 'session-a')).toBeNull();
    expect(selectionForRoute({ kind: 'project', projectId: 'project-b' }, 'project-a', 'session-a')).toEqual({ kind: 'project', id: 'project-b' });
    expect(selectionForRoute({ kind: 'home' }, 'project-a', 'session-a')).toBeNull();
  });

  test('global discovery merges authoritative Runtime results and resolves every search anchor destination', () => {
    const items = buildDiscoveryItems('search', 'needle', [], [], [{
      schemaVersion: 1,
      id: 'message-42',
      kind: 'message',
      title: 'Needle in an archived Session',
      snippet: 'The authoritative message result',
      anchor: { kind: 'session-activity', projectId: 'project-a', sessionId: 'session-a', sequence: 42, archived: true },
      trust: 'untrusted',
    }]);

    expect(items[0]).toMatchObject({
      id: 'runtime:message-42',
      kind: 'message',
      label: 'Needle in an archived Session',
      detail: 'The authoritative message result',
      anchor: { kind: 'session-activity', sessionId: 'session-a', sequence: 42 },
    });
    expect(searchAnchorDestination({ kind: 'project', projectId: 'project-a' })).toEqual({ route: { kind: 'project', projectId: 'project-a' } });
    expect(searchAnchorDestination({ kind: 'session', projectId: 'project-a', sessionId: 'session-a', archived: true })).toEqual({ route: { kind: 'session', sessionId: 'session-a' } });
    expect(searchAnchorDestination({ kind: 'session-activity', projectId: 'project-a', sessionId: 'session-a', sequence: 42, archived: true })).toEqual({ route: { kind: 'session', sessionId: 'session-a' }, activitySequence: 42 });
    expect(searchAnchorDestination({ kind: 'file', projectId: 'project-a', sessionId: 'session-a', path: 'src/App.tsx', line: 9 })).toEqual({ route: { kind: 'session', sessionId: 'session-a' }, area: 'files' });
    expect(searchAnchorDestination({ kind: 'artifact', projectId: 'project-a', sessionId: 'session-a', artifactId: 'artifact-a' })).toEqual({ route: { kind: 'session', sessionId: 'session-a' }, area: 'artifacts' });
    expect(searchAnchorDestination({ kind: 'knowledge', projectId: 'project-a', sectionId: 'overview' })).toEqual({ route: { kind: 'project', projectId: 'project-a' }, area: 'knowledge' });
  });

  test('composer precedence exposes primary, secondary, disabled reason, confirmation, and focus for every Runtime state', () => {
    const action = (runPhase: WebRuntimeSessionInfo['runPhase'], overrides: Partial<Parameters<typeof resolveComposerRuntimeActions>[0]> = {}) => resolveComposerRuntimeActions({ available: true, runPhase, sessionHealth: 'healthy', hasInput: true, resumable: false, acceptsPrompt: true, ...overrides });
    expect(action('idle')).toMatchObject({ primary: 'send', primaryLabel: 'Send', disabled: false, focusTarget: 'composer' });
    expect(action('running')).toMatchObject({ primary: 'queue', secondary: ['abort'], confirmation: expect.stringContaining('queue position') });
    expect(action('running', { hasInput: false })).toMatchObject({ primary: 'abort', primaryLabel: 'Stop' });
    expect(action('waiting_user')).toMatchObject({ primary: 'answer', disabled: true, focusTarget: 'interaction' });
    expect(action('waiting_approval')).toMatchObject({ primary: 'approve', disabledReason: expect.stringContaining('approval card') });
    expect(action('interrupted', { resumable: true })).toMatchObject({ primary: 'resume', confirmation: expect.stringContaining('checkpoint') });
    expect(action('interrupted', { hasInput: false })).toMatchObject({ primary: 'recover', disabled: true, disabledReason: 'Enter recovery instructions.' });
    expect(action('aborting')).toMatchObject({ primary: 'abort', disabled: true, confirmation: 'Waiting for Runtime cleanup' });
    expect(action('idle', { sessionHealth: 'durability_failed' })).toMatchObject({ primary: 'repair', focusTarget: 'diagnostics' });
    expect(resolveComposerRuntimeActions({ available: false, runPhase: 'idle', sessionHealth: 'healthy', hasInput: false, resumable: false, acceptsPrompt: false })).toMatchObject({ primary: 'none', disabledReason: expect.stringContaining('select a Session') });
  });

  test('attachments cover files, images, screenshots, code ranges, URLs, deduplication, and capability degradation', () => {
    const attachments = [
      { id: '1', kind: 'image' as const, label: 'screen.png', reference: '.cortx/attachments/screen.png' },
      { id: '2', kind: 'screenshot' as const, label: 'capture.png', reference: '.cortx/attachments/capture.png' },
      { id: '3', kind: 'file' as const, label: 'notes.txt', reference: '.cortx/attachments/notes.txt' },
      { id: '4', kind: 'code-range' as const, label: 'App.tsx', reference: 'src/App.tsx:L1-L12' },
      { id: '5', kind: 'url' as const, label: 'docs', reference: 'https://example.test/docs' },
      { id: '6', kind: 'file' as const, label: 'duplicate', reference: '.cortx/attachments/notes.txt' },
    ];
    const prepared = prepareComposerAttachments(attachments, { directImages: false, workspaceTools: true, urls: true });
    expect(prepared.accepted).toHaveLength(5);
    expect(prepared.accepted[0]?.kind).toBe('file');
    expect(prepared.warnings).toHaveLength(2);
    expect(formatComposerSubmission('Review these', prepared.accepted)).toContain('src/App.tsx:L1-L12');
    expect(formatComposerSubmission('', [attachments[4]!])).toStartWith('Attached context:');
    expect(prepareComposerAttachments([attachments[0]!], { directImages: false, workspaceTools: false, urls: true }).blockedReason).toContain('requires image input');
    expect(safeAttachmentName('../../ odd name?.png')).toBe('..-..-odd-name-.png');
  });

  test('slash and mention discovery merges commands, Skills, Agents, files, prompts, Templates, and actions with stable navigation order', () => {
    const items = mergeComposerTriggerItems({
      action: [{ id: 'stop', kind: 'action', label: '/stop', detail: 'Stop' }],
      command: [{ id: 'review', kind: 'command', label: '/review', detail: 'Review command' }],
      skill: [{ id: 'skill', kind: 'skill', label: '/skill', detail: 'Skill' }],
      agent: [{ id: 'agent', kind: 'agent', label: '@agent:reviewer', detail: 'Agent' }],
      file: [{ id: 'file', kind: 'file', label: '@file:App.tsx', detail: 'File' }],
      prompt: [{ id: 'prompt', kind: 'prompt', label: '/prompt recent', detail: 'Prompt' }],
      template: [{ id: 'template', kind: 'template', label: '@template:fix', detail: 'Template' }],
    });
    expect(items.map((item) => item.kind)).toEqual(['action', 'command', 'skill', 'agent', 'file', 'prompt', 'template']);
    expect(mergeComposerTriggerItems({ file: items.filter((item) => item.kind === 'file') }, 'app')[0]?.label).toBe('@file:App.tsx');
    expect(composerTriggerAtCursor('Please check @file:App', 22)).toEqual({ trigger: '@', query: 'file:App', start: 13 });
    expect(composerTriggerAtCursor('/rev', 4)).toEqual({ trigger: '/', query: 'rev', start: 0 });
  });

  test('Session-local selection, scroll, active file/terminal, pane, and collapsed groups normalize safely across reload', () => {
    expect(normalizeSessionUiState({ scrollTop: 42, stickToBottom: false, activePane: 'files', activeFile: 'src/App.tsx', activeTerminal: 'operation-1', collapsedGroups: ['turn:1', 'turn:1', '', 4] })).toEqual({
      scrollTop: 42, stickToBottom: false, activePane: 'files', activeFile: 'src/App.tsx', activeTerminal: 'operation-1', collapsedGroups: ['turn:1'],
    });
    expect(normalizeSessionUiState({ scrollTop: -1, collapsedGroups: 'bad' })).toMatchObject({ scrollTop: 0, stickToBottom: true, collapsedGroups: [] });
  });

  test('long conversation groups by Turn and bounds initial rendering without losing order', () => {
    const entries = Array.from({ length: 600 }, (_, index) => ({ key: `message:${index}`, timestamp: index, kind: 'message' as const, role: index % 3 === 0 ? 'user' : 'assistant' }));
    const window = boundedConversationWindow(entries, 120);
    const groups = groupConversationTurns(window.visible);
    expect(window.hidden).toBe(480);
    expect(window.visible[0]?.key).toBe('message:480');
    expect(groups.length).toBe(40);
    expect(groups.every((group) => group.items.length <= 3)).toBe(true);
  });

  test('active preview documents are credentialless-ready, strictly sandboxed, bounded, and CSP-injection safe', () => {
    const document = sandboxedActiveDocument('<script>fetch("/secret")</script>', 'img-src https://images.test\n"><script>alert(1)</script>');
    expect(document).toContain("default-src 'none'");
    expect(document).toContain("form-action 'none'");
    expect(document).toContain('no-referrer');
    expect(document).not.toContain('\n"><script>alert(1)</script>');
  });

  test('Server-profile switching is origin-safe and never reuses another origin credential', () => {
    expect(validateServerProfileBaseUrl('http://localhost:4321/path?secret=x#fragment')).toBe('http://localhost:4321/path');
    expect(() => validateServerProfileBaseUrl('http://example.test')).toThrow('require HTTPS');
    expect(() => validateServerProfileBaseUrl('https://user:pass@example.test')).toThrow('must not contain credentials');
    expect(resolveWebApiConnection({ VITE_CORTX_API_KEY: 'secret', VITE_CORTX_API_BASE_URL: 'https://old.test' }, 'https://new.test')).toEqual({ apiKey: '', baseUrl: 'https://new.test' });
  });

  test('uploads composer files through the real @cortx-ai/client controller before submission', async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const transport = new HttpProductTransport({ apiKey: 'key', baseUrl: 'https://cortx.test', request: async (path, init = {}) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ path, body });
      return new Response(JSON.stringify({ schemaVersion: 1, action: path.endsWith('/upload') ? 'uploaded' : 'created', resource: { type: 'workspace-file', id: String(body.path) } }), { status: 200, headers: { 'content-type': 'application/json' } });
    } });
    const controller = new WorkbenchController({ transport, actor: { principalId: 'principal', delegationChain: [] }, runtimeIncarnation: 'runtime', createCommandId: sequence() });
    const attachment = await uploadComposerAttachment({ controller, projectId: 'project-a', sessionId: 'session-a', file: { name: 'screen shot.png', type: 'image/png', size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }, now: () => 100, createId: () => 'attachment-1' });
    expect(calls.map((call) => call.path)).toEqual(['/sessions/session-a/workspace/create', '/sessions/session-a/workspace/upload']);
    expect(calls[1]?.body).toMatchObject({ commandId: 'command-2', path: '.cortx-attachments/100-attachment-1-screen-shot.png', mediaType: 'image/png', contentBase64: 'AQID' });
    expect(attachment).toEqual({ id: 'attachment-1', kind: 'image', label: 'screen shot.png', reference: '.cortx-attachments/100-attachment-1-screen-shot.png', mediaType: 'image/png', size: 3 });
  });
});

function project(projectId: string, title: string): PortableProject {
  return { schemaVersion: 2, projectId, profileId: 'profile', runtimeDomainId: 'runtime-domain', ownerPrincipalId: 'principal', title, workspace: { canonicalPath: `/work/${projectId}`, trusted: true }, defaults: {}, pinned: false, state: 'active', revision: 1, createdAt: 1, updatedAt: 1 };
}

function productSession(sessionId: string, projectId: string, title: string, overrides: Partial<PortableProjectSession> = {}): PortableProjectSession {
  return { schemaVersion: 2, sessionId, projectId, profileId: 'profile', ownerPrincipalId: 'principal', title, state: 'active', pinned: false, revision: 1, createdAt: 1, updatedAt: 1, lineage: {}, effectiveConfiguration: {}, ...overrides };
}

function session(id: string, overrides: Partial<WebRuntimeSessionInfo> = {}): WebRuntimeSessionInfo {
  return { id, createdAt: 1, lastActivityAt: 20, workingDirectory: '/work', model: 'default', toolMode: 'all', approvalMode: 'interactive', runtimeIncarnation: 'runtime', projectionAsOfSequence: 1, eventRetention: { oldestAvailableSequence: 1, latestSequence: 1, truncated: false }, runPhase: 'idle', sessionHealth: 'healthy', resumable: false, acceptsPrompt: true, pendingInteraction: null, queuedInputs: [], isRunning: false, eventCount: 1, ...overrides };
}

function sequence() { let value = 0; return () => `command-${++value}`; }
