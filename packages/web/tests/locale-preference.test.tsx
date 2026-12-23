import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LanguagePreferenceControl, LocaleProvider, localeStorageKey, readLocale, writeLocale, translate, formatNumber, formatDate } from '../src/locales/locale';
import { en, zhCN as zh } from '../src/locales/locale';

function storage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
}

test('preferences persist independently per service origin without URL credentials or query', () => {
  const local = storage();
  const a = localeStorageKey('https://name:password@example.test/path?token=secret', 'https://workbench.test');
  const b = localeStorageKey('https://other.test', 'https://workbench.test');
  expect(a).not.toContain('password');
  expect(a).not.toContain('secret');
  expect(readLocale(local, a)).toBe('en');
  writeLocale(local, a, 'zh-CN');
  expect(readLocale(local, a)).toBe('zh-CN');
  expect(readLocale(local, b)).toBe('en');
  local.setItem(a, 'fr');
  expect(readLocale(local, a)).toBe('en');
});

test('language messages have matching keys and named placeholders', () => {
  expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    expect((zh[key].match(/\{\w+\}/g) ?? []).sort()).toEqual((en[key].match(/\{\w+\}/g) ?? []).sort());
  }
});

test('fallback and formatting use the selected display locale', () => {
  expect(translate('unsupported', 'nav.home')).toBe('Home');
  expect(translate('zh-CN', 'unknown')).toBe('Unavailable');
  expect(formatNumber('zh-CN', 1234.5)).toBe(new Intl.NumberFormat('zh-CN').format(1234.5));
  expect(formatDate('zh-CN', 0, { timeZone: 'UTC', year: 'numeric', month: 'long' })).toBe(new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', year: 'numeric', month: 'long' }).format(0));
});

test('the language selector is labelled and renders in both locales', () => {
  for (const locale of ['en', 'zh-CN'] as const) {
    const html = renderToStaticMarkup(<LocaleProvider initialLocale={locale}><LanguagePreferenceControl /></LocaleProvider>);
    expect(html).toContain('aria-label=');
    expect(html).toContain('value="zh-CN"');
  }
});

test('approval labels change language without changing request data or submitted choices', async () => {
  const { ApprovalDialogBody } = await import('../src/components/AskUserDialog');
  const html = renderToStaticMarkup(<LocaleProvider initialLocale="zh-CN"><ApprovalDialogBody
    pendingQuestion={{ toolCallId: 'id', kind: 'tool_approval', question: '<original prompt>', context: { toolName: 'write', sideEffects: 'write', inputPreview: '<original input>' } }}
    response="" onResponseChange={() => undefined} onClear={() => undefined} onSubmit={() => undefined} />
  </LocaleProvider>);
  expect(html).toContain(zh['approval.allow']);
  expect(html).toContain(zh['approval.deny']);
  expect(html).toContain('&lt;original prompt&gt;');
  expect(html).toContain('&lt;original input&gt;');
});

test('the home screen and connection failure use the selected language', async () => {
  const { HomeScreen } = await import('../src/features/home/HomeScreen');
  const { ConnectionStatus } = await import('../src/components/ConnectionStatus');
  const home = renderToStaticMarkup(<LocaleProvider initialLocale="zh-CN"><HomeScreen projects={[]} sessionsByProject={{}} runtimeSessions={[]} activeSessionId={null} providerReady={false} onOpenCapabilities={() => undefined} onCreateProject={() => undefined} onCreateSession={() => undefined} onOpenProject={() => undefined} onOpenSession={() => undefined} /></LocaleProvider>);
  const connection = renderToStaticMarkup(<LocaleProvider initialLocale="zh-CN"><ConnectionStatus error="server error" onRetry={() => undefined} /></LocaleProvider>);
  expect(home).toContain('value="active"');
  expect(home).toContain(zh['home.firstRun']);
  expect(connection).toContain(zh['connection.failed']);
  expect(connection).toContain('server error');
});

test('plugin management translates owned controls while preserving plugin facts', async () => {
  const { AgentPluginManager } = await import('../src/features/capabilities/AgentPluginManager');
  const html = renderToStaticMarkup(<LocaleProvider initialLocale="zh-CN"><AgentPluginManager controller={{} as never} plugins={[{ id: 'ops', name: '<original>', installedAt: 1, enabled: true, trusted: false, status: 'available', diagnostics: [], resources: [] }]} /></LocaleProvider>);
  expect(html).toContain(zh['plugins.install']);
  expect(html).toContain('&lt;original&gt;');
});

test('default session titles format dates using the selected language', async () => {
  const { sessionDisplayTitle } = await import('../src/design');
  const session = { title: 'New session', createdAt: 1720000000000 };
  expect(sessionDisplayTitle(session, 'zh-CN')).toBe(new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(session.createdAt));
  expect(sessionDisplayTitle({ ...session, title: '<original>' }, 'zh-CN')).toBe('<original>');
});

test('session navigation translates accessible labels without changing destinations', async () => {
  const { SessionSidebar } = await import('../src/components/SessionSidebar');
  const navigation = { attentionCount: 0, goHome() {}, openSearch() {}, openActivity() {}, openCapabilities() {}, openSettings() {}, openProject() {}, openSession() {} };
  const html = renderToStaticMarkup(<LocaleProvider initialLocale="zh-CN"><SessionSidebar navigation={navigation} projects={[]} sessionsByProject={{}} runtimeSessions={[]} activeProjectId={null} activeSessionId={null} selectedWorkingDirectory={null} onCreateProject={() => undefined} onCreateSession={() => undefined} onBrowseWorkspaceDirectories={async () => ({ current: '', entries: [] }) as never} onSelectProject={() => undefined} onSelectSession={() => undefined} renderSessionActions={() => null} /></LocaleProvider>);
  expect(html).toContain(zh['nav.settings']);
  expect(html).toContain(zh['nav.search']);
});

test('command recovery translates the warning and retains action and session identifiers', async () => {
  const { CommandRecoveryNotice } = await import('../src/components/CommandRecoveryNotice');
  const pending = { sessionId: 'session-id', generation: 1, command: { action: 'run', message: '<original>' } } as never;
  const html = renderToStaticMarkup(<LocaleProvider initialLocale="zh-CN"><CommandRecoveryNotice pending={pending} onChoose={async () => undefined} /></LocaleProvider>);
  expect(html).toContain(zh['recovery.check']);
  expect(html).toContain('session-id');
  expect(html).toContain('&lt;original&gt;');
});

test('the composer translates its controls without changing draft content', async () => {
  const { PromptInput } = await import('../src/components/PromptInput');
  const noop = () => undefined;
  const html = renderToStaticMarkup(<LocaleProvider initialLocale="zh-CN"><PromptInput onSend={noop} draft="<original draft>" skills={[]} models={[]} status="idle" toolMode="none" approvalMode="interactive" canChangeModes={false} onAbort={noop} onResume={noop} onSteerQueuedPrompt={noop} onDeleteQueuedPrompt={noop} onModelChange={noop} onReasoningEffortChange={noop} onToolModeChange={noop} onApprovalModeChange={noop} /></LocaleProvider>);
  expect(html).toContain(zh['composer.ask']);
  expect(html).toContain('&lt;original draft&gt;');
});

test('composer action reasons are localized while runtime action identifiers stay stable', async () => {
  const { localizedComposerActionText } = await import('../src/components/PromptInput');
  expect(localizedComposerActionText('zh-CN', 'Enter a message to send.')).toBe(zh['action.enterMessage']);
  expect(localizedComposerActionText('zh-CN', 'unknown diagnostic')).toBe('unknown diagnostic');
});

test('a stale interaction message has translations and retains its meaning', () => {
  expect(translate('en', 'interaction.changed')).toBe('The interaction request has changed. Review the current session.');
  expect(translate('zh-CN', 'interaction.changed')).toBe(zh['interaction.changed']);
});

test('empty conversation copy has English and Chinese resources', () => {
  expect(translate('en', 'chat.emptyTitle')).toBe('What are we working on?');
  expect(translate('zh-CN', 'chat.emptyTitle')).toBe(zh['chat.emptyTitle']);
});

test('a missing translation falls back to English and blocked storage remains usable', () => {
  const dictionary = zh as Record<string, string>;
  const original = dictionary['nav.home'];
  try {
    delete dictionary['nav.home'];
    expect(translate('zh-CN', 'nav.home')).toBe(en['nav.home']);
  } finally { dictionary['nav.home'] = original; }
  const blocked = { getItem(): never { throw new Error('blocked'); }, setItem(): never { throw new Error('blocked'); } };
  expect(readLocale(blocked, 'key')).toBe('en');
  expect(() => writeLocale(blocked, 'key', 'zh-CN')).not.toThrow();
});

test('inherited keys are not messages', () => {
  expect(translate('en', 'toString')).toBe(en.unavailable);
});
