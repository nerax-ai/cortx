// @ts-expect-error Bun provides this module at test time.
import { test, expect } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LocaleProvider, translate } from '../../locales/locale';
import { BrowserPane } from './BrowserPane';

test('browser preview localizes its accessible name and empty state', () => {
  const render = (locale: 'en' | 'zh-CN') => renderToStaticMarkup(
    <LocaleProvider initialLocale={locale}>
      <BrowserPane controller={{} as never} snapshot={{} as never} projectId="p" sessionId="s" />
    </LocaleProvider>,
  );
  expect(render('en')).toContain('Secure browser preview');
  expect(render('zh-CN')).toContain(translate('zh-CN', 'workspace.browser.label'));
  expect(translate('zh-CN', 'workspace.browser.label')).not.toBe(translate('en', 'workspace.browser.label'));
});

test('review and changes panes localize their accessible names', async () => {
  const { ReviewPane } = await import('../review/ReviewPane');
  const { ChangesView } = await import('../changes/ChangesView');
  const snapshot = { scope: null } as never;
  const controller = {} as never;
  for (const [element, key, english] of [
    [<ReviewPane controller={controller} snapshot={snapshot} projectId="p" sessionId="s" onInspectChanges={() => {}} onContinue={() => {}} />, 'workspace.review.label', 'Session review summary'],
    [<ChangesView controller={controller} snapshot={snapshot} projectId="p" sessionId="s" onOpenFile={() => {}} />, 'workspace.changes.label', 'Workspace changes'],
  ] as const) {
    const render = (locale: 'en' | 'zh-CN') => renderToStaticMarkup(<LocaleProvider initialLocale={locale}>{element}</LocaleProvider>);
    expect(render('en')).toContain(english);
    expect(render('zh-CN')).toContain(translate('zh-CN', key));
    expect(translate('zh-CN', key)).not.toBe(translate('en', key));
  }
});
