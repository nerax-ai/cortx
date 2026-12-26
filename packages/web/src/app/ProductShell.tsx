import type { ProductController, AdminController, AdminControllerSnapshot, WebRuntimeSessionInfo, WorkbenchController } from '@cortx-ai/client';
import type { PortableProject, PortableProjectSession, PortableSearchAnchor } from '@cortx-ai/sdk';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIcon, CapabilitiesIcon, CortxMark, SearchIcon, SettingsIcon } from '../components/Icons';
import { HomeScreen } from '../features/home/HomeScreen';
import { buildCanonicalSessionCollections } from '../features/home/session-index';
import { adminFirstRun, adminProviderReady, scopeForSelection } from '../features/settings/admin-surface-state';
import { GlobalDiscovery, searchAnchorDestination } from './GlobalDiscovery';
import { appRouteHash, parseAppRoute, writeAppRoute, type AppRoute } from './routes';
import { switchBrowserServerProfile } from '../startup';
import { ThemePreferenceControl, useThemePreference, type ResolvedTheme, type ThemePreference } from '../design-system/theme';
import { SurfaceState } from '../design-system/SurfaceState';
import { SessionLifecycleActions } from '../features/sessions/SessionLifecycleActions';
import { AdminDiagnostics } from '../features/settings/AdminDiagnostics';
import { ProjectLifecycleActions } from '../features/projects/ProjectLifecycleActions';
import { ExtensionSettings } from '../workbench/extension-host';
import { LanguagePreferenceControl, formatNumber, translate, useLocale, useTranslation } from '../locales/locale';

const ProviderOnboarding = lazy(() => import('../features/capabilities/ProviderOnboarding').then((module) => ({ default: module.ProviderOnboarding })));
const CapabilityCenter = lazy(() => import('../features/capabilities/CapabilityCenter').then((module) => ({ default: module.CapabilityCenter })));
const SettingsCenter = lazy(() => import('../features/settings/SettingsCenter').then((module) => ({ default: module.SettingsCenter })));

export interface ProductShellProps {
  projectController: ProductController;
  projects: readonly PortableProject[];
  sessionsByProject: Readonly<Record<string, readonly PortableProjectSession[]>>;
  runtimeSessions: readonly WebRuntimeSessionInfo[];
  activeProjectId: string | null;
  activeSessionId: string | null;
  adminController: AdminController;
  adminSnapshot: AdminControllerSnapshot;
  agentPluginManager?: React.ReactNode;
  workbenchController: WorkbenchController;
  renderWorkbench(navigation: ProductNavigation, renderSessionActions: (session: PortableProjectSession) => React.ReactNode): React.ReactNode;
  onCreateProject(input: { title: string; workspacePath: string }): void | Promise<void>;
  onCreateSession(input: { projectId: string; title?: string }): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onRenameSession(session: PortableProjectSession, title: string): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onSetSessionPinned(session: PortableProjectSession, pinned: boolean): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onDuplicateSession(session: PortableProjectSession, title: string): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  loadForks?(sessionId: string): Promise<import('@cortx-ai/client').ForkPreview[]>;
  onForkSession(session: PortableProjectSession, title: string, point?: import('@cortx-ai/client').ForkPoint): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onArchiveSession(session: PortableProjectSession): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onRestoreSession(session: PortableProjectSession): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onTrashSession(session: PortableProjectSession, processPolicy: 'cancel' | 'detach'): PortableProjectSession | void | Promise<PortableProjectSession | void>;
  onDeleteSession(session: PortableProjectSession): void | Promise<void>;
  onExportSession(session: PortableProjectSession): void | Promise<void>;
  onSelectProject(projectId: string): void | Promise<void>;
  onSelectSession(sessionId: string): void | Promise<void>;
}

export interface ProductNavigation {
  attentionCount: number;
  goHome(): void;
  openSearch(): void;
  openActivity(): void;
  openCapabilities(): void;
  openSettings(): void;
  openProject(projectId: string): void;
  openSession(sessionId: string): void;
}

