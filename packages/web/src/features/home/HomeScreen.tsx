import type { WebRuntimeSessionInfo } from '@cortx-ai/client';
import type { PortableProject, PortableProjectSession } from '@cortx-ai/sdk';
import { MessageIcon, FolderIcon } from '../../components/Icons';
import { useState } from 'react';
import { usePanelAction } from '../orchestration/use-panel-action';
import { formatNumber, useLocale, useTranslation } from '../../locales/locale';
import { buildCanonicalSessionCollections, type CanonicalSessionRow } from './session-index';

interface HomeScreenProps {
  projects: readonly PortableProject[];
  sessionsByProject: Readonly<Record<string, readonly PortableProjectSession[]>>;
  runtimeSessions: readonly WebRuntimeSessionInfo[];
  activeSessionId: string | null;
  providerReady: boolean;
  onOpenCapabilities(): void;
  onCreateProject(input: { title: string; workspacePath: string }): void | Promise<void>;
  onCreateSession(input: { projectId: string; title?: string }): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onOpenProject(projectId: string): void;
  onOpenSession(sessionId: string): void | Promise<void>;
}

export function HomeScreen(props: HomeScreenProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const count = (value: number, singular: string, plural: string) => t(value === 1 ? singular : plural, { count: formatNumber(locale, value) });
  const collections = buildCanonicalSessionCollections(props);
  const [projectTitle, setProjectTitle] = useState('');
  const [workspacePath, setWorkspacePath] = useState('');
  const [sessionTitle, setSessionTitle] = useState('');
  const [sessionProjectId, setSessionProjectId] = useState(props.projects.find((project) => project.state === 'active')?.projectId ?? '');
  const { busy, error, run } = usePanelAction();
  const [projectState, setProjectState] = useState<PortableProject['state']>('active');
  const activeProjects = props.projects.filter(project => project.state === 'active');
  const listedProjects = props.projects.filter(project => project.state === projectState)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  const selectedProjectId = activeProjects.some(project => project.projectId === sessionProjectId)
    ? sessionProjectId : activeProjects[0]?.projectId ?? '';
  const sessionCount = collections.all.filter(row => row.productSession.state === 'active').length;
  const hasWorkspace = activeProjects.length > 0 && sessionCount > 0;

  async function createProject() {
    await run(async current => {
      await props.onCreateProject({ title: projectTitle.trim(), workspacePath: workspacePath.trim() });
      if (!current()) return;
      setProjectTitle(value => value === projectTitle ? '' : value);
      setWorkspacePath(value => value === workspacePath ? '' : value);
    });
  }

  async function createSession() {
    if (!selectedProjectId) return;
    await run(async current => {
      const created = await props.onCreateSession({ projectId: selectedProjectId, title: sessionTitle.trim() || undefined });
      if (!current()) return;
      setSessionTitle(value => value === sessionTitle ? '' : value);
      if (created) await props.onOpenSession(created.sessionId);
    });
  }

  return (
    <main data-cortx-scroll-region className="workbench-home min-h-full overflow-y-auto bg-[var(--cortx-surface-page)] px-4 py-6 sm:px-8 sm:py-8 lg:px-12">
      <div className="mx-auto max-w-6xl">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--cortx-text-primary)]">{t('nav.home')}</h1>
          <div className="rounded-full border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 py-1.5 text-xs text-[var(--cortx-text-tertiary)]">
            {count(activeProjects.length, 'home.projectCountOne', 'home.projectCountMany')} · {count(sessionCount, 'home.activeSessionsOne', 'home.activeSessionsMany')}
          </div>
        </div>

        {!hasWorkspace && (
          <section aria-labelledby="onboarding-title" className="mt-7 rounded-2xl border border-[var(--cortx-status-info-border)] bg-[var(--cortx-status-info-soft)] p-5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--cortx-status-info)]">{t('home.firstRun')}</p>
            <h2 id="onboarding-title" className="mt-1 text-lg font-semibold text-[var(--cortx-text-primary)]">{t('home.firstRunTitle')}</h2>
            <ol className="mt-4 grid gap-3 md:grid-cols-3">
              <OnboardingStep number="1" title={t('home.validate')} complete={props.providerReady} action={!props.providerReady ? <button type="button" onClick={props.onOpenCapabilities} className={primaryButton}>{t('home.openProvider')}</button> : undefined} />
              <OnboardingStep number="2" title={t('home.trust')} complete={activeProjects.length > 0} detail={t('home.trustDetail')} />
              <OnboardingStep number="3" title={t('home.firstSession')} complete={collections.all.some((row) => row.productSession.state === 'active')} detail={t('home.sessionDetail')} />
            </ol>
          </section>
        )}

        {error && <p role="alert" className="mt-5 rounded-xl border border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] px-4 py-3 text-sm text-[var(--cortx-status-danger)]">{error}</p>}

        <div className="mt-7 grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(280px,34%)]">
          <div className="min-w-0 space-y-5">
            {collections.attention.length > 0 && <SessionSection title={t('home.attention')} rows={collections.attention} onOpen={props.onOpenSession} />}
            {collections.running.length > 0 && <SessionSection title={t('home.running')} rows={collections.running} onOpen={props.onOpenSession} />}
            {collections.pinned.length > 0 && <SessionSection title={t('home.pinned')} rows={collections.pinned} onOpen={props.onOpenSession} />}
            <SessionSection title={t('home.recent')} rows={collections.recent} onOpen={props.onOpenSession} empty={t('home.emptySessions')} />
            {collections.resumable.length > 0 && <SessionSection title={t('home.resumable')} rows={collections.resumable} onOpen={props.onOpenSession} />}
            {collections.archived.length > 0 && <SessionSection title={t('home.archived')} rows={collections.archived} onOpen={props.onOpenSession} />}
            <section className="session-section">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--cortx-text-primary)]"><FolderIcon />{t('home.projects')}</h2>
                <select aria-label={t('home.projectList')} value={projectState} onChange={event => setProjectState(event.target.value as PortableProject['state'])}
                  className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-2 text-xs">
                  <option value="active">{t('home.active')}</option>
                  <option value="archived">{t('home.archived')}</option>
                  <option value="trashed">{t('home.trash')}</option>
                </select>
              </div>
              <div className="mt-3 divide-y divide-[var(--cortx-border-subtle)]">
                {listedProjects.map(project => {
                  const count = (props.sessionsByProject[project.projectId] ?? []).filter(session => session.state === 'active').length;
                  return (
                    <button key={project.projectId} type="button" onClick={() => props.onOpenProject(project.projectId)}
                      className="session-link flex min-h-12 w-full items-center gap-2 py-3 text-left">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-[var(--cortx-text-primary)]">{project.title}{project.pinned ? t('home.projectPinned') : ''}</span>
                        <span className="mt-1 block truncate font-mono text-xs text-[var(--cortx-text-tertiary)]" title={project.workspace.canonicalPath}>{project.workspace.canonicalPath}</span>
                      </span>
                      <span className="text-xs text-[var(--cortx-text-tertiary)]">{t(count === 1 ? 'home.sessionCountOne' : 'home.sessionCountMany', { count: formatNumber(locale, count) })}</span>
                    </button>
                  );
                })}
                {listedProjects.length === 0 && <p className="py-3 text-xs text-[var(--cortx-text-tertiary)]">{t('home.noProjects', { state: t(projectState === 'active' ? 'home.active' : projectState === 'archived' ? 'home.archived' : 'home.trash') })}</p>}
              </div>
            </section>
          </div>

          <aside className="home-actions space-y-5">
            {activeProjects.length > 0 && (
              <form onSubmit={(event) => { event.preventDefault(); void createSession(); }} className="rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-[var(--cortx-text-primary)]"><MessageIcon />{t('home.newSession')}</h2>
                  {hasWorkspace && !props.providerReady && <button type="button" onClick={props.onOpenCapabilities} title={t('home.providerValidation')} aria-label={t('home.openProvider')} className="text-xs font-medium text-[var(--cortx-accent)] hover:underline">{t('home.providerSetup')}</button>}
                </div>
                <select aria-label={t('home.sessionProject')} value={selectedProjectId} onChange={(event) => setSessionProjectId(event.target.value)} className={`${inputClass} mt-3`}>
                  {activeProjects.map((project) => <option key={project.projectId} value={project.projectId}>{project.title}</option>)}
                </select>
                <input aria-label={t('home.sessionTitle')} value={sessionTitle} onChange={(event) => setSessionTitle(event.target.value)} placeholder={t('home.optionalTitle')} className={`${inputClass} mt-2`} />
                <button disabled={busy || !selectedProjectId} className={`${primaryButton} mt-3 w-full`}>{t('home.startSession')}</button>
              </form>
            )}
            <details open={!activeProjects.length} className="settings-group">
              <summary>{t('home.addProject')}</summary>
              <form className="pb-4" onSubmit={(event) => { event.preventDefault(); void createProject(); }}>
                <input required aria-label={t('home.projectTitle')} value={projectTitle} onChange={(event) => setProjectTitle(event.target.value)} placeholder={t('home.projectTitle')} className={`${inputClass} mt-3`} />
                <input required aria-label={t('home.workspacePath')} value={workspacePath} onChange={(event) => setWorkspacePath(event.target.value)} placeholder={t('home.absolutePath')} className={`${inputClass} mt-2`} />
                <button disabled={busy || !projectTitle.trim() || !workspacePath.trim()} className={`${primaryButton} mt-3 w-full`}>{t('home.trustAndAdd')}</button>
              </form>
            </details>
          </aside>
        </div>
      </div>
    </main>
  );
}

