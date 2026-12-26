import { useLocale, useTranslation } from '../locales/locale';
import { useMemo, useState } from 'react';
import type { PortableProject, PortableProjectSession } from '@cortx-ai/sdk';
import type { WebRuntimeSessionInfo, WebWorkspaceDirectoryListing } from '@cortx-ai/client';
import type { ProductNavigation } from '../app/ProductShell';
import { compactPath, sessionDisplayTitle, surface } from '../design';
import { ActivityIcon, ChevronIcon, ComposeIcon, CortxMark, CapabilitiesIcon, FolderIcon, PlusIcon, SearchIcon, SettingsIcon } from './Icons';

interface SessionSidebarProps {
  navigation: ProductNavigation;
  projects: readonly PortableProject[];
  sessionsByProject: Readonly<Record<string, readonly PortableProjectSession[]>>;
  runtimeSessions: WebRuntimeSessionInfo[];
  activeProjectId: string | null;
  activeSessionId: string | null;
  selectedWorkingDirectory: string | null;
  onCreateProject: (request: { title: string; workspacePath: string }) => void | Promise<void>;
  onCreateSession: (request: { projectId: string; title?: string }) => void | Promise<void>;
  onBrowseWorkspaceDirectories: (path?: string) => Promise<WebWorkspaceDirectoryListing>;
  onSelectProject: (projectId: string) => void | Promise<void>;
  onSelectSession: (sessionId: string) => void | Promise<void>;
  renderSessionActions: (session: PortableProjectSession) => React.ReactNode;
}

export function sessionStatusLabel(session: WebRuntimeSessionInfo | undefined): string {
  if (!session) return 'runtime unavailable';
  if (session.sessionHealth === 'durability_failed') return 'storage error';
  if (session.runPhase === 'waiting_user') return 'needs input';
  if (session.runPhase === 'waiting_approval') return 'needs approval';
  if (session.runPhase === 'aborting') return 'stopping';
  if (session.runPhase === 'interrupted') return session.resumable ? 'resumable' : 'interrupted';
  if (session.runPhase === 'running' || session.isRunning) return 'working';
  if (session.sessionHealth === 'run_failed') return 'last run failed';
  return 'ready';
}

function sessionStatusDotClass(session: WebRuntimeSessionInfo | undefined): string {
  if (!session) return 'bg-[var(--cortx-text-faint)]';
  if (session.sessionHealth === 'durability_failed' || session.sessionHealth === 'run_failed') return 'bg-[var(--cortx-status-danger)]';
  if (session.runPhase === 'waiting_user' || session.runPhase === 'waiting_approval') return 'bg-[var(--cortx-status-attention)]';
  if (session.runPhase === 'running' || session.isRunning) return 'bg-[var(--cortx-status-success)]';
  if (session.runPhase === 'interrupted') return 'bg-[var(--cortx-status-info)]';
  return 'bg-[var(--cortx-text-faint)]';
}