export function ProductShell(props: ProductShellProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [route, setRoute] = useState<AppRoute>(() => typeof window === 'undefined' ? { kind: 'home' } : parseAppRoute(window.location.hash));
  const [discovery, setDiscovery] = useState<'search' | 'palette' | 'activity' | 'shortcuts' | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const discoveryOpenerRef = useRef<HTMLElement | null>(null);
  const discoveryWasOpen = useRef(false);
  const setupOffered = useRef(false);
  const collections = useMemo(() => buildCanonicalSessionCollections(props), [props.projects, props.sessionsByProject, props.runtimeSessions, props.activeSessionId]);
  const activeProject = props.projects.find((project) => project.projectId === (route.kind === 'project' ? route.projectId : props.activeProjectId));
  const providerReady = adminProviderReady(props.adminSnapshot);
  const theme = useThemePreference(props.adminSnapshot.profile?.profileId);
  const routeIdentity = route.kind === 'session'
    ? `session:${route.sessionId}`
    : route.kind === 'project'
      ? `project:${route.projectId}`
      : route.kind;

  useEffect(() => {
    function syncRoute() { setRoute(parseAppRoute(window.location.hash)); }
    window.addEventListener('hashchange', syncRoute);
    window.addEventListener('popstate', syncRoute);
    return () => { window.removeEventListener('hashchange', syncRoute); window.removeEventListener('popstate', syncRoute); };
  }, []);

  useEffect(() => {
    const selection = selectionForRoute(route, props.activeProjectId, props.activeSessionId);
    if (selection?.kind === 'session') void Promise.resolve(props.onSelectSession(selection.id)).catch(() => undefined);
    else if (selection?.kind === 'project') void Promise.resolve(props.onSelectProject(selection.id)).catch(() => undefined);
    // A route change selects a Session. A Session created/removed by an action
    // must not be immediately undone by reapplying the previous route.
  }, [routeIdentity]);

  useEffect(() => {
    if (typeof window === 'undefined' || window.location.hash || !props.activeSessionId) return;
    const restored = { kind: 'session', sessionId: props.activeSessionId } as const;
    writeAppRoute(restored);
    setRoute(restored);
  }, [props.activeSessionId]);

  useEffect(() => { setAnnouncement(translate(locale, `product.opened.${route.kind}`)); }, [route, locale]);
  useEffect(() => {
    if (!setupOffered.current && adminFirstRun(props.adminSnapshot)) {
      setupOffered.current = true;
      navigate({ kind: 'capabilities' });
    }
  }, [props.adminSnapshot]);
  useEffect(() => {
    if (discoveryWasOpen.current && !discovery) requestAnimationFrame(() => discoveryOpenerRef.current?.focus());
    discoveryWasOpen.current = Boolean(discovery);
  }, [discovery]);

  function openDiscovery(mode: 'search' | 'palette' | 'activity' | 'shortcuts') {
    discoveryOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDiscovery(mode);
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && discovery) { event.preventDefault(); setDiscovery(null); return; }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); openDiscovery('palette'); return; }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'f') { event.preventDefault(); openDiscovery('search'); return; }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'a') { event.preventDefault(); openDiscovery('activity'); return; }
      if (event.key === '?' && !isTypingTarget(event.target)) { event.preventDefault(); openDiscovery('shortcuts'); }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [discovery]);

  function navigate(next: AppRoute) {
    writeAppRoute(next);
    setRoute(next);
  }

  async function openWorkbenchArea(area: string) {
    let sessionId = props.activeSessionId;
    if (!sessionId) {
      const target = collections.recent.find((row) => row.project.projectId === props.activeProjectId)
        ?? collections.recent[0]
        ?? collections.all.find((row) => row.productSession.state === 'active');
      if (!target) return;
      await props.onSelectSession(target.productSession.sessionId);
      sessionId = target.productSession.sessionId;
    }
    const next = { kind: 'session', sessionId } as const;
    writeAppRoute(next);
    setRoute(next);
    window.dispatchEvent(new CustomEvent('cortx:open-workbench', { detail: { area } }));
  }

  async function openSearchAnchor(anchor: PortableSearchAnchor) {
    const destination = searchAnchorDestination(anchor);
    let next = destination.route;
    if (next.kind === 'project') await props.onSelectProject(next.projectId);
    if (destination.area && next.kind === 'project') {
      const projectId = next.projectId;
      const target = collections.recent.find((row) => row.project.projectId === projectId)
        ?? collections.all.find((row) => row.project.projectId === projectId && row.productSession.state === 'active');
      if (target) next = { kind: 'session', sessionId: target.productSession.sessionId };
    }
    if (next.kind === 'session') await props.onSelectSession(next.sessionId);
    writeAppRoute(next);
    setRoute(next);
    if (destination.activitySequence !== undefined) setLocationSearchParam('activity', String(destination.activitySequence));
    if (destination.area || destination.activitySequence !== undefined) {
      window.dispatchEvent(new CustomEvent('cortx:open-workbench', { detail: { area: destination.area, anchor } }));
    }
  }

  const navigation: ProductNavigation = {
    attentionCount: collections.attention.length,
    goHome: () => { void navigate({ kind: 'home' }); },
    openSearch: () => openDiscovery('search'),
    openActivity: () => openDiscovery('activity'),
    openCapabilities: () => { void navigate({ kind: 'capabilities' }); },
    openSettings: () => { void navigate({ kind: 'settings' }); },
    openProject: (projectId) => { void navigate({ kind: 'project', projectId }); },
    openSession: (sessionId) => { void navigate({ kind: 'session', sessionId }); },
  };

  const renderSessionActions = (session: PortableProjectSession) => <SessionLifecycleActions
    key={session.sessionId} session={session}
    onRename={props.onRenameSession} onSetPinned={props.onSetSessionPinned}
    onDuplicate={async (source, title) => { const copy = await props.onDuplicateSession(source, title); if (copy) navigate({ kind: 'session', sessionId: copy.sessionId }); return copy; }}
    loadForks={props.loadForks}
    onFork={async (source, title, point) => { const copy = await props.onForkSession(source, title, point); if (copy) navigate({ kind: 'session', sessionId: copy.sessionId }); return copy; }}
    onArchive={props.onArchiveSession} onRestore={props.onRestoreSession}
    onTrash={props.onTrashSession} onDelete={props.onDeleteSession} onExport={props.onExportSession}
    loadArtifacts={async (sessionId) => (await props.workbenchController.listArtifacts({ sessionId })).map(({ artifactId, name }) => ({ artifactId, name }))}
  />;

  return (
    <div role="application" aria-label={t('product.workbench')} className="flex h-screen min-h-0 max-w-full flex-col overflow-hidden bg-[var(--cortx-surface-page)] text-[var(--cortx-text)]">
      {route.kind !== 'session' && <ProductToolbar route={route} activeSessionId={props.activeSessionId} navigation={navigation} />}
      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        <section hidden={route.kind !== 'session'} aria-hidden={route.kind !== 'session'} className="h-full min-h-0">{props.renderWorkbench(navigation, renderSessionActions)}</section>
        {route.kind === 'home' && <HomeScreen projects={props.projects} sessionsByProject={props.sessionsByProject} runtimeSessions={props.runtimeSessions} activeSessionId={props.activeSessionId} providerReady={providerReady} onOpenCapabilities={() => void navigate({ kind: 'capabilities' })} onCreateProject={props.onCreateProject} onCreateSession={props.onCreateSession} onOpenProject={(projectId) => void navigate({ kind: 'project', projectId })} onOpenSession={(sessionId) => navigate({ kind: 'session', sessionId })} />}
        {route.kind === 'project' && <ProjectScreen controller={props.projectController} key={activeProject?.projectId} project={activeProject} sessions={(activeProject && props.sessionsByProject[activeProject.projectId]) ?? []} renderSessionActions={renderSessionActions} onOpenSession={(sessionId) => navigate({ kind: 'session', sessionId })} onCreateSession={props.onCreateSession} onOpenArea={(area) => void openWorkbenchArea(area)} />}
        {route.kind === 'capabilities' && <CapabilityRoute controller={props.adminController} snapshot={props.adminSnapshot} agentPluginManager={props.agentPluginManager} />}
        {route.kind === 'settings' && <SettingsRoute controller={props.adminController} snapshot={props.adminSnapshot} projectId={props.activeProjectId} sessionId={props.activeSessionId} themePreference={theme.preference} resolvedTheme={theme.resolved} onThemeChange={theme.setPreference} />}
      </div>
      <GlobalDiscovery mode={discovery} projects={props.projects} sessionsByProject={props.sessionsByProject} runtimeSessions={props.runtimeSessions} activeSessionId={props.activeSessionId} controller={props.workbenchController} onClose={() => setDiscovery(null)} onNavigate={(next) => void navigate(next)} onOpenWorkbenchArea={(area) => void openWorkbenchArea(area)} onOpenSearchAnchor={(anchor) => openSearchAnchor(anchor)} />
      <div role="status" aria-live="polite" className="sr-only">{announcement}</div>
    </div>
  );
}

