import { useTranslation } from '../../locales/locale';
import type { WorkbenchController, WorkbenchControllerSnapshot } from '@cortx-ai/client';
import { useEffect, useMemo, useState } from 'react';
import { MarkdownContent } from '../../components/MarkdownContent';
import { Empty, PaneHeader, RecoveryError, inputClass } from '../files/FilesPane';

interface KnowledgePaneProps {
  controller: WorkbenchController;
  snapshot: WorkbenchControllerSnapshot;
  projectId: string;
  sessionId: string;
}

export function KnowledgePane({ controller, snapshot, projectId, sessionId }: KnowledgePaneProps) {
  const t = useTranslation();
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  // Client retains safe content and publishes the error for the recovery UI.
  const refresh = () => { void controller.readKnowledge({ projectId, sessionId }).catch(() => undefined); };
  useEffect(() => {
    setActiveId(null);
    refresh();
  }, [controller, projectId, sessionId]);
  const sections = snapshot.knowledge?.sections ?? [];
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? sections.filter((section) => `${section.title}\n${section.content}`.toLowerCase().includes(needle)) : sections;
  }, [query, sections]);
  const active = filtered.find((section) => section.id === activeId) ?? filtered[0];

  return (
    <section aria-label={t('workspace.project.knowledge')} className="flex h-full min-h-0 flex-col bg-[var(--cortx-surface-panel)]">
      <PaneHeader title={t('workspace.project.knowledge.title')} detail={t('workspace.instructions.repository.environment.commands.and.wiki')} onRefresh={refresh} />
      <div className="border-b border-[var(--cortx-border)] p-2">
        <input aria-label={t('workspace.search.project.knowledge')} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('workspace.search.knowledge')} className={`${inputClass} w-full`} />
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[118px_minmax(0,1fr)]">
        <nav aria-label={t('workspace.knowledge.sections')} className="overflow-y-auto border-r border-[var(--cortx-border)] p-2">
          {filtered.map((section) => (
            <button
              type="button"
              key={section.id}
              onClick={() => setActiveId(section.id)}
              className={`mb-1 min-h-9 w-full rounded-lg px-2 text-left text-[11px] ${active?.id === section.id ? 'bg-[var(--cortx-surface-active)]' : 'hover:bg-[var(--cortx-surface-hover)]'}`}
            >
              {section.title}
            </button>
          ))}
        </nav>
        <article className="min-h-0 overflow-y-auto p-3">
          {active ? (
            <>
              <h3 className="mb-2 text-sm font-semibold">{active.title}</h3>
              <MarkdownContent text={active.content || t('workspace.no.knowledge.found.for.this.section')} />
              {active.sourcePaths.length > 0 && <div className="mt-4 text-[10px] text-[var(--cortx-text-muted)]">{t('workspace.sources.paths', { paths: active.sourcePaths.join(', ') })}</div>}
            </>
          ) : <Empty label={t('workspace.no.knowledge.matched.this.search')} />}
        </article>
      </div>
      {snapshot.error && <RecoveryError error={snapshot.error.message} retry={refresh} />}
    </section>
  );
}
