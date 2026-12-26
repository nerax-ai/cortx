import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  AdminController,
  AgentsController,
  ChangesController,
  HttpProductTransport,
  OperationsController,
  OrchestrationController,
  ProductController,
  SessionController,
  WorkbenchController,
  interactionRequestKey, forkPreviews,
} from '@cortx-ai/client';
import type {
  CommandRecoveryChoice,
  SessionCommandRecovery,
  WebAgentInfo,
  WebApprovalMode,
  WebRuntimeSessionInfo,
  WebSkillInfo,
  WebWorkspaceDirectoryListing,
  WebWorkspaceToolMode,
} from '@cortx-ai/client';
import { ConnectionStatus } from './components/ConnectionStatus';
import { DesktopWorkspace } from './components/DesktopWorkspace';
import { AskUserDialog } from './components/AskUserDialog';
import { InteractionDialog } from './components/InteractionDialog';
import type { QueuedPrompt } from './components/PromptInput';
import { browserServerProfileBaseUrl, resolveWebApiConnection } from './startup';
import { ProductWorkspaceController } from './features/sessions/product-workspace-controller';
import { ProductShell, type ProductNavigation } from './app/ProductShell';
import { downloadSessionManifest } from './features/sessions/SessionLifecycleActions';
import { AgentPluginManager } from './features/capabilities/AgentPluginManager';
import { readAgentChanges } from '@cortx-ai/client';
import { ExtensionHostProvider } from './workbench/extension-host';
import { CommandRecoveryNotice } from './components/CommandRecoveryNotice';
import { FileEditor, type FileEditTarget } from './features/files/FileEditor';
import { LocaleProvider, useTranslation } from './locales/locale';

const DEFAULT_API_CONNECTION = resolveWebApiConnection(import.meta.env, browserServerProfileBaseUrl());

export function App() {
  return <LocaleProvider baseUrl={DEFAULT_API_CONNECTION.baseUrl}><AppContent /></LocaleProvider>;
}