function ProductToolbar({ route, activeSessionId, navigation }: { route: AppRoute; activeSessionId: string | null; navigation: ProductNavigation }) {
  const t = useTranslation();
  const navButton = 'cortx-compact-target rounded-lg px-2.5 py-1.5 text-xs text-[var(--cortx-text-secondary)] hover:bg-[var(--cortx-surface-hover)]';
  return (
    <header className="product-toolbar flex min-h-13 shrink-0 flex-wrap items-center border-b border-[var(--cortx-border)]">
      <button type="button" aria-label={t('nav.cortxHome')} onClick={navigation.goHome} className="cortx-compact-target grid h-8 w-8 shrink-0 place-items-center rounded-lg cortx-brand">
        <CortxMark className="h-6 w-6" />
      </button>
      <span className="mr-2 hidden text-base font-semibold tracking-tight sm:inline">Cortx</span>
      <button type="button" onClick={navigation.goHome} aria-current={route.kind === 'home' ? 'page' : undefined} className={navButton}>{t('nav.home')}</button>
      {activeSessionId && <button type="button" onClick={() => navigation.openSession(activeSessionId)} className={navButton}>{t('nav.back')}</button>}
      <nav aria-label={t('nav.workspace')} className="ml-auto flex flex-wrap items-center justify-between sm:gap-1">
        <button type="button" onClick={navigation.openSearch} className={navButton}><SearchIcon />{t('nav.search')}</button>
        <button type="button" onClick={navigation.openActivity} className={navButton}>
          <ActivityIcon />{t('nav.inbox')}
          {navigation.attentionCount > 0 && <span className="rounded-full bg-[var(--cortx-status-attention-soft)] px-1.5 py-0.5 text-[9px] text-[var(--cortx-status-attention)]">{navigation.attentionCount}</span>}
        </button>
        <button type="button" onClick={navigation.openCapabilities} aria-current={route.kind === 'capabilities' ? 'page' : undefined} className={navButton}>
          <CapabilitiesIcon />{t('nav.capabilities')}
        </button>
        <button type="button" onClick={navigation.openSettings} aria-current={route.kind === 'settings' ? 'page' : undefined} className={navButton}>
          <SettingsIcon />{t('nav.settings')}
        </button>
      </nav>
    </header>
  );
}

