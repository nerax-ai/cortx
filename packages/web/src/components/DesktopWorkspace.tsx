import { useLocale, useTranslation } from '../locales/locale';
import type { AgentState } from '@cortx-ai/client';
import type { PortableProject, PortableProjectSession, PortableSearchAnchor } from '@cortx-ai/sdk';
import type { AgentsController, AgentsControllerSnapshot, ChangesController, ChangesControllerSnapshot, OperationsController, OperationsControllerSnapshot, OrchestrationController, OrchestrationControllerSnapshot, WorkbenchController, WorkbenchControllerSnapshot } from '@cortx-ai/client';
import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ExtensionContent, ExtensionCommands, useWebExtensions } from '../workbench/extension-host';
import type { QueuedPrompt } from './PromptInput';
import type { ContextUsageSummary } from '../context-usage';
import type {
  WebAgentInfo,
  WebApprovalMode,
  WebEventConnectionState,
  WebEventHistoryState,
  WebModelInfo,
  WebRuntimeSessionInfo,
  WebSkillInfo,
  WebAgentPluginInfo,
  WebToolProfileInfo,
  WebWorkspaceDirectoryListing,
  WebWorkspaceToolMode,
} from '@cortx-ai/client';
import { sessionDisplayTitle, surface } from '../design';
import { ChatView } from './ChatView';
import { InspectorPanel, type WorkspacePanelTab } from './InspectorPanel';
import { SessionSidebar } from './SessionSidebar';
import { ContextLogPanel } from './ContextLogPanel';
import { WorkspaceHeader } from './WorkspaceHeader';
import { createDefaultWorkbenchRegistry, type WorkbenchContribution } from '../workbench/contribution-registry';
import { ResponsiveWorkbenchFrame } from '../design-system/ResponsiveWorkbenchFrame';
import { ContributionBoundary } from '../design-system/ContributionBoundary';
import { SurfaceState } from '../design-system/SurfaceState';
import { OrchestrationHub, SessionOrchestrationSummary } from '../features/orchestration/OrchestrationHub';
import { ChildAgentsHub, SessionChildActivitySummary } from '../features/agents/ChildAgentsHub';
import type { ComposerAttachment } from '../features/composer/attachments';
import { browserSessionUiStateStore } from '../features/conversation/session-ui-state';
import { uploadComposerAttachment as uploadAttachment } from '../features/composer/attachment-upload';
import type { ProductNavigation } from '../app/ProductShell';

const WorkspaceResourcePane = lazy(() => import('../features/workbench/WorkspaceResourcePane').then((module) => ({ default: module.WorkspaceResourcePane })));

interface DesktopWorkspaceProps {
  onEditFile?: (target: { projectId: string; sessionId: string; path: string }) => void;
  navigation: ProductNavigation;
  projects: readonly PortableProject[];
  sessionsByProject: Readonly<Record<string, readonly PortableProjectSession[]>>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  workbenchController?: WorkbenchController;
  workbenchSnapshot?: WorkbenchControllerSnapshot;
  changesController?: ChangesController;
  changesSnapshot?: ChangesControllerSnapshot;
  operationsController?: OperationsController;
  operationsSnapshot?: OperationsControllerSnapshot;
  orchestrationController?: OrchestrationController;
  orchestrationSnapshot?: OrchestrationControllerSnapshot;
  agentsController?: AgentsController;
  agentsSnapshot?: AgentsControllerSnapshot;
  draft: string;
  state: AgentState;
  session: WebRuntimeSessionInfo | null;
  sessions: WebRuntimeSessionInfo[];
  agents: WebAgentInfo[];
  models: WebModelInfo[];
  sessionSkills: WebSkillInfo[];
  toolProfiles?: WebToolProfileInfo[];
  queuedPrompts: QueuedPrompt[];
  plugins: WebAgentPluginInfo[];
  selectedAgentPluginIds: string[];
  selectedWorkingDirectory: string | null;
  toolMode: WebWorkspaceToolMode;
  approvalMode: WebApprovalMode;
  eventConnection: WebEventConnectionState;
  eventHistory: WebEventHistoryState;
  errorNotice?: string | null;
  onDismissError?: () => void;
  onRetryError?: () => void;
  onSend: (message: string) => void | Promise<void>;
  onAbort: () => void;
  onResume: () => void;
  readContext?: import('@cortx-ai/client').ChangeReader;
  onAbandon?: (runId: number) => void;
  onSteerQueuedPrompt: (id: string) => void;
  onDeleteQueuedPrompt: (id: string) => void | Promise<boolean>;
  onRecoverEventStream: () => void | Promise<void>;
  onLoadOlderHistory: () => void | Promise<void>;
  onDraftChange: (draft: string) => void;
  onCreateProject: (request: { title: string; workspacePath: string }) => void | Promise<void>;
  onBrowseWorkspaceDirectories: (path?: string) => Promise<WebWorkspaceDirectoryListing>;
  onLaunchAgent: (agent: WebAgentInfo, prompt: string) => void | Promise<void>;
  onAgentPluginSelectionChange: (ids: string[]) => void;
  onCreateSession: (request: { projectId: string; title?: string }) => PortableProjectSession | void | Promise<PortableProjectSession | void>;
  renderSessionActions: (session: PortableProjectSession) => React.ReactNode;
  onModelChange: (model: string) => void;
  onReasoningEffortChange: (effort: string | null) => void;
  onToolModeChange: (mode: WebWorkspaceToolMode) => void;
  onApprovalModeChange: (mode: WebApprovalMode) => void;
}

