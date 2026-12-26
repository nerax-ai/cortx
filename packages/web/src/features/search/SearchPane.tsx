import { useTranslation } from '../../locales/locale';
import type { WorkbenchController, WorkbenchControllerSnapshot } from '@cortx-ai/client';
import type { PortableSearchAnchor } from '@cortx-ai/sdk';
import { useState } from 'react';
import { Empty, PaneHeader, RecoveryError, buttonClass, inputClass } from '../files/FilesPane';

interface SearchPaneProps {
  controller: WorkbenchController;
  snapshot: WorkbenchControllerSnapshot;
  projectId?: string;
  sessionId?: string;
  onOpen(anchor: PortableSearchAnchor): void;
}

const SCOPES = ['projects', 'sessions', 'messages', 'tool-results', 'files', 'artifacts', 'knowledge'] as const;

export function SearchPane({ controller, snapshot, projectId, sessionId, onOpen }: SearchPaneProps) {
  const t = useTranslation();
  const [query, setQuery] = useState('');
  const [scopes, setScopes] = useState<string[]>(['sessions', 'messages', 'tool-results', 'files', 'artifacts', 'knowledge']);

  async function search(cursor?: string) {
    if (!query.trim()) return;
    await controller.search({ query: query.trim(), projectId, sessionId, scopes, cursor, limit: 50 });
  }

  return (
    <section aria-label={t('activity.global.search')} className="flex h-full min-h-0 flex-col bg-[var(--cortx-surface-panel)]">
      <PaneHeader title={t('activity.search')} detail={t('activity.projects.archived.sessions.activity.files.artifacts.and.knowledge')} />
      <form className="border-b border-[var(--cortx-border)] p-2" onSubmit={(event) => { event.preventDefault(); void search(); }}>
        <div className="flex gap-1.5">
          <input aria-label={t('activity.search.cortx')} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('activity.search')} className={`${inputClass} min-w-0 flex-1`} />
          <button type="submit" className={buttonClass}>{t('activity.search')}</button>
        </div>
        <div className="mt-2 flex flex-wrap gap-1">
          {SCOPES.map((scope) => (
            <label key={scope} className="flex min-h-8 items-center gap-1 rounded-lg px-1.5 text-[10px] hover:bg-[var(--cortx-surface-hover)]">
              <input type="checkbox" checked={scopes.includes(scope)} onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((value) => value !== scope))} />
              {t(`activity.scope.${scope}`)}
            </label>
          ))}
        </div>
      </form>
      <div role="listbox" aria-label={t('activity.search.results')} className="min-h-0 flex-1 overflow-y-auto p-2">
        {snapshot.search?.results.map((result) => (
          <button
            type="button"
            role="option"
            key={result.id}
            onClick={() => onOpen(result.anchor)}
            className="mb-1.5 block min-h-12 w-full rounded-xl border border-[var(--cortx-border)] p-2 text-left hover:bg-[var(--cortx-surface-hover)]"
          >
            <div className="flex items-center gap-2"><span className="rounded bg-[var(--cortx-surface-soft)] px-1.5 py-0.5 text-[9px] uppercase">{t(`activity.result.${result.kind}`)}</span><span className="min-w-0 flex-1 truncate text-xs font-medium">{result.title}</span></div>
            <div className="mt-1 line-clamp-2 text-[11px] leading-4 text-[var(--cortx-text-muted)]">{result.snippet}</div>
          </button>
        ))}
        {snapshot.search && snapshot.search.results.length === 0 && <Empty label={t('activity.no.authorized.results.matched.this.query')} />}
        {!snapshot.search && <Empty label={t('activity.search.across.the.current.server.profile.without.exposing.unrelated.principals')} />}
        {snapshot.search?.nextCursor && <button type="button" className={`${buttonClass} w-full`} onClick={() => void search(snapshot.search?.nextCursor)}>{t('activity.load.more')}</button>}
      </div>
      {snapshot.error && <RecoveryError error={snapshot.error.message} retry={() => void search()} />}
    </section>
  );
}