function ProjectScreen({ controller, project, sessions, renderSessionActions, onOpenSession, onCreateSession, onOpenArea }: {
  controller: ProductController;
  project?: PortableProject;
  sessions: readonly PortableProjectSession[];
  renderSessionActions(session: PortableProjectSession): React.ReactNode;
  onOpenSession(sessionId: string): void | Promise<void>;
  onCreateSession: ProductShellProps['onCreateSession'];
  onOpenArea(area: string): void;
}) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const pendingCreate = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function createSession() {
    if (!project || pendingCreate.current) return;
    pendingCreate.current = true;
    setCreating(true);
    setCreateError(undefined);
    try {
      const created = await onCreateSession({ projectId: project.projectId, title: title.trim() || undefined });
      if (!mounted.current) return;
      setTitle('');
      if (created) await onOpenSession(created.sessionId);
    } catch (error) {
      if (mounted.current) setCreateError(error instanceof Error ? error.message : String(error));
    } finally {
      pendingCreate.current = false;
      if (mounted.current) setCreating(false);
    }
  }
  if (!project) return <RouteEmpty title={t('product.projectUnavailable')} detail={t('product.projectUnavailableDetail')} />;
  return <main className="h-full overflow-y-auto bg-[var(--cortx-surface-main)] p-6 sm:p-9"><div className="mx-auto max-w-5xl"><p className="text-xs uppercase tracking-[0.16em] text-[var(--cortx-text-faint)]">{t('product.project')}</p><div className="mt-2 flex flex-wrap items-center justify-between gap-3"><h1 className="text-3xl font-semibold">{project.title}</h1><ProjectLifecycleActions project={project} controller={controller}/></div><p role="status" className="mt-2 text-xs text-[var(--cortx-text-muted)]">{t('product.projectState', { state: productStateLabel(project.state, locale) })}</p>{project.pinned && <p className="mt-1 text-xs text-[var(--cortx-text-muted)]">{t('product.pinnedProject')}</p>}<p className="mt-2 font-mono text-xs text-[var(--cortx-text-tertiary)]">{project.workspace.canonicalPath}</p><section className="mt-7 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{(['knowledge', 'templates', 'workflows', 'automations'] as const).map((area) => <button key={area} type="button" onClick={() => onOpenArea(area)} className="rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4 text-left shadow-sm hover:bg-[var(--cortx-surface-soft)]"><span className="text-sm font-semibold">{t(`product.${area}`)}</span><span className="mt-1 block text-xs text-[var(--cortx-text-tertiary)]">{t('product.openArea', { label: t(`product.${area}`) })}</span></button>)}</section><div className="mt-7 grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]"><section className="rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4"><div className="flex items-center justify-between gap-3"><h2 className="text-sm font-semibold">{t('product.sessions')}</h2><span className="text-[11px] text-[var(--cortx-text-faint)]">{t('product.total', { count: formatNumber(locale, sessions.length) })}</span></div><div data-session-list tabIndex={-1} aria-label={t('product.sessions')} className="mt-3 divide-y divide-[var(--cortx-border-subtle)]">{sessions.map((session) => <article key={session.sessionId} className="flex min-h-14 items-center gap-3 py-3"><button type="button" onClick={() => onOpenSession(session.sessionId)} className="min-w-0 flex-1 text-left hover:text-[var(--cortx-text-primary)]"><span className="block truncate text-sm font-medium">{session.title}</span><span className="text-xs text-[var(--cortx-text-tertiary)]">{productStateLabel(session.state, locale)}{session.pinned ? t('product.pinned') : ''}</span></button>{renderSessionActions(session)}</article>)}</div></section><form onSubmit={(event) => { event.preventDefault(); void createSession(); }} className="h-fit rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4"><h2 className="text-sm font-semibold">{t('product.newSession')}</h2><input disabled={creating} value={title} onChange={(event) => setTitle(event.target.value)} placeholder={t('product.optionalTitle')} className="mt-3 min-h-10 w-full rounded-lg border border-[var(--cortx-border-strong)] px-3 text-sm" /><button disabled={creating || project.state !== 'active'} className="mt-3 min-h-10 w-full rounded-lg cortx-action-primary px-3 text-sm font-medium disabled:opacity-40">{t('product.createOpen')}</button>{createError && <p role="alert" className="mt-2 text-xs text-[var(--cortx-status-danger)]">{createError}</p>}</form></div></div></main>;
}