function SessionSection({ title, rows, onOpen, empty }: { title: string; rows: CanonicalSessionRow[]; onOpen(sessionId: string): void | Promise<void>; empty?: string }) {
  return <section className="session-section"><h2 className="text-sm font-semibold text-[var(--cortx-text-primary)]">{title}</h2><div className="mt-3 divide-y divide-[var(--cortx-border-subtle)]">{rows.map((row) => <SessionRow key={row.productSession.sessionId} row={row} onOpen={onOpen} />)}{rows.length === 0 && <p className="py-5 text-sm text-[var(--cortx-text-tertiary)]">{empty}</p>}</div></section>;
}

function SessionRow({ row, onOpen }: { row: CanonicalSessionRow; onOpen(sessionId: string): void | Promise<void> }) {
  const t = useTranslation();
  return <button type="button" aria-current={row.selected ? 'page' : undefined} onClick={() => void onOpen(row.productSession.sessionId)} className="session-link flex min-h-15 w-full items-center gap-3 py-3 text-left"><span className="session-glyph"><MessageIcon className="h-4 w-4" /><span className={`h-2 w-2 shrink-0 rounded-full ${row.attention ? 'bg-[var(--cortx-status-attention)]' : row.running ? 'bg-[var(--cortx-status-success)]' : row.resumable ? 'bg-[var(--cortx-status-info)]' : 'bg-[var(--cortx-surface-active)]'}`} /></span><span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium text-[var(--cortx-text-primary)]">{row.productSession.title}</span><span className="mt-0.5 block truncate text-[11px] text-[var(--cortx-text-tertiary)]">{row.project.title} · {t(row.productSession.state === 'active' ? 'home.active' : row.productSession.state === 'archived' ? 'home.archived' : 'home.trash')}{row.runtimeSession ? ` · ${row.runtimeSession.model}` : ` · ${t('home.runtimeUnavailable')}`}</span></span><span className="flex shrink-0 gap-1 text-[10px] uppercase tracking-wide text-[var(--cortx-text-faint)]">{row.attention && <span>{t(`dialogs.attention.${row.attention}`)}</span>}{row.running && <span>{t('home.running')}</span>}{row.productSession.pinned && <span>{t('home.pinned')}</span>}</span></button>;
}

function OnboardingStep({ number, title, complete, detail, action }: { number: string; title: string; complete: boolean; detail?: string; action?: React.ReactNode }) {
  return <li className="rounded-xl border border-[var(--cortx-status-info-border)] bg-[var(--cortx-surface-panel)] p-3"><div className="flex items-center gap-2"><span className={`grid h-6 w-6 place-items-center rounded-full text-xs font-semibold ${complete ? 'bg-[var(--cortx-status-success-soft)] text-[var(--cortx-status-success)]' : 'bg-[var(--cortx-status-info-soft)] text-[var(--cortx-status-info)]'}`}>{complete ? '✓' : number}</span><span className="text-sm font-medium text-[var(--cortx-text-primary)]">{title}</span></div>{detail && <p className="mt-2 text-xs leading-5 text-[var(--cortx-text-tertiary)]">{detail}</p>}{action && <div className="mt-3">{action}</div>}</li>;
}

const inputClass = 'min-h-10 w-full rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 text-sm text-[var(--cortx-text)] outline-none focus:border-[var(--cortx-border-strong)]';
const primaryButton = 'cortx-compact-target min-h-10 rounded-lg cortx-action-primary px-4 text-sm font-medium disabled:opacity-40';