export function SessionSidebar(props: SessionSidebarProps) {
  const { locale } = useLocale();
  const t = useTranslation();
  const runtimeById = useMemo(() => new Map(props.runtimeSessions.map((session) => [session.id, session])), [props.runtimeSessions]);
  const activeProject = props.projects.find(project => project.projectId === props.activeProjectId && project.state === 'active');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  function toggleProject(id: string) {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  const [addingProject, setAddingProject] = useState(false);
  const [projectTitle, setProjectTitle] = useState('');
  const [projectPath, setProjectPath] = useState(props.selectedWorkingDirectory ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function createProject() {
    setBusy(true);
    setError(null);
    try {
      await props.onCreateProject({ title: projectTitle.trim() || compactPath(projectPath), workspacePath: projectPath.trim() });
      setAddingProject(false);
      setProjectTitle('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function createSession(projectId: string) {
    setBusy(true);
    setError(null);
    try {
      await props.onCreateSession({ projectId });
      setCollapsed(current => { const next = new Set(current); next.delete(projectId); return next; });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="session-rail flex h-full min-h-0 w-full flex-col bg-[var(--cortx-surface-rail)]">
      <button type="button" aria-label={t('nav.cortxHome')} onClick={props.navigation.goHome} className="rail-brand">
        <CortxMark className="h-6 w-6" />Cortx
      </button>
      <nav aria-label={t('nav.workspace')} className="px-3">
        {activeProject && <button type="button" disabled={busy} onClick={() => void createSession(activeProject.projectId)}
          className="rail-new"><ComposeIcon className="h-4 w-4" />{t('sidebar.newSession')}</button>}
        <NavButton label={t('nav.search')} icon={<SearchIcon className="h-4 w-4" />} onClick={props.navigation.openSearch} />
        <NavButton label={t('nav.inbox')} icon={<ActivityIcon className="h-4 w-4" />} onClick={props.navigation.openActivity} badge={props.navigation.attentionCount} />
        <NavButton label={t('nav.capabilities')} icon={<CapabilitiesIcon className="h-4 w-4" />} onClick={props.navigation.openCapabilities} />
      </nav>

      <div className="rail-heading flex items-center justify-between">
        {t('home.projects')}
        <button type="button" title={t('sidebar.addProject')} aria-label={t('sidebar.addProject')} onClick={() => setAddingProject(true)} className={iconButton}><PlusIcon className="h-4 w-4" /></button>
      </div>
      <div data-cortx-scroll-region className="project-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {props.projects.filter((project) => project.state !== 'trashed').sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt).map((project) => {
          const sessions = (props.sessionsByProject[project.projectId] ?? []).filter(session => session.state !== 'trashed');
          const expanded = !collapsed.has(project.projectId);
          const selected = project.projectId === props.activeProjectId;
          return (
            <section key={project.projectId} className="mb-2" data-selected={selected}>
              <div className="project-heading">
                <button type="button" className="project-fold" aria-expanded={expanded}
                  aria-label={t(expanded ? 'sidebar.collapse' : 'sidebar.expand', { project: project.title })}
                  onClick={() => toggleProject(project.projectId)}>
                  <FolderIcon className="project-folder h-4 w-4" />
                  <ChevronIcon open={expanded} className="project-chevron h-4 w-4" />
                </button>
                <button type="button" title={project.title} onClick={() => void props.onSelectProject(project.projectId)}
                  className="min-w-0 flex-1 truncate text-left text-[13px] font-medium">{project.title}</button>
                <button type="button" title={t('sidebar.newSession')} aria-label={t('sidebar.newIn', { project: project.title })} disabled={busy || project.state !== 'active'} onClick={() => void createSession(project.projectId)} className={iconButton}><PlusIcon className="h-3.5 w-3.5" /></button>
              </div>
              <div data-session-list tabIndex={-1} aria-label={t('sidebar.sessions')} hidden={!expanded}>
                {sessions.map((productSession) => {
                  const runtimeSession = runtimeById.get(productSession.sessionId);
                  const title = sessionDisplayTitle(productSession, locale);
                  const status = sessionStatusLabel(runtimeSession);
                  const active = productSession.sessionId === props.activeSessionId;
                  return (
                    <div key={productSession.sessionId} className={`group flex items-center rounded-lg ${active ? 'cortx-selected' : 'hover:bg-[var(--cortx-surface-hover)]'}`}>
                      <button type="button" title={status === 'ready' ? title : title + ' · ' + t('status.' + status)} aria-current={active ? 'page' : undefined} onClick={() => void props.onSelectSession(productSession.sessionId)} className="session-link-row">
                        <span className="truncate">{title}</span>
                        {status === 'ready' ? <span className="sr-only">{t('status.ready')}</span> : <span className="session-state">
                          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${sessionStatusDotClass(runtimeSession)}`} />
                          <span className="truncate">{t('status.' + status)}</span>
                        </span>}
                      </button>
                      {props.renderSessionActions(productSession)}
                    </div>
                  );
                })}
                {sessions.length === 0 && <button type="button" disabled={busy || project.state !== 'active'} onClick={() => void createSession(project.projectId)} className="session-link-row w-full rounded-lg text-left text-xs text-[var(--cortx-text-faint)] hover:bg-[var(--cortx-surface-hover)]">{t('sidebar.start')}</button>}
              </div>
            </section>
          );
        })}
      </div>

      <footer className="p-3">
        <NavButton label={t('nav.settings')} icon={<SettingsIcon className="h-4 w-4" />} onClick={props.navigation.openSettings} />
      </footer>
      {error && <p role="alert" className="mx-3 mb-2 rounded-lg bg-[var(--cortx-status-danger-soft)] p-2 text-[11px] text-[var(--cortx-status-danger)]">{error}</p>}

      {addingProject && <div role="dialog" aria-modal="true" aria-label={t('sidebar.addProject')} className="fixed inset-0 z-50 grid place-items-center bg-[var(--cortx-overlay-dialog)] p-4"><form onSubmit={(event) => { event.preventDefault(); void createProject(); }} className={`w-full max-w-lg rounded-2xl p-4 shadow-xl ${surface.panel}`}><h2 className="text-sm font-semibold">{t('sidebar.addTitle')}</h2><p className="mt-1 text-xs text-[var(--cortx-text-tertiary)]">{t('sidebar.projectDescription')}</p><input value={projectTitle} onChange={(event) => setProjectTitle(event.target.value)} placeholder={t('home.projectTitle')} className={inputClass} /><input required value={projectPath} onChange={(event) => setProjectPath(event.target.value)} placeholder={t('home.absolutePath')} className={inputClass} /><div className="mt-2"><button type="button" disabled={busy} onClick={() => void props.onBrowseWorkspaceDirectories(projectPath).then((listing) => setProjectPath(listing.current)).catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))} className="text-xs text-[var(--cortx-text-secondary)]">{t('sidebar.validate')}</button></div><div className="mt-4 flex justify-end gap-2"><button type="button" disabled={busy} onClick={() => setAddingProject(false)} className={secondaryButton}>{t('sidebar.cancel')}</button><button disabled={busy || !projectPath.trim()} className="min-h-9 rounded-lg cortx-action-primary px-3 text-xs">{t('sidebar.addTitle')}</button></div></form></div>}
    </aside>
  );
}

function NavButton({ label, icon, badge, onClick }: { label: string; icon: React.ReactNode; badge?: number; onClick(): void }) {
  return <button type="button" onClick={onClick} className="relative flex w-full min-h-9 items-center gap-3 rounded-lg px-2.5 text-[13px] font-medium text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-hover)] hover:text-[var(--cortx-text-primary)]">{icon}<span>{label}</span>{Boolean(badge) && <span className="ml-auto rounded-full bg-[var(--cortx-status-attention)] px-1 text-[11px] text-[var(--cortx-status-attention-contrast)]">{badge}</span>}</button>;
}

const iconButton = 'grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-hover)] disabled:opacity-35';
const secondaryButton = 'min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs';
const inputClass = 'mt-3 min-h-10 w-full rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 text-sm';