function CapabilityRoute({ controller, snapshot, agentPluginManager }: { controller: AdminController; snapshot: AdminControllerSnapshot; agentPluginManager?: React.ReactNode }) {
  const t = useTranslation();
  useEffect(() => { void controller.start({ type: 'global' }).catch(() => undefined); }, [controller]);
  const setup = adminFirstRun(snapshot);
  return <RoutePage title={t('product.capabilities')} detail={snapshot.profile?.canonicalOrigin}>
    {snapshot.phase === 'loading' && <RouteStatus>{t('product.loadingCapabilities')}</RouteStatus>}
    {snapshot.error && <p role="alert">{snapshot.error.message}</p>}
    {(setup || !snapshot.inventory) && <button type="button" onClick={() => void controller.refresh().catch(() => undefined)} className="my-3 min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs">{t('settings.refresh')}</button>}
    <Suspense fallback={<SurfaceState state="loading" title={t('product.loadingCapabilityWorkspace')} />}>
      <fieldset className="min-w-0" disabled={snapshot.phase === 'loading'}>
        {setup && <ProviderOnboarding key={snapshot.profile?.profileId} controller={controller} />}
        {!setup && snapshot.inventory && <CapabilityCenter agentPluginManager={agentPluginManager} key={JSON.stringify([snapshot.profile, snapshot.scope])} controller={controller} inventory={snapshot.inventory} />}
      </fieldset>
    </Suspense>
    {(setup || (!snapshot.inventory && snapshot.error)) && agentPluginManager &&
      <details className="settings-group mt-4"><summary>{t('product.agentPlugins')}</summary>{agentPluginManager}</details>}
  </RoutePage>;
}