export function contextUsageForSession(
  state: AgentState,
  session: WebRuntimeSessionInfo | null,
): ContextUsageSummary | undefined {
  const context = state.contextUsage ?? session?.contextUsage ?? session?.usage?.context;
  if (context) {
    const windowTokens = context.windowTokens ?? session?.contextWindowTokens;
    return {
      ...context,
      windowTokens,
      windowSource: context.windowSource ?? session?.contextWindowSource,
      model: context.model ?? session?.model,
      percentUsed: context.percentUsed ??
        (context.usedTokens !== undefined && windowTokens !== undefined && windowTokens > 0
          ? (context.usedTokens / windowTokens) * 100
          : undefined),
    };
  }
  if (!session) return undefined;
  return {
    windowTokens: session.contextWindowTokens,
    windowSource: session.contextWindowSource,
    model: session.model,
    breakdown: [],
  };
}

export function DesktopWorkspace({
  navigation,
  projects,
  sessionsByProject,
  activeProjectId,
  activeSessionId,
  workbenchController,
  workbenchSnapshot,
  changesController,
  changesSnapshot,
  operationsController,
  operationsSnapshot,
  orchestrationController,
  orchestrationSnapshot,
  agentsController,
  agentsSnapshot,
  draft,
  state,
  session,
  sessions,
  agents,
  models,
  sessionSkills,
  toolProfiles = [],
  queuedPrompts,
  plugins,
  selectedAgentPluginIds,
  selectedWorkingDirectory,
  toolMode,
  approvalMode,
  eventConnection,
  eventHistory,
  errorNotice,
  onDismissError,
  onRetryError,
  onSend,
  onAbort,
  onResume,
  onAbandon,
  readContext,
  onSteerQueuedPrompt,
  onDeleteQueuedPrompt,
  onRecoverEventStream,
  onLoadOlderHistory,
  onDraftChange,
  onEditFile,
  onCreateProject,
  onBrowseWorkspaceDirectories,
  onLaunchAgent,
  onAgentPluginSelectionChange,
  onCreateSession,
  renderSessionActions,
  onModelChange,
  onReasoningEffortChange,
  onToolModeChange,
  onApprovalModeChange,
}: DesktopWorkspaceProps) {
  const { locale } = useLocale();
  const t = useTranslation();
  const contextUsage = contextUsageForSession(state, session);
  const activeProductSession = activeSessionId
    ? Object.values(sessionsByProject).flatMap((projectSessions) => projectSessions).find((productSession) => productSession.sessionId === activeSessionId)
    : undefined;
  const [registry] = useState(createDefaultWorkbenchRegistry);
  const [sessionUiStore] = useState(browserSessionUiStateStore);
  const builtins = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const extensions = useWebExtensions();
  const contributions = useMemo(() => [...builtins, ...extensions.snapshot.items.filter(item => item.item.kind === 'view' || item.item.kind === 'panel').map(item => ({
    id: `extension:${item.key}`, area: 'side-pane' as const, label: item.item.title, order: item.item.order ?? 200, content: { kind: 'extension' as const, key: item.key },
  }))].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)), [builtins, extensions.snapshot.items]);
  const [railOpen, setRailOpen] = useState(false);
  const [workspacePanelOpen, setWorkspacePanelOpen] = useState(false);
  const [workspacePanelTab, setWorkspacePanelTab] = useState<WorkspacePanelTab>('activity');
  const [orchestrationOpen, setOrchestrationOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [orchestrationTab, setOrchestrationTab] = useState<'planning' | 'templates' | 'workflows' | 'automations'>('planning');
  const activeContribution = contributions.find((contribution) => contribution.id === workspacePanelTab) ?? contributions[0];

  useEffect(() => {
    if (!activeSessionId) return;
    const saved = sessionUiStore.read(activeSessionId);
    if (saved.activePane && contributions.some((contribution) => contribution.id === saved.activePane)) {
      setWorkspacePanelTab(saved.activePane as WorkspacePanelTab);
    }
  }, [activeSessionId, contributions, sessionUiStore]);

  useEffect(() => {
    let current = true;
    let navigation = 0;
    async function openRequestedArea(event: Event) {
      const request = ++navigation;
      const detail = (event as CustomEvent<{ area?: string; anchor?: PortableSearchAnchor }>).detail;
      const anchor = detail?.anchor;
      if (anchor?.kind === 'file' && workbenchController) {
        const sessionId = anchor.sessionId ?? activeSessionId;
        if (!sessionId) return;
        const path = anchor.path.split('/').slice(0, -1).join('/');
        await workbenchController.listFiles({ projectId: anchor.projectId, sessionId, path, selectedPath: anchor.path });
        if (!current || request !== navigation) return;
        await workbenchController.previewFile({ projectId: anchor.projectId, sessionId, path: anchor.path });
        if (!current || request !== navigation) return;
        openWorkspacePanel('files');
        if (anchor.line) setLocationSearchParams({ file: anchor.path, line: String(anchor.line) });
        return;
      }
      if (anchor?.kind === 'artifact' && workbenchController) {
        openWorkspacePanel('artifacts');
        await workbenchController.previewArtifact(anchor.artifactId);
        return;
      }
      if (anchor?.kind === 'knowledge') {
        openWorkspacePanel('knowledge');
        setLocationSearchParams({ knowledge: anchor.sectionId });
        return;
      }

      const area = detail?.area;
      if (!area) return;
      if (area === 'templates' || area === 'workflows' || area === 'automations') {
        openOrchestration(area);
        return;
      }
      if (area === 'agents') {
        openAgents();
        return;
      }
      if (contributions.some((contribution) => contribution.id === area)) openWorkspacePanel(area as WorkspacePanelTab);
    }
    const open = (event: Event) => {
      const action = openRequestedArea(event);
      const request = navigation;
      void action.catch(() => {
        // Surface the controller's typed file error even when the pane was
        // closed. A late failure must not reopen another selection's pane.
        if (current && request === navigation && (event as CustomEvent<{ anchor?: PortableSearchAnchor }>).detail?.anchor?.kind === 'file') openWorkspacePanel('files');
      });
    };
    window.addEventListener('cortx:open-workbench', open);
    return () => { current = false; window.removeEventListener('cortx:open-workbench', open); };
  }, [activeSessionId, contributions, workbenchController]);

  useEffect(() => {
    if (!activeProjectId || !activeSessionId || !orchestrationController) return;
    void orchestrationController.loadSessionContext({ projectId: activeProjectId, sessionId: activeSessionId }).catch(() => undefined);
  }, [activeProjectId, activeSessionId, orchestrationController]);

  useEffect(() => {
    if (!activeProjectId || !activeSessionId || !agentsController) return;
    void agentsController.loadChildren({ projectId: activeProjectId, parentSessionId: activeSessionId }).catch(() => undefined);
  }, [activeProjectId, activeSessionId, agentsController]);

  function openWorkspacePanel(tab: WorkspacePanelTab) {
    setOrchestrationOpen(false);
    setAgentsOpen(false);
    setWorkspacePanelTab(tab);
    setWorkspacePanelOpen(true);
    if (activeSessionId) sessionUiStore.patch(activeSessionId, { activePane: tab });
  }

  function openOrchestration(tab: 'planning' | 'templates' | 'workflows' | 'automations') {
    setWorkspacePanelOpen(false);
    setAgentsOpen(false);
    setOrchestrationTab(tab);
    setOrchestrationOpen(true);
  }

  function openAgents() {
    setWorkspacePanelOpen(false);
    setOrchestrationOpen(false);
    setAgentsOpen(true);
  }

  async function uploadComposerAttachment(file: File): Promise<ComposerAttachment> {
    if (!activeProjectId || !activeSessionId || !workbenchController) throw new Error(t('desktop.attachSession'));
    return uploadAttachment({ controller: workbenchController, projectId: activeProjectId, sessionId: activeSessionId, file });
  }

  function leaveRail(action: () => void) {
    setRailOpen(false);
    action();
  }

  const rail = (
    <SessionSidebar
      projects={projects}
      sessionsByProject={sessionsByProject}
      activeProjectId={activeProjectId}
      activeSessionId={activeSessionId}
      runtimeSessions={sessions}
      selectedWorkingDirectory={selectedWorkingDirectory}
      navigation={{
        ...navigation,
        goHome: () => leaveRail(navigation.goHome),
        openSearch: () => leaveRail(navigation.openSearch),
        openActivity: () => leaveRail(navigation.openActivity),
        openCapabilities: () => leaveRail(navigation.openCapabilities),
        openSettings: () => leaveRail(navigation.openSettings),
      }}
      onCreateProject={onCreateProject}
      onBrowseWorkspaceDirectories={onBrowseWorkspaceDirectories}
      onSelectProject={async (projectId) => {
        setRailOpen(false);
        navigation.openProject(projectId);
      }}
      onSelectSession={async (sessionId) => {
        setRailOpen(false);
        navigation.openSession(sessionId);
      }}
      onCreateSession={async (request) => {
        const created = await onCreateSession(request);
        if (created) navigation.openSession(created.sessionId);
        setRailOpen(false);
      }}
      renderSessionActions={renderSessionActions}
    />
  );

  const header = (
    <div>
    <WorkspaceHeader
      status={state.status}
      session={session}
      sessionTitle={activeProductSession && sessionDisplayTitle(activeProductSession, locale)}
      iteration={state.iteration}
      eventConnection={eventConnection}
      onRecoverEventStream={onRecoverEventStream}
      panelOpen={workspacePanelOpen}
      activePanel={workspacePanelTab}
      panelItems={[
        ...(orchestrationController && activeSessionId ? [{ value: 'planning', label: t('panel.planning'), onSelect: () => openOrchestration('planning') }] : []),
        ...(agentsController && activeProductSession ? [{ value: 'agents', label: t('panel.agents'), onSelect: openAgents }] : []),
        ...contributions
          .filter((contribution) => contribution.id !== 'search')
          .map((contribution) => ({
            value: contribution.id,
            label: contribution.content.kind === 'extension' ? contribution.label : t(`panel.${contribution.id}`),
          })),
      ]}
      onOpenPanel={openWorkspacePanel}
      onClosePanel={() => setWorkspacePanelOpen(false)}
    />
    <ExtensionCommands />
    </div>
  );

  const conversation = (
    <div className="relative z-0 flex min-h-0 flex-1 flex-col">
      {activeSessionId && orchestrationController && orchestrationSnapshot && (
        <SessionOrchestrationSummary context={orchestrationSnapshot.sessionContext?.sessionId === activeSessionId ? orchestrationSnapshot.sessionContext : null} onOpen={() => openOrchestration('planning')} />
      )}
      {activeProductSession && agentsController && agentsSnapshot && (
        <SessionChildActivitySummary children={agentsSnapshot.parentSessionId === activeProductSession.sessionId ? agentsSnapshot.children : []} onOpen={openAgents} />
      )}
      {session?.sessionHealth === 'durability_failed' && (
        <div role="alert" className="border-b border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] px-4 py-2 text-sm text-[var(--cortx-status-danger)]">
          {t('desktop.durability')}
        </div>
      )}
      {eventHistory.truncated && (
        <div role="status" className="border-b border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] px-4 py-2 text-sm text-[var(--cortx-status-attention)]">
          {t('desktop.truncated')}
        </div>
      )}
      {errorNotice && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-3 border-b border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] px-4 py-2 text-sm text-[var(--cortx-status-danger)]"
        >
          <span>{errorNotice}</span>
          {onRetryError && <button type="button" onClick={onRetryError} className={`min-h-9 rounded px-2 py-1 text-xs ${surface.focus}`}>{t('extension.retryConnection')}</button>}
          {onDismissError && (
            <button type="button" onClick={onDismissError} className={`min-h-9 rounded px-2 py-1 text-xs hover:bg-[var(--cortx-status-danger-soft)] ${surface.focus}`}>
              {t('desktop.dismiss')}
            </button>
          )}
        </div>
      )}
      <ChatView
        sessionId={session?.id ?? state.sessionId}
        iteration={state.iteration}
        runtimeSession={session}
        draft={draft}
        onDraftChange={onDraftChange}
        composerAvailable={Boolean(activeSessionId && session)}
        messages={state.messages}
        activity={state.activity}
        toolCalls={state.toolCalls}
        agentSessions={state.agentSessions}
        contextUsage={contextUsage}
        tokenUsage={state.tokenUsage}
        status={state.status}
        error={state.error}
        skills={sessionSkills}
        agents={agents}
        plugins={plugins}
        selectedAgentPluginIds={selectedAgentPluginIds}
        toolProfiles={toolProfiles}
        models={models}
        model={session?.model}
        reasoningEffort={session?.reasoningEffort}
        promptHistory={session?.promptHistory}
        queuedPrompts={queuedPrompts}
        workspaceFiles={workbenchSnapshot?.files?.entries.filter((entry) => entry.kind === 'file').map((entry) => entry.path) ?? []}
        onUploadAttachment={uploadComposerAttachment}
        hasOlderHistory={eventHistory.sessionId === session?.id && eventHistory.hasMoreBefore}
        isLoadingOlderHistory={eventHistory.sessionId === session?.id && eventHistory.loadingOlder}
        toolMode={toolMode}
        approvalMode={approvalMode}
        canChangeModes={session ? session.runPhase === 'idle' && session.sessionHealth !== 'durability_failed' : state.status === 'idle'}
        canResume={Boolean(session?.resumable)}
        onSend={onSend}
        onAbort={onAbort}
        onResume={onResume}
        onAbandon={onAbandon}
        onSteerQueuedPrompt={onSteerQueuedPrompt}
        onDeleteQueuedPrompt={onDeleteQueuedPrompt}
        onLoadOlderHistory={onLoadOlderHistory}
        onLaunchAgent={onLaunchAgent}
        onAgentPluginSelectionChange={onAgentPluginSelectionChange}
        onModelChange={onModelChange}
        onReasoningEffortChange={onReasoningEffortChange}
        onToolModeChange={onToolModeChange}
        onApprovalModeChange={onApprovalModeChange}
      />
      {orchestrationOpen && activeProjectId && orchestrationController && orchestrationSnapshot && (
        <OrchestrationHub
          key={`${activeProjectId}:${activeSessionId ?? 'project'}:${orchestrationTab}`}
          controller={orchestrationController}
          snapshot={orchestrationSnapshot}
          projectId={activeProjectId}
          sessionId={activeSessionId ?? undefined}
          initialTab={orchestrationTab}
          onSessionCreated={(sessionId) => { setOrchestrationOpen(false); return navigation.openSession(sessionId); }}
          onClose={() => setOrchestrationOpen(false)}
        />
      )}
      {agentsOpen && activeProjectId && activeProductSession && agentsController && agentsSnapshot && (
        <ChildAgentsHub
          key={activeProductSession.sessionId}
          controller={agentsController}
          snapshot={agentsSnapshot}
          projectId={activeProjectId}
          parentSession={activeProductSession}
          model={session?.model ?? models[0]?.id ?? 'default'}
          onNavigate={(sessionId) => { setAgentsOpen(false); navigation.openSession(sessionId); }}
          onClose={() => setAgentsOpen(false)}
        />
      )}
    </div>
  );

  const sidePane = (
    <ContributionBoundary name={activeContribution ? (activeContribution.content.kind === 'extension' ? activeContribution.label : t(`panel.${activeContribution.id}`)) : t('frame.details')} resetKey={`${activeSessionId ?? 'none'}:${activeContribution?.id ?? 'none'}`}>
      {activeContribution?.content.kind === 'extension' ? (() => {
        const key = activeContribution.content.key;
        const contribution = extensions.snapshot.items.find(item => item.key === key);
        return <div className="flex h-full flex-col">
          <div className="flex min-h-12 items-center justify-between border-b border-[var(--cortx-border)] px-4 text-sm">
            <span className="truncate">{activeContribution.label}</span>
            <button type="button" aria-label={t('extension.closePanel')} className="h-8 w-8" onClick={() => setWorkspacePanelOpen(false)}>×</button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">{contribution ? <ExtensionContent contribution={contribution} fallback={<p>{t('extension.panelFailed')}</p>} /> : <p>{t('extension.panelFailed')}</p>}</div>
        </div>;
      })() : isResourceContribution(activeContribution) && activeProjectId && activeSessionId && workbenchController && workbenchSnapshot ? (
        <Suspense fallback={<SurfaceState state="loading" title={t('contribution.loading', { name: activeContribution ? t(`panel.${activeContribution.id}`) : t('contribution.workspace') })} />}>
          <WorkspaceResourcePane
            contribution={activeContribution!}
            controller={workbenchController}
            snapshot={workbenchSnapshot}
            changesController={changesController}
            changesSnapshot={changesSnapshot}
            operationsController={operationsController}
            operationsSnapshot={operationsSnapshot}
            projectId={activeProjectId}
            sessionId={activeSessionId}
            onTabChange={openWorkspacePanel}
            onEditFile={onEditFile}
            onClose={() => setWorkspacePanelOpen(false)}
            onSelectProject={(projectId) => navigation.openProject(projectId)}
            onSelectSession={(sessionId) => navigation.openSession(sessionId)}
          />
        </Suspense>
      ) : (
        <InspectorPanel
          activity={state.activity}
          contextUsage={contextUsage}
          tokenUsage={state.tokenUsage}
          contributions={contributions.filter((contribution) => contribution.content.kind === 'activity' || contribution.content.kind === 'context')}
          contextLog={session && readContext && <ContextLogPanel key={session.runtimeIncarnation + ':' + session.id} session={session} read={readContext} />}
          activeTab={workspacePanelTab}
          onTabChange={openWorkspacePanel}
          onClose={() => setWorkspacePanelOpen(false)}
        />
      )}
    </ContributionBoundary>
  );

  return (
    <ResponsiveWorkbenchFrame
      rail={rail}
      header={header}
      conversation={conversation}
      sidePane={sidePane}
      railOpen={railOpen}
      sidePaneOpen={workspacePanelOpen}
      onRailOpenChange={setRailOpen}
      onSidePaneOpenChange={setWorkspacePanelOpen}
    />
  );
}

function setLocationSearchParams(values: Readonly<Record<string, string>>): void {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  window.history.replaceState(window.history.state, '', url);
}

function isResourceContribution(contribution: WorkbenchContribution | undefined): boolean {
  return contribution !== undefined && ['files', 'artifacts', 'knowledge', 'search', 'changes', 'review', 'terminal', 'jobs', 'browser'].includes(contribution.content.kind);
}