function AppContent() {
  const t = useTranslation();
  const [controllers] = useState(() => {
    const sessionController = new SessionController({
      ...DEFAULT_API_CONNECTION,
      createInitialSession: false,
      activateInitialSession: false,
    });
    const transport = new HttpProductTransport(DEFAULT_API_CONNECTION);
    const productController = new ProductController({
      transport,
      actor: { principalId: 'current-web-principal', delegationChain: [] },
      runtimeIncarnation: 'server-authoritative-product-http',
    });
    const productWorkspaceController = new ProductWorkspaceController({
      productController,
      sessionController,
      validateConnection: async () => { await transport.handshake({ profileId: 'web', clientVersion: '0.2.0' }); },
    });
    const workbenchController = new WorkbenchController({
      transport,
      actor: { principalId: 'current-web-principal', delegationChain: [] },
      runtimeIncarnation: 'server-authoritative-workbench-http',
    });
    const changesController = new ChangesController({
      transport,
      actor: { principalId: 'current-web-principal', delegationChain: [] },
      runtimeIncarnation: 'server-authoritative-changes-http',
      readAgentChanges: (id, run) => readAgentChanges(id, async before => {
        const page = await sessionController.api.getEventHistory(id, { before, limit: 500 });
        return { events: page.events, resetRequired: page.resetRequired, hasMoreBefore: page.page?.hasMoreBefore, runtimeIncarnation: page.runtimeIncarnation };
      }, run),
    });
    const operationsController = new OperationsController({
      transport,
      actor: { principalId: 'current-web-principal', delegationChain: [] },
      runtimeIncarnation: 'server-authoritative-operations-http',
    });
    const orchestrationController = new OrchestrationController({
      transport,
      actor: { principalId: 'current-web-principal', delegationChain: [] },
      runtimeIncarnation: 'server-authoritative-orchestration-http',
    });
    const agentsController = new AgentsController({
      transport,
      actor: { principalId: 'current-web-principal', delegationChain: [] },
    });
    const adminController = new AdminController({
      transport,
      actor: { principalId: 'current-web-principal', delegationChain: [] },
    });
    return { sessionController, productWorkspaceController, workbenchController, changesController, operationsController, orchestrationController, agentsController, adminController };
  });
  const controller = controllers.sessionController;
  const productController = controllers.productWorkspaceController;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const productSnapshot = useSyncExternalStore(productController.subscribe, productController.getSnapshot);
  const workbenchController = controllers.workbenchController;
  const workbenchSnapshot = useSyncExternalStore(workbenchController.subscribe, workbenchController.getSnapshot);
  const changesController = controllers.changesController;
  const changesSnapshot = useSyncExternalStore(changesController.subscribe, changesController.getSnapshot);
  const operationsController = controllers.operationsController;
  const operationsSnapshot = useSyncExternalStore(operationsController.subscribe, operationsController.getSnapshot);
  const orchestrationController = controllers.orchestrationController;
  const orchestrationSnapshot = useSyncExternalStore(orchestrationController.subscribe, orchestrationController.getSnapshot);
  const agentsController = controllers.agentsController;
  const agentsSnapshot = useSyncExternalStore(agentsController.subscribe, agentsController.getSnapshot);
  const adminController = controllers.adminController;
  const adminSnapshot = useSyncExternalStore(adminController.subscribe, adminController.getSnapshot);
  const session = snapshot.session;
  const [actionError, setActionError] = useState<string | null>(null);
  const recoveryFeedbackGeneration = useRef(0);
  const [skillsGeneration, setSkillsGeneration] = useState(0);
  const [loadedSkills, setLoadedSkills] = useState<{ key: string; skills: WebSkillInfo[] } | null>(null);
  const selectedAgentPluginIds = session?.plugins ?? [];
  const toolMode = session?.toolProfile ?? session?.toolMode ?? 'none';
  const approvalMode = session?.approvalMode ?? 'interactive';
  const skillsKey = JSON.stringify([skillsGeneration, snapshot.activeSessionId, snapshot.phase === 'closed', session?.id, snapshot.runtimeIncarnation, session?.plugins,
    snapshot.plugins.map(plugin => [plugin.id, plugin.fingerprint, plugin.selection, plugin.enabled, plugin.trusted, plugin.status])]);
  const sessionSkills = loadedSkills?.key === skillsKey ? loadedSkills.skills : [];
  const [fileEdit, setFileEdit] = useState<FileEditTarget | null>(null);
  const activeProject = productSnapshot.projects.find((project) => project.projectId === productSnapshot.activeProjectId);
  const selectedWorkingDirectory = activeProject?.workspace.canonicalPath ?? null;

  useEffect(() => {
    const selection = productSnapshot.activeProjectId && productSnapshot.activeSessionId
      ? { projectId: productSnapshot.activeProjectId, sessionId: productSnapshot.activeSessionId } : null;
    workbenchController.selectWorkspace(selection);
    changesController.selectWorkspace(selection);
  }, [workbenchController, changesController, productSnapshot.activeProjectId, productSnapshot.activeSessionId]);

  function refreshSavedFile(target: FileEditTarget) {
    const selection = productController.getSnapshot();
    if (selection.activeProjectId !== target.projectId || selection.activeSessionId !== target.sessionId) return;
    const visible = workbenchController.getSnapshot();
    if (visible.files) void workbenchController.listFiles({ ...target, path: visible.files.path, selectedPath: target.path }).catch(() => undefined);
    if (visible.preview?.path === target.path) void workbenchController.previewFile(target).catch(() => undefined);
    // Changes/review reads its current diff when opened; do not replace another
    // selected diff scope merely because this dialog saved a file.
  }

  useEffect(() => {
    let previous = controller.getSnapshot();
    const unsubscribe = controller.subscribe(() => {
      const current = controller.getSnapshot();
      // Observe selection transitions synchronously, including A → B → A and
      // reactivation of A, rather than waiting for a batched React render.
      if (current.activeSessionId !== previous.activeSessionId || current.phase === 'closed'
        || (current.connection !== previous.connection && current.connection.phase === 'connecting')) {
        recoveryFeedbackGeneration.current++;
        // React may batch connecting → replaying for the same Session. Retain
        // that transition so its invalidated skill read is actually replaced.
        setSkillsGeneration(generation => generation + 1);
      }
      previous = current;
    });
    return () => { recoveryFeedbackGeneration.current++; unsubscribe(); };
  }, [controller]);

  useEffect(() => {
    const page = typeof document === 'undefined' ? undefined : document;
    const updateVisibility = () => {
      if (!page) return;
      const visible = page.visibilityState !== 'hidden' && navigator.onLine;
      void productController.setLiveUpdates(visible).catch(() => undefined);
    };
    updateVisibility();
    page?.addEventListener('visibilitychange', updateVisibility);
    window.addEventListener('online', updateVisibility);
    window.addEventListener('offline', updateVisibility);
    void productController.start().catch(() => undefined);
    return () => {
      page?.removeEventListener('visibilitychange', updateVisibility);
      window.removeEventListener('online', updateVisibility);
      window.removeEventListener('offline', updateVisibility);
      productController.stop();
    };
  }, [productController, controller]);

  useEffect(() => {
    if (productSnapshot.phase !== 'ready') return;
    void adminController.start({ type: 'global' }).catch(() => undefined);
    return () => adminController.stop();
  }, [adminController, productSnapshot.phase]);

  useEffect(() => {
    if (!session || snapshot.activeSessionId !== session.id || snapshot.phase === 'closed') return;
    let current = true;
    const generation = recoveryFeedbackGeneration.current;
    void controller
      .listSessionSkills(session.id)
      .then((skills) => {
        // Resource ownership is carried by the key. Retrying a command in the
        // same Session invalidates old error feedback, not its resource read.
        if (current) setLoadedSkills({ key: skillsKey, skills });
      })
      .catch((error) => {
        if (current && generation === recoveryFeedbackGeneration.current) setActionError(errorMessage(error));
      });
    return () => {
      current = false;
    };
  }, [controller, skillsKey]);

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    const generation = recoveryFeedbackGeneration.current;
    setActionError(null);
    try {
      return await operation();
    } catch (error) {
      if (generation === recoveryFeedbackGeneration.current) setActionError(errorMessage(error));
      throw error;
    }
  }

  async function sendPrompt(message: string): Promise<void> {
    await run(() => controller.send(message));
  }

  async function recoverCommand(pending: SessionCommandRecovery, choice: CommandRecoveryChoice): Promise<void> {
    if (controller.getSnapshot().commandRecovery !== pending) return controller.recoverCommand(pending, choice);
    const generation = ++recoveryFeedbackGeneration.current;
    setActionError(null);
    try { await controller.recoverCommand(pending, choice); }
    catch (error) {
      if (generation === recoveryFeedbackGeneration.current && controller.getSnapshot().activeSessionId === pending.sessionId)
        setActionError(errorMessage(error));
      throw error;
    }
  }

  async function launchAgent(agent: WebAgentInfo, prompt: string, navigation: ProductNavigation) {
    let navigated = false;
    const onNavigate = () => { navigated = true; };
    window.addEventListener('hashchange', onNavigate);
    window.addEventListener('popstate', onNavigate);
    try { await run(async () => {
      const product = productController.getSnapshot();
      const projectId = product.activeProjectId;
      const project = product.projects.find((entry) => entry.projectId === projectId);
      if (!projectId || !project) throw new Error('Select a Project before launching an Agent');
      const launched = await controller.launchAgent({ plugin: agent.plugin, agent: agent.id, prompt, session: {
        workingDirectory: project.workspace.canonicalPath,
        model: session?.model,
        reasoningEffort: session?.reasoningEffort,
        maxIterations: session?.maxIterations,
        toolMode,
        approvalMode,
        plugins: selectedAgentPluginIds,
      } });
      await productController.registerRuntimeSession({ projectId, runtimeSession: launched });
      // A completed command may add inventory, but cannot override a later
      // navigation intent (including leaving and returning to the same route).
      if (controller.getSnapshot().activeSessionId === launched.id) {
        if (!navigated) navigation.openSession(launched.id);
        else {
          const selected = productController.productController.getSnapshot();
          if (selected.activeSessionId) await productController.selectSession(selected.activeSessionId);
          else if (selected.activeProjectId) await productController.selectProject(selected.activeProjectId);
        }
      }
      await controller.refreshAssets();
    }); } finally {
      window.removeEventListener('hashchange', onNavigate);
      window.removeEventListener('popstate', onNavigate);
    }
  }

  async function updateActiveSession(request: {
    model?: string;
    reasoningEffort?: string | null;
    toolMode?: WebWorkspaceToolMode;
    approvalMode?: WebApprovalMode;
    plugins?: string[];
  }) {
    return run(() => controller.updateActiveSession(request));
  }

  async function handleToolModeChange(mode: WebWorkspaceToolMode) {
    await updateActiveSession({ toolMode: mode }).catch(() => undefined);
  }

  async function handleApprovalModeChange(mode: WebApprovalMode) {
    await updateActiveSession({ approvalMode: mode }).catch(() => undefined);
  }

  async function handleModelChange(model: string) {
    if (!session) return;
    const selected = snapshot.models.find((item) => item.id === model);
    const reasoningEffort = selected?.reasoningEfforts?.some((option) => option.value === session.reasoningEffort)
      ? session.reasoningEffort
      : null;
    await updateActiveSession({ model, reasoningEffort }).catch(() => undefined);
  }

  async function handleReasoningEffortChange(reasoningEffort: string | null) {
    await updateActiveSession({ reasoningEffort }).catch(() => undefined);
  }

  async function handleAgentPluginSelectionChange(ids: string[]) {
    await updateActiveSession({ plugins: ids }).catch(() => undefined);
  }

  async function handleQueuedSteer(inputId: string) {
    const queued = session?.queuedInputs.find((input) => input.inputId === inputId);
    if (!queued) return;
    await run(() => controller.promoteFollowUp(inputId)).catch(() => undefined);
  }

  const queuedPrompts: QueuedPrompt[] = (session?.queuedInputs ?? []).map((input) => ({
    id: input.inputId,
    text: input.message,
    createdAt: input.acceptedAt,
    state: input.state === 'interrupted' ? 'interrupted' : 'queued',
  }));
  const pendingQuestion = productSnapshot.phase === 'ready' && snapshot.agent.status === 'awaiting_user'
    ? snapshot.agent.pendingQuestion : null;

  if (productSnapshot.phase !== 'ready') return <ConnectionStatus
    error={productSnapshot.phase === 'failed' ? productSnapshot.error : null}
    onRetry={() => { void productController.recoverLiveUpdates().catch(() => undefined); }}
  />;

  return (
    <ExtensionHostProvider api={controller.api} projectId={productSnapshot.activeProjectId} sessionId={productSnapshot.activeSessionId}>
      {!pendingQuestion && snapshot.commandRecovery && <CommandRecoveryNotice key={`${snapshot.commandRecovery.sessionId}:${snapshot.commandRecovery.generation}`}
        pending={snapshot.commandRecovery} onChoose={recoverCommand} />}
      <ProductShell
        projectController={productController.productController}
        projects={productSnapshot.projects}
        sessionsByProject={productSnapshot.sessionsByProject}
        runtimeSessions={snapshot.sessions}
        activeProjectId={productSnapshot.activeProjectId}
        activeSessionId={productSnapshot.activeSessionId}
        adminController={adminController}
        adminSnapshot={adminSnapshot}
        agentPluginManager={<AgentPluginManager controller={controller} plugins={snapshot.plugins} />}
        workbenchController={workbenchController}
        onCreateProject={async (request) => { await run(() => productController.createProject(request)); }}
        onCreateSession={(request) => run(() => productController.createSession(request))}
        onRenameSession={(productSession, title) => run(() => productController.renameSession({ sessionId: productSession.sessionId, expectedRevision: productSession.revision, title }))}
        onSetSessionPinned={(productSession, pinned) => run(() => productController.setSessionPinned({ sessionId: productSession.sessionId, expectedRevision: productSession.revision, pinned }))}
        onDuplicateSession={(productSession, title) => run(() => productController.duplicateSession({ sessionId: productSession.sessionId, expectedRevision: productSession.revision, title }))}
        loadForks={async id => forkPreviews(await controller.api.getSession(id), async (before, limit) => {
          const page = await controller.api.getEventHistory(id, { before, limit });
          return { events: page.events, resetRequired: page.resetRequired, hasMoreBefore: page.page?.hasMoreBefore, runtimeIncarnation: page.runtimeIncarnation };
        })}
        onForkSession={(productSession, title, point) => run(() => productController.forkSession({
          sessionId: productSession.sessionId, expectedRevision: productSession.revision, title, point,
        }))}
        onArchiveSession={(productSession) => run(() => productController.archiveSession({ sessionId: productSession.sessionId, expectedRevision: productSession.revision }))}
        onRestoreSession={(productSession) => run(() => productController.restoreSession({ sessionId: productSession.sessionId, expectedRevision: productSession.revision }))}
        onTrashSession={(productSession, processPolicy) => run(() => productController.trashSession({ sessionId: productSession.sessionId, expectedRevision: productSession.revision, processPolicy }))}
        onDeleteSession={(productSession) => run(() => productController.deleteSession(productSession.sessionId))}
        onExportSession={async (productSession) => { const artifacts = await workbenchController.listArtifacts({ sessionId: productSession.sessionId }); downloadSessionManifest(productSession, artifacts.map((artifact) => ({ artifactId: artifact.artifactId, name: artifact.name }))); }}
        onSelectProject={(projectId) => run(() => productController.selectProject(projectId)).catch(() => undefined)}
        onSelectSession={(sessionId) => run(() => productController.selectSession(sessionId)).catch(() => undefined)}
        renderWorkbench={(navigation, renderSessionActions) => <DesktopWorkspace
          renderSessionActions={renderSessionActions}
          navigation={navigation}
          projects={productSnapshot.projects}
          sessionsByProject={productSnapshot.sessionsByProject}
          activeProjectId={productSnapshot.activeProjectId}
          activeSessionId={productSnapshot.activeSessionId}
          workbenchController={workbenchController}
          workbenchSnapshot={workbenchSnapshot}
          changesController={changesController}
          changesSnapshot={changesSnapshot}
          operationsController={operationsController}
          operationsSnapshot={operationsSnapshot}
          orchestrationController={orchestrationController}
          orchestrationSnapshot={orchestrationSnapshot}
          agentsController={agentsController}
          agentsSnapshot={agentsSnapshot}
          draft={productSnapshot.draft}
          state={snapshot.agent}
          session={session}
          sessions={snapshot.sessions}
          agents={snapshot.agents}
          models={snapshot.models}
          toolProfiles={snapshot.toolProfiles}
          sessionSkills={sessionSkills}
          queuedPrompts={queuedPrompts}
          plugins={snapshot.plugins}
          selectedAgentPluginIds={selectedAgentPluginIds}
          selectedWorkingDirectory={selectedWorkingDirectory}
          toolMode={toolMode}
          approvalMode={approvalMode}
          eventConnection={snapshot.connection}
          eventHistory={snapshot.history}
          errorNotice={actionError ?? productSnapshot.error ?? snapshot.error}
          onDismissError={actionError ? () => setActionError(null) : undefined}
          onRetryError={!actionError && productSnapshot.error ? () => { void productController.recoverLiveUpdates().catch(() => undefined); } : undefined}
          onSend={sendPrompt}
          onAbort={() => run(() => controller.abort()).catch(() => undefined)}
          onResume={() => run(() => controller.resume()).catch(() => undefined)}
          readContext={session ? async (before, limit) => {
            const page = await controller.api.getEventHistory(session.id, { before, limit });
            return { events: page.events, resetRequired: page.resetRequired, hasMoreBefore: page.page?.hasMoreBefore, runtimeIncarnation: page.runtimeIncarnation };
          } : undefined}
          onAbandon={runId => {
            const active = controller.getSnapshot().session;
            if (active?.recoveryReview && active.id === session?.id && active.runId === runId)
              void run(() => controller.abort({ expectedRunId: runId })).catch(() => undefined);
          }}
          onSteerQueuedPrompt={handleQueuedSteer}
          onDeleteQueuedPrompt={(inputId) => run(() => controller.cancelFollowUp(inputId)).then(() => true, () => false)}
          onRecoverEventStream={() => run(() => productController.recoverLiveUpdates()).catch(() => undefined)}
          onLoadOlderHistory={() => run(() => controller.loadOlderHistory()).catch(() => undefined)}
          onDraftChange={(draft) => productController.setDraft(draft, session?.id ?? null)}
          onEditFile={setFileEdit}
          onCreateProject={async (request) => { await run(() => productController.createProject(request)); }}
          onCreateSession={(request) => run(() => productController.createSession(request))}
          onBrowseWorkspaceDirectories={(path): Promise<WebWorkspaceDirectoryListing> => controller.listWorkspaceDirectories(path)}
          onLaunchAgent={(agent, prompt) => launchAgent(agent, prompt, navigation)}
          onAgentPluginSelectionChange={handleAgentPluginSelectionChange}
          onModelChange={handleModelChange}
          onReasoningEffortChange={handleReasoningEffortChange}
          onToolModeChange={handleToolModeChange}
          onApprovalModeChange={handleApprovalModeChange}
        />}
      />
      {pendingQuestion && (
        <AskUserDialog
          key={JSON.stringify([snapshot.runtimeIncarnation, snapshot.activeSessionId, pendingQuestion])}
          pendingQuestion={pendingQuestion}
          commandRecovery={snapshot.commandRecovery}
          onRecoverCommand={recoverCommand}
          onAbort={() => run(() => controller.abort())}
          onSubmit={(toolCallId, response, intent) => run(() => controller.answer(toolCallId, response, intent))}
        />
      )}
      {productSnapshot.phase === 'ready' && !snapshot.agent.pendingQuestion && snapshot.agent.pendingRequests?.[0] && <InteractionDialog
        key={JSON.stringify([snapshot.runtimeIncarnation, snapshot.activeSessionId, interactionRequestKey(snapshot.agent.pendingRequests[0])])}
        request={snapshot.agent.pendingRequests[0]}
        onAnswer={(requestId, answer, intent) => {
          const current = controller.getSnapshot();
          if (current.activeSessionId !== snapshot.activeSessionId || current.runtimeIncarnation !== snapshot.runtimeIncarnation
            || interactionRequestKey(current.agent.pendingRequests?.[0]) !== interactionRequestKey(snapshot.agent.pendingRequests?.[0])) {
            return Promise.reject(new Error(t('interaction.changed')));
          }
          return controller.answerInteraction(requestId, answer, intent);
        }}
      />}
      {fileEdit && <FileEditor key={JSON.stringify(fileEdit)} controller={workbenchController} target={fileEdit} onSaved={refreshSavedFile} onClose={() => setFileEdit(null)} />}
    </ExtensionHostProvider>
  );
}

export function latestSession(items: WebRuntimeSessionInfo[]): WebRuntimeSessionInfo | undefined {
  return [...items].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