function SettingsRoute({ controller, snapshot, projectId, sessionId, themePreference, resolvedTheme, onThemeChange }: { controller: AdminController; snapshot: AdminControllerSnapshot; projectId: string | null; sessionId: string | null; themePreference: ThemePreference; resolvedTheme: ResolvedTheme; onThemeChange(value: ThemePreference): void }) {
  const t = useTranslation();
  const [profileUrl, setProfileUrl] = useState(snapshot.profile?.canonicalOrigin ?? '');
  const [profileError, setProfileError] = useState<string | null>(null);
  const scope = scopeForSelection(projectId, sessionId);
  useEffect(() => { if (snapshot.phase !== 'closed') void controller.start(scope).catch(() => undefined); }, [controller, scope.type, projectId, sessionId]);
  const selectScope = (next: typeof scope) => { void controller.start(next).catch(() => undefined); };
  return <RoutePage title={t('nav.settings')}>
    <div className="mb-4"><LanguagePreferenceControl /></div>
    <div className="mb-4"><ThemePreferenceControl preference={themePreference} resolved={resolvedTheme} onChange={onThemeChange} /></div>
    <details className="settings-group">
      <summary>{t('settings.server')} <span>{snapshot.profile?.canonicalOrigin}</span></summary>
      <form onSubmit={(event) => { event.preventDefault(); setProfileError(null); try { switchBrowserServerProfile(profileUrl); } catch (reason) { setProfileError(reason instanceof Error ? reason.message : String(reason)); } }} className="pb-4">
        <p className="mt-1 text-xs text-[var(--cortx-text-muted)]">{t('settings.signIn')}</p>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row"><input type="url" required aria-label={t('settings.url')} value={profileUrl} onChange={(event) => setProfileUrl(event.target.value)} className="min-h-9 min-w-0 flex-1 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 text-xs" /><button className="cortx-compact-target min-h-9 rounded-lg cortx-action-primary px-3 text-xs font-medium">{t('settings.switch')}</button></div>
        {profileError && <p role="alert" className="mt-2 text-xs text-[var(--cortx-status-danger)]">{profileError}</p>}
      </form>
    </details>
    {snapshot.error && <p role="alert">{snapshot.error.message}</p>}
    <details className="settings-group">
      <summary>{t('settings.advanced')} <span>{t('settings.overrides')}</span></summary>
      <div className="mb-4 flex flex-wrap gap-2">
        <button type="button" aria-pressed={snapshot.scope.type === 'global'} onClick={() => selectScope({ type: 'global' })} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs">{t('settings.global')}</button>
        <button type="button" aria-pressed={snapshot.scope.type === 'project'} disabled={!projectId} onClick={() => projectId && selectScope({ type: 'project', projectId })} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs disabled:opacity-40">{t('settings.project')}</button>
        <button type="button" aria-pressed={snapshot.scope.type === 'session'} disabled={!projectId || !sessionId} onClick={() => projectId && sessionId && selectScope({ type: 'session', projectId, sessionId })} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs disabled:opacity-40">{t('settings.session')}</button>
        <button type="button" onClick={() => void controller.refresh().catch(() => undefined)} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs">{t('settings.refresh')}</button>
      </div>
      {snapshot.phase === 'loading' && <RouteStatus>{t('settings.loading')}</RouteStatus>}
      <Suspense fallback={<SurfaceState state="loading" title={t('settings.loading')} />}>
        <fieldset className="min-w-0" disabled={snapshot.phase === 'loading'}>
          {snapshot.inventory && <SettingsCenter key={JSON.stringify([snapshot.profile, snapshot.scope])} controller={controller} inventory={snapshot.inventory} scope={snapshot.scope} />}
        </fieldset>
      </Suspense>
    </details>
    {snapshot.diagnostics && <div className="mt-4"><AdminDiagnostics diagnostics={snapshot.diagnostics} /></div>}
    <ExtensionSettings />
  </RoutePage>;
}

function RoutePage({ title, detail, children }: { title: string; detail?: string; children: React.ReactNode }) { return <main className="route-page h-full overflow-y-auto bg-[var(--cortx-surface-main)] p-4 sm:p-7"><div className="mx-auto max-w-6xl"><header className="mb-5"><h1 className="text-2xl font-semibold">{title}</h1>{detail && <p className="mt-1 break-all text-xs text-[var(--cortx-text-tertiary)]">{detail}</p>}</header>{children}</div></main>; }
function RouteStatus({ children }: { children: React.ReactNode }) { return <p role="status" className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-5 text-sm text-[var(--cortx-text-tertiary)]">{children}</p>; }
function RouteEmpty({ title, detail }: { title: string; detail: string }) { const t = useTranslation(); return <main className="grid h-full place-items-center bg-[var(--cortx-surface-main)] p-6"><div className="max-w-md text-center"><h1 className="text-xl font-semibold">{title}</h1><p className="mt-2 text-sm text-[var(--cortx-text-tertiary)]">{detail}</p><a href={appRouteHash({ kind: 'home' })} className="mt-4 inline-block rounded-lg cortx-action-primary px-4 py-2 text-sm">{t('product.returnHome')}</a></div></main>; }
function isTypingTarget(target: EventTarget | null): boolean { return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || (target instanceof HTMLElement && target.isContentEditable); }
function setLocationSearchParam(key: string, value: string): void { const url = new URL(window.location.href); url.searchParams.set(key, value); window.history.replaceState(window.history.state, '', url); }
export function selectionForRoute(route: AppRoute, activeProjectId: string | null, activeSessionId: string | null): { kind: 'project' | 'session'; id: string } | null {
  if (route.kind === 'session' && route.sessionId !== activeSessionId) return { kind: 'session', id: route.sessionId };
  if (route.kind === 'project' && route.projectId !== activeProjectId) return { kind: 'project', id: route.projectId };
  return null;
}
function productStateLabel(state: string, locale: string): string {
  return ['active', 'archived', 'trashed', 'deleted'].includes(state) ? translate(locale, `product.state.${state}`) : state;
}
