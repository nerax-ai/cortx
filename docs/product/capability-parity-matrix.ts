import { discoverCurrentActions, type DiscoveredActionKind } from '../../scripts/capability-inventory';

export const PINNED_REFERENCE_REVISIONS = {
  codex: '61a44880a85d2fd0d8770908dea5733495e571c8',
  dsh: '47f943859bef60e4160492346772ded9b24f765a',
  zcode: '81dc4b1f',
} as const;

export const CURRENT_CORTX_BASELINE_REVISION = 'working-tree@35a139de9ec55c1d52dca90e0882539aaeecb92c' as const;
export const TASK20_RECONCILIATION_REVISION = 'd01576e970d8ec6ef61e16c0bb794f62afebbe3b' as const;

const WORKBENCH_REVISION = '29a49cfd1886b3177ff566fb9e5a81fbe23e5ccb';

export type CapabilityClassification = 'adopted' | 'current' | 'excluded' | 'merged';
export type AgentActionClass = 'direct' | 'human-only' | 'proposal' | 'ui-only';
export type EffectClass = 'destructive' | 'external' | 'presentation' | 'read' | 'write';
export type EgressClass = 'local-process' | 'network' | 'none' | 'plugin-source' | 'provider' | 'workspace';
export type MigrationStatus = 'excluded' | 'migrated' | 'planned' | 'retained';
export type OwningUnit =
  'U2' | 'U3' | 'U4' | 'U5' | 'U6' | 'U7' | 'U8' | 'U9' | 'U10' | 'U11' | 'U12' | 'U13' | 'U14' | 'U15' | 'U16';

export interface CapabilityParityRow {
  stableActionId: string;
  canonicalUseCaseId: string;
  evidenceKeys: string[];
  source: 'codex' | 'cortx' | 'dsh' | 'zcode';
  sourceLocation: string;
  referenceRevision: string;
  classification: CapabilityClassification;
  decisionReason: string;
  supportedAdapters: string[];
  requirementIds: string[];
  uiDestination: string;
  agentClass: AgentActionClass;
  effect: EffectClass;
  egress: EgressClass;
  tests: string[];
  migrationDestination: string;
  migrationStatus: MigrationStatus;
  owningUnit: OwningUnit;
}

// explicit reviewed deltas. Never populate this from live discovery.
// Shared lifecycle forms group existing commands; these are not new Runtime APIs.
const TASK20_ACTION_USE_CASES: Record<string, string> = {
  'web-ui:packages/web/src/features/browser/BrowserPane.tsx:button:onClick:074f76a258be:1': 'uc.browser.preview.create',
  'web-ui:packages/web/src/features/browser/BrowserPane.tsx:button:onClick:fae10d33bc08:1': 'uc.browser.preview.clear',
  'server:POST:/sessions/:id/workspace/save': 'uc.workspace.save',
  'web-controller:SessionController.setLiveUpdates': 'uc.client.live-updates.observe',
  'web-ui:packages/web/src/App.tsx:AskUserDialog:onSubmit:7cb68827fc59:1': 'uc.session.answer-interaction',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:2199ec988af8:1': 'uc.admin.inventory.read',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:2199ec988af8:2': 'uc.admin.inventory.read',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:42d5ab960252:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:cbfad73d0ce8:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:e239642d96d3:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/app/ProductShell.tsx:form:onSubmit:84d1a66e2781:1': 'uc.session.create',
  'web-ui:packages/web/src/components/AskUserDialog.tsx:AskUserDialogContent:onSubmit:e68b16d1a7ff:1': 'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:3c0037379a11:1': 'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:43bc0f4a52f8:1': 'uc.ui.interaction-new-intent.confirm',
  'web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:c78d8e375bcc:1': 'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/DesktopWorkspace.tsx:button:onClick:90d2325c3253:1': 'uc.client.connection.recover',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:1444645e8689:1': 'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:5fd3bb6e9d42:1': 'uc.ui.interaction-new-intent.confirm',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:7184ec2c18e7:1': 'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:Dialog.Root:onOpenChange:5466754af1a5:1': 'uc.ui.interaction-dialog.presentation',
  'web-ui:packages/web/src/design-system/ResponsiveWorkbenchFrame.tsx:button:onClick:6da68a0c632e:1': 'uc.ui.workbench-rail.close',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:2913007ed525:1': 'uc.child-session.message',
  'web-ui:packages/web/src/features/automations/AutomationCenter.tsx:form:onSubmit:b728d6f12b1d:1': 'uc.automation.create',
  'web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:3c7a69ccfa25:1': 'uc.agent-plugin.list',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:09c3c100121c:1': 'uc.admin.provider.configure',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:bd1bad421361:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:ca1ec73f6995:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:form:onSubmit:226d1afe122c:1': 'uc.admin.provider.configure',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:03a14d89e756:1': 'uc.changes.diff',
  'web-ui:packages/web/src/features/composer/ResourceSelector.tsx:button:onClick:420229c74c73:1': 'uc.ui.prompt-input.agent-selection',
  'web-ui:packages/web/src/features/composer/ResourceSelector.tsx:button:onClick:98cd9d786f2d:1': 'uc.session.agent-plugin.update',
  'web-ui:packages/web/src/features/composer/ResourceSelector.tsx:Popover.Root:onOpenChange:bf9c28fc4cff:1': 'uc.ui.resource-selector.presentation',
  'web-ui:packages/web/src/features/files/FileEditor.tsx:button:onClick:117caae97c4b:1': 'uc.workspace.save',
  'web-ui:packages/web/src/features/files/FileEditor.tsx:button:onClick:36be8610ed86:1': 'uc.ui.file-editor.close',
  'web-ui:packages/web/src/features/files/FileEditor.tsx:button:onClick:666e37ef246e:1': 'uc.ui.file-editor.discard-draft',
  'web-ui:packages/web/src/features/files/FileEditor.tsx:button:onClick:7a2dce9da21b:1': 'uc.workspace.download',
  'web-ui:packages/web/src/features/files/FileEditor.tsx:button:onClick:b43aa306f416:1': 'uc.workspace.download',
  'web-ui:packages/web/src/features/files/FileEditor.tsx:button:onClick:f0d7e95fccb4:1': 'uc.ui.file-editor.keep-draft',
  'web-ui:packages/web/src/features/files/FileEditor.tsx:Dialog.Root:onOpenChange:bfd8eeda495a:1': 'uc.ui.file-editor.close',
  'web-ui:packages/web/src/features/files/FileEditor.tsx:textarea:onChange:db1654e0bf97:1': 'uc.ui.file-editor.draft.edit',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:3687fb825e5a:1': 'uc.workspace.preview',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:412e09bca707:1': 'uc.workspace.list',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:4a7cc76cc4a7:1': 'uc.workspace.list',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:6f8474784f2f:1': 'uc.workspace.download',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:715ffc586d94:1': 'uc.workspace.create',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:77cbe5ebaf87:1': 'uc.ui.file-editor.open',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:7c8b13c31366:1': 'uc.workspace.trash',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:d3a7fce22c4f:1': 'uc.workspace.create',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:fcc4b7fb52a0:1': 'uc.workspace.rename',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:fd6732ec599a:1': 'uc.workspace.move',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:input:onChange:37dbdaed4bc7:1': 'uc.workspace.upload',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:select:onChange:abd43a37195f:1': 'uc.ui.project-list.filter',
  'web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:form:onSubmit:08d002f856d8:1': 'uc.workflow.create',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:button:onClick:6b0b67efef79:1': 'uc.ui.project-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:Dialog.Root:onOpenChange:9818900f765d:1': 'uc.ui.project-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:form:onSubmit:6bf262577fc4:1': 'uc.project.lifecycle.execute',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:input:onChange:a99f09ffe0f5:1': 'uc.ui.project-rename-draft.presentation',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:Item:onClick:2ce17eb92b31:1': 'uc.ui.project-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:Item:onClick:3df1caa8aa74:1': 'uc.project.restore',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:Item:onClick:7a5473185967:1': 'uc.ui.project-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:Item:onClick:8916ae1de399:1': 'uc.project.archive',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:Item:onClick:d953796184a2:1': 'uc.project.pin',
  'web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:Menu.Item:onClick:e14051daa176:1': 'uc.project.lifecycle.execute',
  'web-ui:packages/web/src/features/review/ProposalApproval.tsx:button:onClick:98a1ea95c58b:1': 'uc.git.proposal.approve',
  'web-ui:packages/web/src/features/review/ProposalApproval.tsx:Dialog.Root:onOpenChange:617a003f22d4:1': 'uc.ui.proposal-confirmation.presentation',
  'web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:8dee0b74900d:1': 'uc.review.summary',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:2d94e7758181:1': 'uc.ui.session-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:button:onClick:a5c22b21632e:1': 'uc.ui.session-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:Dialog.Root:onOpenChange:004f29f3885f:1': 'uc.ui.session-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:form:onSubmit:ca53acb32583:1': 'uc.session.lifecycle.execute',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:input:onChange:0ef68ae42334:1': 'uc.ui.session-rename-draft.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:Menu.Item:onClick:e3be12efae30:1': 'uc.session.lifecycle.execute',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:Menu.Root:onOpenChange:770c83ca4ec3:1': 'uc.ui.session-lifecycle-action.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:select:onChange:e671ec366eb7:1': 'uc.ui.session-trash-policy.presentation',
  'web-ui:packages/web/src/features/settings/SettingsCenter.tsx:button:onClick:8941a8a57356:1': 'uc.admin.setting.reset',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:button:onClick:9cd2f7661b1a:1': 'uc.template.apply',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:form:onSubmit:7aa9854c3684:1': 'uc.template.create',
  'web-ui:packages/web/src/workbench/extension-host.tsx:button:onClick:43931f111326:1': 'uc.plugin.ui-command.execute',
  'web-ui:packages/web/src/workbench/extension-host.tsx:button:onClick:ab87009f4815:1': 'uc.client.extension-connection.recover',
};

const TASK79_ACTION_USE_CASES: Record<string, string> = {
  'server:POST:/sessions/:id/fork-at': 'uc.session.fork',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:0f5907a620e4:1': 'uc.session.fork',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:select:onChange:b0c40aeee004:1': 'uc.session.fork',
  'web-ui:packages/web/src/components/ContextLogPanel.tsx:button:onClick:38ce8ee404c9:1': 'uc.session.history.list',
  'web-ui:packages/web/src/components/ContextLogPanel.tsx:button:onClick:87cb3012d626:1': 'uc.session.history.list',
  'web-ui:packages/web/src/components/ChatView.tsx:button:onClick:108390787dd9:1': 'uc.session.abort',
  'server:POST:/sessions/:id/follow-up/:inputId/steer': 'uc.session.steer',
  'web-api:CortxApiClient.promoteFollowUp': 'uc.session.steer',
  'web-controller:SessionController.promoteFollowUp': 'uc.session.steer',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:477a02a6328f:1': 'uc.session.follow-up.cancel',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:4933fd531c37:1': 'uc.session.follow-up.cancel',
  'web-ui:packages/web/src/features/changes/AgentHistory.tsx:button:onClick:0a46e7b37f33:1': 'uc.changes.diff',
  'web-ui:packages/web/src/features/changes/AgentHistory.tsx:button:onClick:90f9bb46d933:1': 'uc.changes.diff',
  'web-ui:packages/web/src/features/changes/AgentHistory.tsx:select:onChange:709b8ea0c59e:1': 'uc.changes.diff',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:e1da352d1967:1': 'uc.changes.diff',
};

// changed these controls. Unlike historical migration evidence, each
// of these exact event occurrences must still exist in the current workbench.
const WORKBENCH_ACTION_USE_CASES: Record<string, string> = {
  'web-ui:packages/web/src/locales/locale.tsx:select:onChange:60c63dc1652e:1': 'uc.ui.locale.select',
  'web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:1f4dc4e3d4c9:1': 'uc.agent-plugin.manage',
  'web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:3ec198052ad9:1': 'uc.agent-plugin.uninstall',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:31afba8ba1e7:1': 'uc.git.discard',
  'web-ui:packages/web/src/components/DesktopWorkspace.tsx:button:onClick:fa3b888524ec:1': 'uc.ui.workspace-panel.close',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:NavButton:onClick:c5cbe7dcf7b8:1': 'uc.discovery.open',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:656c634c7ef9:1': 'uc.session.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:c973dffdc5ae:1': 'uc.ui.project-tree-toggle.presentation',
  'web-ui:packages/web/src/components/WorkspaceHeader.tsx:Popover.Root:onOpenChange:704123e380af:1': 'uc.ui.workspace-header.presentation',
  'web-ui:packages/web/src/components/WorkspaceHeader.tsx:button:onClick:54797cc71b1a:1': 'uc.workbench.area.open',
  'web-ui:packages/web/src/components/WorkspaceHeader.tsx:button:onClick:54797cc71b1a:2': 'uc.workbench.area.open',
  'web-ui:packages/web/src/design-system/ResponsiveWorkbenchFrame.tsx:button:onClick:6c80ebf41fb2:1': 'uc.ui.workbench-rail.close',
  'web-ui:packages/web/src/design-system/ResponsiveWorkbenchFrame.tsx:button:onClick:ffe29e92ebb1:1': 'uc.ui.workbench-rail.open',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:365d152971aa:1': 'uc.admin.inventory.read',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:3b2b1fd430bd:1': 'uc.admin.capability.panel.toggle',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:d08d09d5fe97:1': 'uc.admin.capability.filter',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:7f83d01100ae:1': 'uc.admin.capability.filter',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:select:onChange:e5cba042a366:1': 'uc.admin.capability.filter',
  'web-ui:packages/web/src/features/changes/AgentHistory.tsx:button:onClick:127377a88cff:1': 'uc.ui.tool-call.locate',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:Popover.Root:onOpenChange:bfb0d4951c56:1': 'uc.composer.attachment.menu',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:form:onSubmit:e8477d7b062a:1': 'uc.composer.attachment.add',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:form:onSubmit:e9541b87b60c:1': 'uc.composer.attachment.add',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:button:onClick:ffd85e15d06a:2': 'uc.shell.navigate',
  'web-ui:packages/web/src/features/settings/SettingsCenter.tsx:select:onChange:7db97f4e6e8f:1': 'uc.admin.setting.section.select',
};

const FROZEN_CURRENT_ACTION_KEYS = [
  ...Object.keys(WORKBENCH_ACTION_USE_CASES),
  ...Object.keys(TASK20_ACTION_USE_CASES),
  ...Object.keys(TASK79_ACTION_USE_CASES),
  // recovery choices are distinct from normal send/resume and reconnect.
  'web-controller:SessionController.recoverCommand',
  'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:518b9807d8a3:1',
  'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:337c8b6a61d6:1',
  'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:29888d8eb42a:1',
  'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:0531e470977e:1',
  'web-api:CortxApiClient.answerInteraction',
  'web-controller:SessionController.answerInteraction',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:072e4d70a5da:1',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:3f4ba49e1d9f:1',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:4468233c5ecb:1',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:864ba75a9426:1',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:cfd3fb6c3ba1:1',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:ControlButton:onClick:e0e814119943:1',
  'web-ui:packages/web/src/components/InteractionDialog.tsx:textarea:onChange:3a818ef06a43:1',
  'web-ui:packages/web/src/workbench/extension-host.tsx:button:onClick:ba644208eb43:1',
  // resource entry points replace the removed external distribution APIs.
  "server:GET:/agents",
  "server:GET:/agent-plugins",
  "server:POST:/agents/launch",
  "server:POST:/agent-plugins/install",
  "server:PATCH:/agent-plugins/:id",
  "server:POST:/agent-plugins/:id/update",
  "server:DELETE:/agent-plugins/:id",
  "web-api:CortxApiClient.listAgents",
  "web-api:CortxApiClient.listAgentPlugins",
  "web-api:CortxApiClient.launchAgent",
  "web-api:CortxApiClient.installAgentPlugin",
  "web-api:CortxApiClient.manageAgentPlugin",
  "web-api:CortxApiClient.updateAgentPlugin",
  "web-api:CortxApiClient.uninstallAgentPlugin",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:2f266f4b8af5:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:5daebf92d0d8:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:5fd5c16940ba:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:11dc68fdb917:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:c9dead7938d4:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:button:onClick:f446d10ec9bb:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:form:onSubmit:afd8b807b08a:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:input:onChange:4101fc3cd7e7:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:input:onChange:d59e336faf8f:1",
  "web-ui:packages/web/src/features/capabilities/AgentPluginManager.tsx:input:onChange:e17a00acf2aa:1",
  "web-controller:SessionController.launchAgent",
  "agent-tool:agent",
  "agent-tool:bash",
  "agent-tool:edit",
  "agent-tool:find",
  "agent-tool:grep",
  "agent-tool:ls",
  "agent-tool:read",
  "agent-tool:skill",
  "agent-tool:write",
  "plugin-admin:catalog.list",
  "plugin-admin:descriptor.list",
  "plugin-admin:lock.apply",
  "plugin-admin:lock.export",
  "plugin-admin:operation.cancel",
  "plugin-admin:operation.query",
  "plugin-admin:operation.wait",
  "plugin-admin:plugin.configure",
  "plugin-admin:plugin.disable",
  "plugin-admin:plugin.enable",
  "plugin-admin:plugin.install",
  "plugin-admin:plugin.refresh",
  "plugin-admin:plugin.retry",
  "plugin-admin:plugin.uninstall",
  "plugin-admin:snapshot.get",
  "plugin-admin:source.inspect",
  "server:DELETE:/admin/profile",
  "server:DELETE:/product/sessions/:id",
  "server:DELETE:/sessions/:id",
  "server:GET:/admin/actions",
  "server:GET:/admin/diagnostics",
  "server:GET:/admin/inventory",
  "server:GET:/admin/operations/:operationId",
  "server:GET:/admin/profile",
  "server:GET:/agent/actions",
  "server:GET:/api/plugins/catalog",
  "server:GET:/api/plugins/descriptors",
  "server:GET:/api/plugins/events",
  "server:GET:/api/plugins/lock",
  "server:GET:/api/plugins/snapshot",
  "server:GET:/artifacts/:id/download",
  "server:GET:/artifacts/:id/preview",
  "server:GET:/<path>@<previewId>.<browser-preview-origin>",
  "server:GET:/health",
  "server:GET:/models",
  "server:GET:/product/feed",
  "server:GET:/product/projection",
  "server:GET:/product/sessions/:id",
  "server:GET:/product/sessions/:id/feed",
  "server:GET:/product/sessions/:id/projection",
  "server:GET:/projects",
  "server:GET:/projects/:id",
  "server:GET:/projects/:id/knowledge",
  "server:GET:/projects/:id/sessions",
  "server:GET:/projects/:id/ui",
  "server:GET:/projects/:id/ui/events",
  "server:GET:/projects/:id/ui/assets/:owner/:contribution/:generation/:asset/:digest",
  "server:GET:/projects/:projectId/automations",
  "server:GET:/protocol/handshake",
  "server:GET:/search",
  "server:GET:/sessions",
  "server:GET:/sessions/:id",
  "server:GET:/sessions/:id/agent-context",
  "server:GET:/sessions/:id/artifacts",
  "server:GET:/sessions/:id/changes",
  "server:GET:/sessions/:id/children",
  "server:GET:/sessions/:id/children/:childId",
  "server:GET:/sessions/:id/events",
  "server:GET:/sessions/:id/events/history",
  "server:GET:/sessions/:id/git/branches",
  "server:GET:/sessions/:id/git/log",
  "server:GET:/sessions/:id/git/status",
  "server:GET:/sessions/:id/operations",
  "server:GET:/sessions/:id/operations/:operationId",
  "server:GET:/sessions/:id/orchestration",
  "server:GET:/sessions/:id/review",
  "server:GET:/sessions/:id/skills",
  "server:GET:/sessions/:id/sub-agent-runs",
  "server:GET:/sessions/:id/sub-agent-runs/:toolCallId",
  "server:GET:/sessions/:id/sub-agent-runs/:toolCallId/wait",
  "server:GET:/sessions/:id/workspace",
  "server:GET:/sessions/:id/workspace/download",
  "server:GET:/sessions/:id/workspace/preview",
  "server:GET:/sessions/feed",
  "server:GET:/sessions/feed/baseline",
  "server:GET:/templates",
  "server:GET:/tool-profiles",
  "server:GET:/workflows",
  "server:GET:/workspaces/directories",
  "server:HEAD:/<path>@<previewId>.<browser-preview-origin>",
  "server:PATCH:/sessions/:id",
  "server:POST:/action-proposals/:id/approve",
  "server:POST:/admin/commands",
  "server:POST:/api/plugins/actions",
  "server:POST:/product/sessions/:id/archive",
  "server:POST:/product/sessions/:id/duplicate",
  "server:POST:/product/sessions/:id/fork",
  "server:POST:/product/sessions/:id/pin",
  "server:POST:/product/sessions/:id/rename",
  "server:POST:/product/sessions/:id/restore",
  "server:POST:/product/sessions/:id/trash",
  "server:POST:/projects",
  "server:POST:/projects/:id/archive",
  "server:POST:/projects/:id/pin",
  "server:POST:/projects/:id/rename",
  "server:POST:/projects/:id/restore",
  "server:POST:/projects/:id/sessions",
  "server:POST:/projects/:id/ui/commands",
  "server:POST:/projects/:id/trash",
  "server:POST:/projects/:projectId/automations",
  "server:POST:/projects/:projectId/automations/:automationId/activate",
  "server:POST:/projects/:projectId/automations/:automationId/pause",
  "server:POST:/projects/:projectId/automations/:automationId/resume",
  "server:POST:/projects/:projectId/automations/:automationId/run-now",
  "server:POST:/projects/:projectId/automations/:automationId/update",
  "server:POST:/sessions",
  "server:POST:/sessions/:id/abort",
  "server:POST:/sessions/:id/answer",
  "server:POST:/sessions/:id/artifacts",
  "server:POST:/sessions/:id/browser-previews",
  "server:POST:/sessions/:id/children",
  "server:POST:/sessions/:id/children/:childId/interrupt",
  "server:POST:/sessions/:id/children/:childId/messages",
  "server:POST:/sessions/:id/follow-up",
  "server:POST:/sessions/:id/follow-up/:inputId/cancel",
  "server:POST:/sessions/:id/git/commit",
  "server:POST:/sessions/:id/git/discard",
  "server:POST:/sessions/:id/git/publish",
  "server:POST:/sessions/:id/git/reset",
  "server:POST:/sessions/:id/git/stage",
  "server:POST:/sessions/:id/goals",
  "server:POST:/sessions/:id/goals/:goalId/clear",
  "server:POST:/sessions/:id/goals/:goalId/complete",
  "server:POST:/sessions/:id/operations/:operationId/background",
  "server:POST:/sessions/:id/operations/:operationId/cancel",
  "server:POST:/sessions/:id/operations/:operationId/input",
  "server:POST:/sessions/:id/operations/:operationId/retry",
  "server:POST:/sessions/:id/plans",
  "server:POST:/sessions/:id/plans/:planId/approve",
  "server:POST:/sessions/:id/plans/:planId/complete",
  "server:POST:/sessions/:id/plans/:planId/request-revision",
  "server:POST:/sessions/:id/plans/:planId/steps/:stepId",
  "server:POST:/sessions/:id/plans/:planId/steps/:stepId/retry",
  "server:POST:/sessions/:id/processes",
  "server:POST:/sessions/:id/prompt",
  "server:POST:/sessions/:id/resume",
  "server:POST:/sessions/:id/steer",
  "server:POST:/sessions/:id/sub-agent-runs/:toolCallId/abort",
  "server:POST:/sessions/:id/todos",
  "server:POST:/sessions/:id/workflow-runs",
  "server:POST:/sessions/:id/workflow-runs/:workflowRunId/advance",
  "server:POST:/sessions/:id/workflow-runs/:workflowRunId/control",
  "server:POST:/sessions/:id/workspace/create",
  "server:POST:/sessions/:id/workspace/move",
  "server:POST:/sessions/:id/workspace/rename",
  "server:POST:/sessions/:id/workspace/trash",
  "server:POST:/sessions/:id/workspace/upload",
  "server:POST:/templates",
  "server:POST:/templates/:templateId/apply",
  "server:POST:/templates/:templateId/update",
  "server:POST:/workflows",
  "server:POST:/workflows/:workflowId/update",
  "web-api:CortxApiClient.abort",
  "web-api:CortxApiClient.answer",
  "web-api:CortxApiClient.cancelFollowUp",
  "web-api:CortxApiClient.createSession",
  "web-api:CortxApiClient.deleteSession",
  "web-api:CortxApiClient.followUp",
  "web-api:CortxApiClient.getEventHistory",
  "web-api:CortxApiClient.getSession",
  "web-api:CortxApiClient.getSessionBaseline",
  "web-api:CortxApiClient.listModels",
  "web-api:CortxApiClient.listSessions",
  "web-api:CortxApiClient.listSessionSkills",
  "web-api:CortxApiClient.listToolProfiles",
  "web-api:CortxApiClient.listWorkspaceDirectories",
  "web-api:CortxApiClient.prompt",
  "web-api:CortxApiClient.resume",
  "web-api:CortxApiClient.steer",
  "web-api:CortxApiClient.updateSession",
  "web-controller:SessionController.abort",
  "web-controller:SessionController.activate",
  "web-controller:SessionController.answer",
  "web-controller:SessionController.cancelFollowUp",
  "web-controller:SessionController.close",
  "web-controller:SessionController.createSession",
  "web-controller:SessionController.deactivate",
  "web-controller:SessionController.deleteSession",
  "web-controller:SessionController.listSessionSkills",
  "web-controller:SessionController.listWorkspaceDirectories",
  "web-controller:SessionController.loadOlderHistory",
  "web-controller:SessionController.recover",
  "web-controller:SessionController.refreshAssets",
  "web-controller:SessionController.resume",
  "web-controller:SessionController.send",
  "web-controller:SessionController.start",
  "web-controller:SessionController.steer",
  "web-controller:SessionController.updateActiveSession",
  "web-route:GET:/*",
  "web-ui:packages/web/src/App.tsx:AskUserDialog:onSubmit:01e484ca9678:1",
  "web-ui:packages/web/src/app/GlobalDiscovery.tsx:button:onClick:17282ee93c20:1",
  "web-ui:packages/web/src/app/GlobalDiscovery.tsx:button:onClick:be872b232022:1",
  "web-ui:packages/web/src/app/GlobalDiscovery.tsx:button:onClick:d4c7eceb9102:1",
  "web-ui:packages/web/src/app/GlobalDiscovery.tsx:div:onMouseDown:a9a24fe7d99b:1",
  "web-ui:packages/web/src/app/GlobalDiscovery.tsx:input:onChange:ec0af02696c8:1",
  "web-ui:packages/web/src/app/GlobalDiscovery.tsx:input:onKeyDown:d42698376887:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:22e889f9d188:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:3ee7096369ae:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:4f2f8d8f5f0d:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:6c3c7926a740:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:6c3c7926a740:2",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:93302903d84a:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:c138aecaf9c1:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:c7c990ba38cf:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:cecb2d473339:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:d09e3d6ebb64:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:de934a908ec2:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:ffd3c38e0b09:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:form:onSubmit:6423390e7325:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:form:onSubmit:842274acc855:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:input:onChange:1e76b3320859:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:input:onChange:41850d029abe:1",
  "web-ui:packages/web/src/app/ProductShell.tsx:ThemePreferenceControl:onChange:1f420468be2c:1",
  "web-ui:packages/web/src/components/AskUserDialog.tsx:AskUserDialogContent:onSubmit:49375cc7e8aa:1",
  "web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:20ec0c7869b3:1",
  "web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:4664da13dc7b:1",
  "web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:92489a03aad0:1",
  "web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:c338a28a8fdc:1",
  "web-ui:packages/web/src/components/AskUserDialog.tsx:Dialog.Root:onOpenChange:e5f7eabf47f1:1",
  "web-ui:packages/web/src/components/AskUserDialog.tsx:textarea:onChange:f1013cef2a89:1",
  "web-ui:packages/web/src/components/ChatView.tsx:button:onClick:26a9c7f597b6:1",
  "web-ui:packages/web/src/components/ChatView.tsx:button:onClick:3e485b540283:1",
  "web-ui:packages/web/src/components/ChatView.tsx:div:onScroll:6112bfac7b14:1",
  "web-ui:packages/web/src/components/ConnectionStatus.tsx:button:onClick:8d89b4f87f32:1",
  "web-ui:packages/web/src/components/ContextUsageButton.tsx:button:onClick:3171624a93a7:1",
  "web-ui:packages/web/src/components/ContextUsageButton.tsx:button:onClick:984937610132:1",
  "web-ui:packages/web/src/components/ContextUsageButton.tsx:button:onClick:aefc737075a9:1",
  "web-ui:packages/web/src/components/DesktopWorkspace.tsx:button:onClick:eb85e23a5c5a:1",
  "web-ui:packages/web/src/components/InspectorPanel.tsx:button:onClick:011ba2b37b9f:1",
  "web-ui:packages/web/src/components/InspectorPanel.tsx:Tabs.Root:onValueChange:0b3eae4646dc:1",
  "web-ui:packages/web/src/components/InspectorPanel.tsx:Tabs.Root:onValueChange:ee238c02232f:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:006a211035e8:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:2b11b07cc223:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:9a831f478671:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:2db13238d760:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:31d22cd12cf1:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:441b33f06dba:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:6d5bfd235ffa:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:b7e59b2f6395:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:b89c6e56d048:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:b8adb6881d16:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:cdf6ef3321db:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:e6c85ca36d53:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:e6c85ca36d53:2",
  "web-ui:packages/web/src/components/PromptInput.tsx:button:onMouseDown:d340257e95e6:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:ControlButton:onClick:6934eec3e9aa:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:PromptSelect:onChange:508393f1a1ad:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:PromptSelect:onChange:8f282ada7903:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:Select.Root:onValueChange:9cb1db1163ed:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:textarea:onChange:07e6d6eb1286:1",
  "web-ui:packages/web/src/components/PromptInput.tsx:textarea:onKeyDown:bfbb9dc15278:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:0d4f6ea8060f:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:0dea0ed9fb8d:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:3f962395ff44:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:477a4a9dc82a:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:7f8fb9f91986:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:7f8fb9f91986:2",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:80ec27742841:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:972122230578:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:d5984a81531d:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:da0fe548c98d:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:e6df4480a244:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:form:onSubmit:208041d3428d:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:form:onSubmit:75726efed86d:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:input:onChange:249620138fd0:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:input:onChange:d145dc06aff1:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:NavButton:onClick:43638864162e:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:NavButton:onClick:5c19876caf3c:1",
  "web-ui:packages/web/src/components/SessionSidebar.tsx:NavButton:onClick:8d30dabcd1b6:1",
  "web-ui:packages/web/src/components/ThinkingPanel.tsx:button:onClick:f11a687fcfa1:1",
  "web-ui:packages/web/src/components/ToolCard.tsx:Collapsible.Root:onOpenChange:1ccfb2f56b9c:1",
  "web-ui:packages/web/src/components/WorkspaceHeader.tsx:button:onClick:244056d40c51:1",
  "web-ui:packages/web/src/design-system/ResponsiveWorkbenchFrame.tsx:button:onClick:5ccc21055597:1",
  "web-ui:packages/web/src/design-system/theme.tsx:button:onClick:30a224bcf3a8:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:036c1c56b8c6:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:3658f4c7a79f:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:78af9c45efd9:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:baef7d880dd6:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:bc0639f95030:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:e9030d8eace4:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:form:onSubmit:c586ffeecd7b:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:input:onChange:555f6b3b3c98:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:textarea:onChange:88b75895c170:1",
  "web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:textarea:onChange:9a61e43b065a:1",
  "web-ui:packages/web/src/features/artifacts/ArtifactsPane.tsx:button:onClick:01dd3bce283a:1",
  "web-ui:packages/web/src/features/artifacts/ArtifactsPane.tsx:button:onClick:8163f3c95f0c:1",
  "web-ui:packages/web/src/features/artifacts/ArtifactsPane.tsx:button:onClick:9be333daf93a:1",
  "web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:0167ef7bb84d:1",
  "web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:2e45558d5723:1",
  "web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:465b07170ae1:1",
  "web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:7bdb557ab422:1",
  "web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:e0381bf25488:1",
  "web-ui:packages/web/src/features/automations/AutomationCenter.tsx:form:onSubmit:48d4cf55d20d:1",
  "web-ui:packages/web/src/features/automations/AutomationCenter.tsx:input:onChange:a169de6e089d:1",
  "web-ui:packages/web/src/features/browser/BrowserPane.tsx:button:onClick:71367db55ef2:1",
  "web-ui:packages/web/src/features/browser/BrowserPane.tsx:button:onClick:8194a3be83f0:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:46d444e9fdb3:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:4da26e2fcf85:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:647eeb8d094c:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:66678b43d08a:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:7ce124512ed8:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:93716d266160:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:a9ffb8ccdd9b:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:ed00202547ad:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:f1483d2ab366:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:fc6abc0c1f89:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:form:onSubmit:d49fa1b4fcd2:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:form:onSubmit:c157bfa6dc73:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:7be675d948ba:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:83478dc72f37:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:a9ae487ecb11:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:b69801dbd4df:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:b7af16b9cf4e:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:d35d9a2e71aa:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:select:onChange:b44fe21135cb:1",
  "web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:textarea:onChange:2d441d2e8bc8:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:form:onSubmit:154d9b07ae41:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:form:onSubmit:e966155f5256:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:b84ca83b2618:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:015d87f7be5d:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:06bc3124928c:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:1a577e7cb838:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:27fdda1309ff:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:31165aa41797:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:52e1a9eb29cc:1",
  "web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:eafc901a4f8e:1",
  "web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:119d262103dc:1",
  "web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:5e48e5c1dc4c:1",
  "web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:7a3b278f8573:1",
  "web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:a56257c01539:1",
  "web-ui:packages/web/src/features/changes/ChangesView.tsx:form:onSubmit:a374d69e277e:1",
  "web-ui:packages/web/src/features/changes/ChangesView.tsx:input:onChange:a45f54557fde:1",
  "web-ui:packages/web/src/features/changes/ChangesView.tsx:select:onChange:84f940e79bae:1",
  "web-ui:packages/web/src/features/changes/DiffFile.tsx:button:onClick:13cd8943037d:1",
  "web-ui:packages/web/src/features/changes/DiffFile.tsx:button:onClick:1c2a9bbb9f51:1",
  "web-ui:packages/web/src/features/changes/DiffFile.tsx:button:onClick:4e9fbc620dae:1",
  "web-ui:packages/web/src/features/changes/DiffFile.tsx:button:onClick:c40459fb9f2c:1",
  "web-ui:packages/web/src/features/composer/AttachmentTray.tsx:button:onClick:6c07103858d4:1",
  "web-ui:packages/web/src/features/composer/AttachmentTray.tsx:button:onClick:714c53996ab4:1",
  "web-ui:packages/web/src/features/composer/AttachmentTray.tsx:button:onClick:d2bb83f70e65:1",
  "web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:33791651c31e:1",
  "web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:3ab54132b40c:1",
  "web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:40109ee8b90e:1",
  "web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:81a3f757d212:1",
  "web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:88891aaf1b04:1",
  "web-ui:packages/web/src/features/conversation/ConversationTurns.tsx:button:onClick:e68075589ddb:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:065ce5a8d5e4:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:185e0b54f96a:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:2be68a0b092e:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:454606f6350c:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:8342a24bd83b:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:84d430d0d269:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:95fdd9727321:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:ab42c3699e88:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:bd020b476259:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:e4843e85b273:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:f0b9c25b6422:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:input:onChange:54af2b355dab:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:input:onChange:7c5ce636acb6:1",
  "web-ui:packages/web/src/features/files/FilesPane.tsx:input:onChange:a0c900b89748:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:button:onClick:3f775ff134dc:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:button:onClick:afc380e6318b:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:button:onClick:ffd85e15d06a:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:form:onSubmit:38d60289f3d9:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:form:onSubmit:88be40ea2e65:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:input:onChange:4d26bcf55f54:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:input:onChange:d25f4919f6fe:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:input:onChange:f18163d50902:1",
  "web-ui:packages/web/src/features/home/HomeScreen.tsx:select:onChange:48cee5024087:1",
  "web-ui:packages/web/src/features/jobs/JobsPane.tsx:button:onClick:5c2497c1ff40:1",
  "web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:479b2fd94ebc:1",
  "web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:4f676ff27ec2:1",
  "web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:598c61856b64:1",
  "web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:6de74c1c0955:1",
  "web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:8b8dbba851e1:1",
  "web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:dafb51b6a0a3:1",
  "web-ui:packages/web/src/features/knowledge/KnowledgePane.tsx:button:onClick:64c5e9bffb47:1",
  "web-ui:packages/web/src/features/knowledge/KnowledgePane.tsx:input:onChange:f81354997f3c:1",
  "web-ui:packages/web/src/features/orchestration/OrchestrationHub.tsx:button:onClick:031c03d09f01:1",
  "web-ui:packages/web/src/features/orchestration/OrchestrationHub.tsx:button:onClick:d1a09e74dbed:1",
  "web-ui:packages/web/src/features/orchestration/OrchestrationHub.tsx:button:onClick:f98dc74b1686:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:button:onClick:0f4392f8baf6:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:button:onClick:3ea94e0e6439:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:button:onClick:5bd5eaccc518:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:button:onClick:d462854fcdd5:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:form:onSubmit:7367cc6657d6:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:form:onSubmit:af73ca6f8fc3:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:input:onChange:a140cf92448f:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:input:onChange:b1d540bbbb31:1",
  "web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:input:onChange:ecf3b6655a8e:1",
  "web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:04229f10279d:1",
  "web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:287c2c65c53c:1",
  "web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:4f775e14b6d6:1",
  "web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:5b48bcdef1d3:1",
  "web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:9dce1b7a7f22:1",
  "web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:form:onSubmit:85c2bbb7b0e0:1",
  "web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:input:onChange:de681309eeb9:1",
  "web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:0c60ac4734c8:1",
  "web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:0c60ac4734c8:2",
  "web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:40648e4a897f:1",
  "web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:711f4f2d864b:1",
  "web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:9cb83f6c0d51:1",
  "web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:b8856f6de6db:1",
  "web-ui:packages/web/src/features/search/SearchPane.tsx:button:onClick:53ba7cf58e4f:1",
  "web-ui:packages/web/src/features/search/SearchPane.tsx:button:onClick:64bd2f1df573:1",
  "web-ui:packages/web/src/features/search/SearchPane.tsx:form:onSubmit:0e578b70c40a:1",
  "web-ui:packages/web/src/features/search/SearchPane.tsx:input:onChange:4e0432645f90:1",
  "web-ui:packages/web/src/features/search/SearchPane.tsx:input:onChange:5682f81068df:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:25a9b4d96410:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:4adfcbdaf348:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:59a6662218f3:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:7e42738d7d1d:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:9004d60b5697:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:b1d2f6c56334:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:c5e61c5981c0:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:df91bf5f2a2a:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:f97701d51b29:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:button:onClick:621a1538c324:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:button:onClick:8048b75f2c50:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:form:onSubmit:2c6039334882:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:form:onSubmit:98135d2111dd:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:form:onSubmit:a87899d3e843:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:input:onChange:c63462fde5b2:1",
  "web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:select:onChange:a0ff66f50e60:1",
  "web-ui:packages/web/src/features/settings/AdminSurface.tsx:button:onClick:27a1b7b1b9c0:1",
  "web-ui:packages/web/src/features/settings/AdminSurface.tsx:button:onClick:73d2b1ca96b1:1",
  "web-ui:packages/web/src/features/settings/AdminSurface.tsx:button:onClick:a698f65e32f7:1",
  "web-ui:packages/web/src/features/settings/AdminSurface.tsx:button:onClick:e901346ddb14:1",
  "web-ui:packages/web/src/features/settings/AdminSurface.tsx:ScopeButton:onClick:1394dd1f6c37:1",
  "web-ui:packages/web/src/features/settings/AdminSurface.tsx:ScopeButton:onClick:bf79b1466744:1",
  "web-ui:packages/web/src/features/settings/AdminSurface.tsx:ScopeButton:onClick:e8a8a1392c1b:1",
  "web-ui:packages/web/src/features/settings/SettingsCenter.tsx:button:onClick:5448a8a0c5db:1",
  "web-ui:packages/web/src/features/settings/SettingsCenter.tsx:form:onSubmit:db6fe75439e2:1",
  "web-ui:packages/web/src/features/settings/SettingsCenter.tsx:input:onChange:30adc96ca0a9:1",
  "web-ui:packages/web/src/features/settings/SettingsCenter.tsx:input:onChange:7001b809613f:1",
  "web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:button:onClick:5afce866cf04:1",
  "web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:button:onClick:8f8911561c68:1",
  "web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:form:onSubmit:085126b2e86f:1",
  "web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:form:onSubmit:72a617975b45:1",
  "web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:input:onChange:6f1989c25ac9:1",
  "web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:input:onChange:890f00a228ec:1",
  "web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:select:onChange:f40b5f4b3f85:1",
  "web-ui:packages/web/src/features/terminal/TerminalPane.tsx:form:onSubmit:481182e419c8:1",
  "web-ui:packages/web/src/features/terminal/TerminalPane.tsx:form:onSubmit:b1c4e72046be:1",
  "web-ui:packages/web/src/features/terminal/TerminalPane.tsx:form:onSubmit:ee63cedcc0ae:1",
  "web-ui:packages/web/src/features/terminal/TerminalPane.tsx:input:onChange:1a33bba15df0:1",
  "web-ui:packages/web/src/features/terminal/TerminalPane.tsx:input:onChange:4c33c672a2b7:1",
  "web-ui:packages/web/src/features/terminal/TerminalPane.tsx:input:onChange:7b028cbb6b5e:1",
  "web-ui:packages/web/src/features/workbench/WorkspaceResourcePane.tsx:button:onClick:517729a08dc0:1",
  "web-ui:packages/web/src/workbench/WorkbenchFrame.tsx:button:onClick:8394be16467e:1",
  "web-ui:packages/web/src/workbench/WorkbenchFrame.tsx:button:onClick:ae1a84f5c692:1",
  "web-ui:packages/web/src/workbench/WorkbenchFrame.tsx:button:onClick:ed6c7e63f47d:1",
] as const;

interface ActionMetadata {
  useCaseId: string;
  uiDestination: string;
  agentClass: AgentActionClass;
  effect: EffectClass;
  egress: EgressClass;
  owningUnit: OwningUnit;
  migrationDestination: string;
}

const ROUTE_USE_CASES: Record<string, string> = {
  'GET:/projects/:id/ui': 'uc.plugin.ui-directory.get',
  'GET:/projects/:id/ui/events': 'uc.plugin.ui-directory.subscribe',
  'GET:/projects/:id/ui/assets/:owner/:contribution/:generation/:asset/:digest': 'uc.plugin.ui-asset.get',
  'POST:/projects/:id/ui/commands': 'uc.plugin.ui-command.execute',
  'DELETE:/admin/profile': 'uc.admin.profile.delete',
  'DELETE:/product/sessions/:id': 'uc.session.delete',
  'GET:/admin/actions': 'uc.admin.action-catalog',
  'GET:/admin/diagnostics': 'uc.admin.diagnostics.read',
  'GET:/admin/inventory': 'uc.admin.inventory.read',
  'GET:/admin/operations/:operationId': 'uc.admin.operation.read',
  'GET:/admin/profile': 'uc.admin.profile.read',
  'POST:/admin/commands': 'uc.admin.command.execute',
  'DELETE:/sessions/:id': 'uc.session.delete',
  'GET:/agents': 'uc.agent-resource.list',
  'GET:/agent-plugins': 'uc.agent-plugin.list',
  'POST:/agents/launch': 'uc.agent-resource.launch',
  'POST:/agent-plugins/install': 'uc.agent-plugin.install',
  'PATCH:/agent-plugins/:id': 'uc.agent-plugin.manage',
  'POST:/agent-plugins/:id/update': 'uc.agent-plugin.update',
  'DELETE:/agent-plugins/:id': 'uc.agent-plugin.uninstall',
  'GET:/agent/actions': 'uc.agent.action-catalog',
  'GET:/api/plugins/catalog': 'uc.plugin.catalog.list',
  'GET:/api/plugins/descriptors': 'uc.plugin.descriptor.list',
  'GET:/api/plugins/events': 'uc.plugin.event.subscribe',
  'GET:/api/plugins/lock': 'uc.plugin.lock.export',
  'GET:/api/plugins/snapshot': 'uc.plugin.snapshot.get',
  'GET:/health': 'uc.server.health.get',
  'GET:/models': 'uc.model.list',
  'GET:/protocol/handshake': 'uc.server.protocol.handshake',
  'GET:/product/feed': 'uc.product.feed.subscribe',
  'GET:/product/projection': 'uc.product.projection.get',
  'GET:/product/sessions/:id': 'uc.session.read',
  'GET:/product/sessions/:id/feed': 'uc.session.feed.subscribe',
  'GET:/product/sessions/:id/projection': 'uc.session.projection.get',
  'GET:/sessions': 'uc.session.list',
  'GET:/sessions/:id': 'uc.session.get',
  'GET:/sessions/:id/sub-agent-runs': 'uc.sub-agent-run.list',
  'GET:/sessions/:id/sub-agent-runs/:toolCallId': 'uc.sub-agent-run.get',
  'GET:/sessions/:id/sub-agent-runs/:toolCallId/wait': 'uc.sub-agent-run.wait',
  'GET:/sessions/:id/events': 'uc.session.event.subscribe',
  'GET:/sessions/:id/events/history': 'uc.session.history.list',
  'GET:/sessions/:id/skills': 'uc.skill.list-session',
  'GET:/sessions/feed': 'uc.session.summary.subscribe',
  'GET:/sessions/feed/baseline': 'uc.session.summary.baseline',
  'GET:/tool-profiles': 'uc.tool-profile.list',
  'GET:/workspaces/directories': 'uc.workspace.directory.list',
  'PATCH:/sessions/:id': 'uc.session.update',
  'POST:/api/plugins/actions': 'uc.plugin.action.execute',
  'POST:/sessions': 'uc.session.create',
  'POST:/sessions/:id/abort': 'uc.session.abort',
  'POST:/sessions/:id/answer': 'uc.session.answer-interaction',
  'POST:/sessions/:id/sub-agent-runs/:toolCallId/abort': 'uc.sub-agent-run.abort',
  'POST:/sessions/:id/follow-up': 'uc.session.follow-up',
  'POST:/sessions/:id/follow-up/:inputId/cancel': 'uc.session.follow-up.cancel',
  'POST:/sessions/:id/prompt': 'uc.session.prompt',
  'POST:/sessions/:id/resume': 'uc.session.resume',
  'POST:/sessions/:id/steer': 'uc.session.steer',
  'GET:/projects': 'uc.project.list',
  'GET:/projects/:id': 'uc.project.read',
  'GET:/projects/:id/knowledge': 'uc.knowledge.read',
  'GET:/projects/:id/sessions': 'uc.session.list-project',
  'GET:/search': 'uc.search.scoped',
  'GET:/artifacts/:id/download': 'uc.artifact.download',
  'GET:/artifacts/:id/preview': 'uc.artifact.preview',
  'GET:/sessions/:id/agent-context': 'uc.child-session.context',
  'GET:/sessions/:id/children': 'uc.child-session.list',
  'GET:/sessions/:id/children/:childId': 'uc.child-session.read',
  'GET:/sessions/:id/artifacts': 'uc.artifact.list',
  'GET:/sessions/:id/workspace': 'uc.workspace.list',
  'GET:/sessions/:id/workspace/download': 'uc.workspace.download',
  'GET:/sessions/:id/workspace/preview': 'uc.workspace.preview',
  'GET:/sessions/:id/changes': 'uc.changes.diff',
  'GET:/sessions/:id/git/branches': 'uc.git.branches',
  'GET:/sessions/:id/git/log': 'uc.git.log',
  'GET:/sessions/:id/git/status': 'uc.git.status',
  'GET:/sessions/:id/review': 'uc.review.summary',
  'POST:/projects': 'uc.project.create',
  'POST:/projects/:id/archive': 'uc.project.archive',
  'POST:/projects/:id/pin': 'uc.project.pin',
  'POST:/projects/:id/rename': 'uc.project.rename',
  'POST:/projects/:id/restore': 'uc.project.restore',
  'POST:/projects/:id/sessions': 'uc.session.register',
  'POST:/projects/:id/trash': 'uc.project.trash',
  'POST:/product/sessions/:id/archive': 'uc.session.archive',
  'POST:/product/sessions/:id/duplicate': 'uc.session.duplicate',
  'POST:/product/sessions/:id/fork': 'uc.session.fork',
  'POST:/product/sessions/:id/pin': 'uc.session.pin',
  'POST:/product/sessions/:id/rename': 'uc.session.rename',
  'POST:/product/sessions/:id/restore': 'uc.session.restore',
  'POST:/product/sessions/:id/trash': 'uc.session.trash',
  'POST:/sessions/:id/children': 'uc.child-session.create',
  'POST:/sessions/:id/children/:childId/interrupt': 'uc.child-session.interrupt',
  'POST:/sessions/:id/children/:childId/messages': 'uc.child-session.message',
  'POST:/sessions/:id/artifacts': 'uc.artifact.create',
  'POST:/sessions/:id/workspace/create': 'uc.workspace.create',
  'POST:/sessions/:id/workspace/move': 'uc.workspace.move',
  'POST:/sessions/:id/workspace/rename': 'uc.workspace.rename',
  'POST:/sessions/:id/workspace/trash': 'uc.workspace.trash',
  'POST:/sessions/:id/workspace/upload': 'uc.workspace.upload',
  'POST:/action-proposals/:id/approve': 'uc.git.proposal.approve',
  'POST:/sessions/:id/git/commit': 'uc.git.commit',
  'POST:/sessions/:id/git/discard': 'uc.git.discard',
  'POST:/sessions/:id/git/publish': 'uc.git.publish',
  'POST:/sessions/:id/git/reset': 'uc.git.reset',
  'POST:/sessions/:id/git/stage': 'uc.git.stage',
  'GET:/<path>@<previewId>.<browser-preview-origin>': 'uc.browser.preview.proxy',
  'HEAD:/<path>@<previewId>.<browser-preview-origin>': 'uc.browser.preview.proxy',
  'GET:/sessions/:id/operations': 'uc.process.list',
  'GET:/sessions/:id/operations/:operationId': 'uc.process.read',
  'POST:/sessions/:id/browser-previews': 'uc.browser.preview.create',
  'POST:/sessions/:id/operations/:operationId/background': 'uc.process.background',
  'POST:/sessions/:id/operations/:operationId/cancel': 'uc.process.cancel',
  'POST:/sessions/:id/operations/:operationId/input': 'uc.process.input',
  'POST:/sessions/:id/operations/:operationId/retry': 'uc.process.retry',
  'POST:/sessions/:id/processes': 'uc.process.start',
  'GET:/projects/:projectId/automations': 'uc.automation.list',
  'GET:/sessions/:id/orchestration': 'uc.orchestration.session-context',
  'GET:/templates': 'uc.template.list',
  'GET:/workflows': 'uc.workflow.list',
  'POST:/projects/:projectId/automations': 'uc.automation.create',
  'POST:/projects/:projectId/automations/:automationId/activate': 'uc.automation.activate',
  'POST:/projects/:projectId/automations/:automationId/pause': 'uc.automation.pause',
  'POST:/projects/:projectId/automations/:automationId/resume': 'uc.automation.resume',
  'POST:/projects/:projectId/automations/:automationId/run-now': 'uc.automation.run-now',
  'POST:/projects/:projectId/automations/:automationId/update': 'uc.automation.update',
  'POST:/sessions/:id/goals': 'uc.goal.put',
  'POST:/sessions/:id/goals/:goalId/clear': 'uc.goal.clear',
  'POST:/sessions/:id/goals/:goalId/complete': 'uc.goal.complete',
  'POST:/sessions/:id/plans': 'uc.plan.put',
  'POST:/sessions/:id/plans/:planId/approve': 'uc.plan.review.approve',
  'POST:/sessions/:id/plans/:planId/complete': 'uc.plan.complete',
  'POST:/sessions/:id/plans/:planId/request-revision': 'uc.plan.review.request-revision',
  'POST:/sessions/:id/plans/:planId/steps/:stepId': 'uc.plan.step.update',
  'POST:/sessions/:id/plans/:planId/steps/:stepId/retry': 'uc.plan.step.retry',
  'POST:/sessions/:id/todos': 'uc.todo.put',
  'POST:/sessions/:id/workflow-runs': 'uc.workflow.run.start',
  'POST:/sessions/:id/workflow-runs/:workflowRunId/advance': 'uc.workflow.run.advance',
  'POST:/sessions/:id/workflow-runs/:workflowRunId/control': 'uc.workflow.run.control',
  'POST:/templates': 'uc.template.create',
  'POST:/templates/:templateId/apply': 'uc.template.apply',
  'POST:/templates/:templateId/update': 'uc.template.update',
  'POST:/workflows': 'uc.workflow.create',
  'POST:/workflows/:workflowId/update': 'uc.workflow.update',
};

const IMPLEMENTED_U4_PRODUCT_USE_CASES = new Set([
  'uc.project.archive',
  'uc.project.create',
  'uc.project.list',
  'uc.project.pin',
  'uc.project.read',
  'uc.project.rename',
  'uc.project.restore',
  'uc.project.trash',
  'uc.session.archive',
  'uc.session.create',
  'uc.session.duplicate',
  'uc.session.fork',
  'uc.session.list',
  'uc.session.list-project',
  'uc.session.pin',
  'uc.session.read',
  'uc.session.register',
  'uc.session.rename',
  'uc.session.restore',
  'uc.session.trash',
  'uc.session.delete',
]);

const IMPLEMENTED_U4_WEB_USE_CASES = new Set([
  'uc.client.session.deactivate',
  'uc.project.select',
  'uc.session.select',
]);

const IMPLEMENTED_U5_PROJECTION_USE_CASES = new Set([
  'uc.product.feed.subscribe',
  'uc.product.projection.get',
  'uc.session.summary.baseline',
  'uc.session.summary.subscribe',
  'uc.session.feed.subscribe',
  'uc.session.projection.get',
]);

const IMPLEMENTED_U6_WORKSPACE_USE_CASES = new Set([
  'uc.workspace.bash',
  'uc.workspace.edit',
  'uc.workspace.find',
  'uc.workspace.grep',
  'uc.workspace.ls',
  'uc.workspace.read',
  'uc.workspace.write',
]);

const IMPLEMENTED_U7_DOMAIN_USE_CASES = new Set([
  'uc.artifact.create',
  'uc.artifact.download',
  'uc.artifact.list',
  'uc.artifact.preview',
  'uc.knowledge.read',
  'uc.search.scoped',
  'uc.workspace.create',
  'uc.workspace.download',
  'uc.workspace.list',
  'uc.workspace.move',
  'uc.workspace.preview',
  'uc.workspace.rename',
  'uc.workspace.save',
  'uc.workspace.trash',
  'uc.workspace.upload',
]);

const IMPLEMENTED_U7_WEB_USE_CASES = new Set([
  'uc.knowledge.filter',
  'uc.knowledge.navigate',
  'uc.search.result.open',
  'uc.workbench.resource.close',
  'uc.workbench.resource.refresh',
  'uc.workbench.resource.retry',
]);

const U7_WORKSPACE_MUTATION_USE_CASES = new Set([
  'uc.workspace.create',
  'uc.workspace.move',
  'uc.workspace.rename',
  'uc.workspace.save',
  'uc.workspace.trash',
  'uc.workspace.upload',
]);

const U7_READ_USE_CASES = new Set([
  'uc.artifact.download',
  'uc.artifact.list',
  'uc.artifact.preview',
  'uc.knowledge.read',
  'uc.search.scoped',
  'uc.workspace.download',
  'uc.workspace.list',
  'uc.workspace.preview',
  'uc.workbench.resource.refresh',
  'uc.workbench.resource.retry',
]);

const U7_CONFORMANCE_TESTS = [
  'packages/runtime/tests/workbench-domain.test.ts',
  'packages/server/tests/workbench-routes.test.ts',
  'packages/client/tests/workbench-controller.test.ts',
  'packages/web/tests/workbench-http-transport.test.ts',
  'packages/web/tests/workbench-panes.test.tsx',
] as const;

const MIGRATED_U7_REFERENCE_USE_CASES: Record<string, readonly string[]> = {
  'uc.artifact.inspect': ['uc.artifact.list', 'uc.artifact.preview', 'uc.artifact.download'],
  'uc.file.read': ['uc.workspace.preview', 'uc.workspace.download'],
  'uc.file.tree.browse': ['uc.workspace.list'],
  'uc.knowledge.generate': ['uc.knowledge.read'],
  'uc.search.conversation': ['uc.search.scoped'],
  'uc.search.session-query': ['uc.search.scoped'],
};

const IMPLEMENTED_U8_DOMAIN_USE_CASES = new Set([
  'uc.changes.diff',
  'uc.git.branches',
  'uc.git.commit',
  'uc.git.discard',
  'uc.git.log',
  'uc.git.proposal.approve',
  'uc.git.publish',
  'uc.git.reset',
  'uc.git.stage',
  'uc.git.status',
  'uc.review.summary',
]);

const IMPLEMENTED_U8_WEB_USE_CASES = new Set([
  'uc.changes.commit-message.edit',
  'uc.changes.diff-layout.select',
  'uc.changes.diff.expand',
  'uc.changes.file.open',
  'uc.changes.turn.open',
  'uc.review.continue',
  'uc.review.export',
  'uc.review.inspect',
]);

const U8_READ_USE_CASES = new Set([
  'uc.changes.diff',
  'uc.git.branches',
  'uc.git.log',
  'uc.git.status',
  'uc.review.summary',
]);

const U8_PROPOSAL_USE_CASES = new Set(['uc.git.commit', 'uc.git.discard', 'uc.git.publish']);
const U8_HUMAN_ONLY_USE_CASES = new Set(['uc.git.proposal.approve', 'uc.git.reset']);

const U8_CONFORMANCE_TESTS = [
  'packages/runtime/tests/changes-domain.test.ts',
  'packages/server/tests/workbench-routes.test.ts',
  'packages/client/tests/changes-controller.test.ts',
  'packages/web/tests/workbench-http-transport.test.ts',
  'packages/web/tests/changes-panes.test.tsx',
  '../cortx-plugins/workspace-tools/test/git-service.test.ts',
] as const;

const MIGRATED_U8_REFERENCE_USE_CASES: Record<string, readonly string[]> = {
  'uc.review.start': ['uc.review.summary'],
  'uc.session.rewind.preview': ['uc.changes.diff'],
  'uc.session.rewind.apply': ['uc.git.discard'],
  'uc.change.diff.review': ['uc.changes.diff'],
  'uc.git.status': ['uc.git.status'],
  'uc.git.commit': ['uc.git.commit'],
  'uc.git.push': ['uc.git.publish'],
};

const IMPLEMENTED_U9_DOMAIN_USE_CASES = new Set([
  'uc.browser.preview.create',
  'uc.browser.preview.proxy',
  'uc.process.background',
  'uc.process.cancel',
  'uc.process.input',
  'uc.process.list',
  'uc.process.read',
  'uc.process.retry',
  'uc.process.start',
]);

const IMPLEMENTED_U9_WEB_USE_CASES = new Set([
  'uc.browser.preview.clear',
  'uc.browser.preview.url.edit',
  'uc.process.command.edit',
  'uc.process.continue-in-chat',
  'uc.process.input.edit',
  'uc.process.output.copy',
]);

const U9_READ_USE_CASES = new Set([
  'uc.browser.preview.proxy',
  'uc.process.list',
  'uc.process.read',
]);

const U9_PROPOSAL_USE_CASES = new Set([
  'uc.browser.preview.create',
  'uc.process.input',
  'uc.process.retry',
  'uc.process.start',
]);

const U9_HUMAN_ONLY_USE_CASES = new Set(['uc.process.cancel']);

const U9_CONFORMANCE_TESTS = [
  'packages/sdk/tests/u9-operations.test.ts',
  'packages/sdk/tests/u9-browser.test.ts',
  'packages/runtime/tests/u9-process-domain.test.ts',
  'packages/runtime/tests/u9-browser-preview.test.ts',
  'packages/server/tests/u9-server.test.ts',
  'packages/client/tests/operations-controller.test.ts',
  'packages/web/tests/u9-operations-panes.test.tsx',
  '../cortx-plugins/workspace-tools/test/u9-process-service.test.ts',
  '../cortx-plugins/workspace-tools/test/u9-browser-service.test.ts',
  '../cortx-plugins/workspace-tools/test/process-tree.test.ts',
] as const;

const MIGRATED_U9_REFERENCE_USE_CASES: Record<string, readonly string[]> = {
  'uc.browser.preview': ['uc.browser.preview.create', 'uc.browser.preview.proxy'],
  'uc.job.manage': ['uc.process.list', 'uc.process.read', 'uc.process.cancel', 'uc.process.retry'],
  'uc.job.terminal.manage': ['uc.process.list', 'uc.process.read', 'uc.process.background', 'uc.process.cancel'],
  'uc.terminal.command.run': ['uc.process.start', 'uc.process.read', 'uc.process.input', 'uc.process.cancel'],
  'uc.terminal.manage': ['uc.process.start', 'uc.process.list', 'uc.process.read', 'uc.process.input', 'uc.process.cancel'],
};

const IMPLEMENTED_U10_DOMAIN_USE_CASES = new Set([
  'uc.automation.activate',
  'uc.automation.create',
  'uc.automation.list',
  'uc.automation.pause',
  'uc.automation.resume',
  'uc.automation.run-now',
  'uc.automation.update',
  'uc.goal.clear',
  'uc.goal.complete',
  'uc.goal.put',
  'uc.orchestration.session-context',
  'uc.plan.complete',
  'uc.plan.put',
  'uc.plan.review.approve',
  'uc.plan.review.request-revision',
  'uc.plan.step.retry',
  'uc.plan.step.update',
  'uc.template.apply',
  'uc.template.create',
  'uc.template.list',
  'uc.template.update',
  'uc.todo.put',
  'uc.workflow.create',
  'uc.workflow.list',
  'uc.workflow.run.advance',
  'uc.workflow.run.control',
  'uc.workflow.run.start',
  'uc.workflow.update',
]);

const IMPLEMENTED_U10_WEB_USE_CASES = new Set([
  'uc.automation.draft.name.edit',
  'uc.goal.draft.title.edit',
  'uc.orchestration.close',
  'uc.orchestration.open',
  'uc.orchestration.tab.select',
  'uc.plan.draft.step-title.edit',
  'uc.plan.draft.title.edit',
  'uc.template.draft.name.edit',
  'uc.template.draft.scope.select',
  'uc.template.search-query.edit',
  'uc.workflow.draft.name.edit',
]);

const U10_READ_USE_CASES = new Set([
  'uc.automation.list',
  'uc.orchestration.session-context',
  'uc.template.list',
  'uc.workflow.list',
]);

const U10_HUMAN_ONLY_USE_CASES = new Set([
  'uc.automation.activate',
  'uc.automation.create',
  'uc.automation.pause',
  'uc.automation.resume',
  'uc.automation.run-now',
  'uc.automation.update',
  'uc.plan.review.approve',
]);

const U10_CONFORMANCE_TESTS = [
  'packages/runtime/tests/u10-orchestration.test.ts',
  'packages/server/tests/u10-orchestration-routes.test.ts',
  'packages/client/tests/orchestration-controller.test.ts',
  'packages/web/tests/u10-orchestration-http.test.ts',
  'packages/web/tests/u10-orchestration-ui.test.tsx',
] as const;

const MIGRATED_U10_REFERENCE_USE_CASES: Record<string, readonly string[]> = {
  'uc.automation.schedule': ['uc.automation.create', 'uc.automation.activate', 'uc.automation.update', 'uc.automation.run-now', 'uc.automation.resume', 'uc.automation.list'],
  'uc.goal.manage': ['uc.goal.put', 'uc.goal.complete', 'uc.goal.clear', 'uc.orchestration.session-context'],
  'uc.plan.manage': ['uc.plan.put', 'uc.plan.review.request-revision', 'uc.plan.review.approve', 'uc.plan.step.update', 'uc.plan.step.retry', 'uc.plan.complete'],
  'uc.template.command.manage': ['uc.template.create', 'uc.template.update', 'uc.template.list', 'uc.template.apply'],
  'uc.todo.manage': ['uc.todo.put', 'uc.orchestration.session-context'],
  'uc.workflow.manage': ['uc.workflow.create', 'uc.workflow.update', 'uc.workflow.list'],
  'uc.workflow.run': ['uc.workflow.run.start', 'uc.workflow.run.advance', 'uc.workflow.run.control', 'uc.orchestration.session-context'],
};

const IMPLEMENTED_U11_DOMAIN_USE_CASES = new Set([
  'uc.agent.action-catalog',
  'uc.child-session.context',
  'uc.child-session.create',
  'uc.child-session.interrupt',
  'uc.child-session.list',
  'uc.child-session.message',
  'uc.child-session.read',
  'uc.sub-agent-run.abort',
  'uc.sub-agent-run.get',
  'uc.sub-agent-run.list',
  'uc.sub-agent-run.wait',
]);

const IMPLEMENTED_U11_WEB_USE_CASES = new Set([
  'uc.child-agent.close',
  'uc.child-agent.open',
  'uc.child-session.draft.message.edit',
  'uc.child-session.draft.prompt.edit',
  'uc.child-session.draft.title.edit',
  'uc.child-session.navigate',
  'uc.child-session.select',
]);

const U11_READ_USE_CASES = new Set([
  'uc.agent.action-catalog',
  'uc.child-session.context',
  'uc.child-session.list',
  'uc.child-session.read',
  'uc.sub-agent-run.get',
  'uc.sub-agent-run.list',
  'uc.sub-agent-run.wait',
]);

const U11_CONFORMANCE_TESTS = [
  'packages/runtime/tests/u11-child-agent-domain.test.ts',
  'packages/server/tests/u11-child-agent-routes.test.ts',
  'packages/client/tests/u11-agents-controller.test.ts',
  'packages/web/tests/u11-agents-http.test.ts',
  'packages/web/tests/u11-agents-ui.test.tsx',
] as const;

const MIGRATED_U11_REFERENCE_USE_CASES: Record<string, readonly string[]> = {
  'uc.child-agent.manage': ['uc.child-session.create', 'uc.child-session.list', 'uc.child-session.read', 'uc.child-session.context'],
  'uc.child-agent.control': ['uc.child-session.message', 'uc.child-session.interrupt'],
};

const IMPLEMENTED_U12_DOMAIN_USE_CASES = new Set([
  'uc.admin.action-catalog',
  'uc.admin.capability.delete',
  'uc.admin.capability.toggle',
  'uc.admin.capability.upsert',
  'uc.admin.command.execute',
  'uc.admin.diagnostics.read',
  'uc.admin.inventory.read',
  'uc.admin.operation.read',
  'uc.admin.plugin.lifecycle',
  'uc.admin.profile.delete',
  'uc.admin.profile.read',
  'uc.admin.provider.configure',
  'uc.admin.provider.secret.revoke',
  'uc.admin.provider.secret.rotate',
  'uc.admin.provider.validate',
  'uc.admin.setting.reset',
  'uc.admin.setting.set',
]);

const IMPLEMENTED_U12_WEB_USE_CASES = new Set([
  'uc.admin.capability.draft.edit',
  'uc.admin.capability.filter',
  'uc.admin.capability.panel.toggle',
  'uc.admin.provider.draft.edit',
  'uc.admin.scope.select',
  'uc.admin.setting.draft.edit',
  'uc.admin.setting.section.select',
  'uc.admin.surface.close',
  'uc.admin.surface.open',
]);

const U12_READ_USE_CASES = new Set([
  'uc.admin.action-catalog',
  'uc.admin.diagnostics.read',
  'uc.admin.inventory.read',
  'uc.admin.operation.read',
  'uc.admin.profile.read',
]);

const U12_HUMAN_ONLY_USE_CASES = new Set([
  'uc.admin.capability.delete',
  'uc.admin.profile.delete',
  'uc.admin.provider.configure',
  'uc.admin.provider.secret.revoke',
  'uc.admin.provider.secret.rotate',
]);

const U12_PROPOSAL_USE_CASES = new Set([
  'uc.admin.capability.toggle',
  'uc.admin.capability.upsert',
  'uc.admin.plugin.lifecycle',
  'uc.admin.setting.reset',
  'uc.admin.setting.set',
]);

const U12_CONFORMANCE_TESTS = [
  'packages/runtime/tests/u12-admin-domain.test.ts',
  'packages/runtime/tests/u12-plugin-worker.test.ts',
  'packages/server/tests/u12-admin-catalog.test.ts',
  'packages/server/tests/u12-admin-routes.test.ts',
  'packages/client/tests/u12-admin-controller.test.ts',
  'packages/web/tests/u12-admin-http.test.ts',
  'packages/web/tests/u12-admin-ui.test.tsx',
] as const;

const MIGRATED_U12_REFERENCE_USE_CASES: Record<string, readonly string[]> = {
  'uc.agent-preset.manage': ['uc.admin.inventory.read'],
  'uc.compatibility.update-guidance': ['uc.admin.diagnostics.read'],
  'uc.connector.manage': ['uc.admin.inventory.read', 'uc.admin.capability.upsert', 'uc.admin.capability.toggle', 'uc.admin.capability.delete'],
  'uc.mcp.manage': ['uc.admin.inventory.read', 'uc.admin.capability.upsert', 'uc.admin.capability.toggle', 'uc.admin.capability.delete'],
  'uc.model.catalog.list': ['uc.admin.inventory.read'],
  'uc.model.provider.configure': ['uc.admin.provider.configure', 'uc.admin.provider.validate', 'uc.admin.inventory.read'],
  'uc.model.select': ['uc.admin.inventory.read', 'uc.admin.setting.set', 'uc.admin.setting.reset'],
  'uc.permission.profile.select': ['uc.admin.inventory.read', 'uc.admin.setting.set', 'uc.admin.setting.reset'],
  'uc.plugin.inventory': ['uc.admin.inventory.read', 'uc.admin.diagnostics.read'],
  'uc.plugin.manage': ['uc.admin.inventory.read', 'uc.admin.plugin.lifecycle', 'uc.admin.capability.delete'],
  'uc.server-profile.remote-control': ['uc.admin.profile.read', 'uc.admin.inventory.read'],
  'uc.server-profile.remote-workspace': ['uc.admin.profile.read', 'uc.admin.inventory.read'],
  'uc.skill.catalog.list': ['uc.admin.inventory.read'],
  'uc.skill.manage': ['uc.admin.inventory.read'],
  'uc.session.execution-settings.update': ['uc.admin.inventory.read', 'uc.admin.setting.set', 'uc.admin.setting.reset'],
  'uc.web.plugin-slot.contribute': ['uc.admin.capability.upsert', 'uc.admin.inventory.read'],
};

const IMPLEMENTED_U14_WEB_USE_CASES = new Set([
  'uc.activity.center.open',
  'uc.composer.action.execute',
  'uc.composer.attachment.add',
  'uc.composer.attachment.menu',
  'uc.composer.attachment.remove',
  'uc.conversation.group.toggle',
  'uc.discovery.close',
  'uc.discovery.open',
  'uc.discovery.query.edit',
  'uc.discovery.result.open',
  'uc.server-profile.switch',
  'uc.shell.navigate',
  'uc.shortcut.help.open',
  'uc.ui.session-lifecycle-action.presentation',
  'uc.ui.session-lifecycle-dialog.presentation',
  'uc.ui.session-rename-draft.presentation',
  'uc.ui.session-trash-policy.presentation',
  'uc.workbench.area.open',
]);

const ADDITIONAL_REQUIREMENT_EVIDENCE: Readonly<Record<string, readonly string[]>> = {
  'uc.session.archive': ['R21', 'R32'],
  'uc.session.duplicate': ['R21'],
  'uc.session.fork': ['R21', 'R30', 'R31', 'R37', 'R60'],
  'uc.session.restore': ['R21', 'R32'],
  'uc.session.trash': ['R21', 'R32'],
  'uc.session.rename': ['R21'],
  'uc.session.pin': ['R21'],
  'uc.ui.session-lifecycle-action.presentation': ['R21', 'R32'],
  'uc.ui.session-lifecycle-dialog.presentation': ['R21', 'R32'],
  'uc.ui.session-rename-draft.presentation': ['R21'],
  'uc.ui.session-trash-policy.presentation': ['R32'],
  'uc.conversation.group.toggle': ['R34', 'R35', 'R36', 'R38', 'R46'],
  'uc.composer.action.execute': ['R43', 'R46'],
  'uc.activity.center.open': ['R45'],
  'uc.shell.navigate': ['R88', 'R89', 'R90'],
};

const ADDITIONAL_TEST_EVIDENCE: Readonly<Record<string, readonly string[]>> = {
  'uc.workspace.save': ['packages/server/tests/workspace-openapi.test.ts', 'packages/web/e2e/files-browser.ts', '../cortx-plugins/workspace-tools/test/file-save.test.ts'],
  'uc.knowledge.read': ['packages/web/e2e/knowledge-browser.ts'],
  'uc.project.lifecycle.execute': ['packages/web/e2e/projects-browser.ts', 'packages/web/tests/product-workspace-controller.test.ts'],
  'uc.session.lifecycle.execute': ['packages/web/e2e/sessions-browser.ts', 'packages/web/tests/product-workspace-controller.test.ts'],
  'uc.client.live-updates.observe': ['packages/client/tests/session-receipts.test.ts', 'packages/web/e2e/composer-browser.ts'],
  'uc.client.connection.recover': ['packages/web/tests/product-workspace-controller.test.ts', 'packages/web/e2e/composer-browser.ts'],
  'uc.client.extension-connection.recover': ['packages/client/tests/web-extension.test.ts', 'packages/web/e2e/extensions-browser.ts'],
  'uc.session.archive': ['packages/web/tests/u14-product-shell.test.tsx', 'packages/web/tests/product-workspace-controller.test.ts'],
  'uc.session.duplicate': ['packages/runtime/tests/runtime.test.ts', 'packages/runtime/tests/product-domain.test.ts', 'packages/server/tests/product-routes.test.ts', 'packages/client/tests/product-controller.test.ts', 'packages/web/tests/product-http-transport.test.ts', 'packages/web/tests/product-workspace-controller.test.ts', 'packages/web/tests/u14-product-shell.test.tsx'],
  'uc.session.fork': ['packages/runtime/tests/runtime.test.ts', 'packages/runtime/tests/product-domain.test.ts', 'packages/server/tests/product-routes.test.ts', 'packages/client/tests/product-controller.test.ts', 'packages/web/tests/product-http-transport.test.ts', 'packages/web/tests/product-workspace-controller.test.ts', 'packages/web/tests/u14-product-shell.test.tsx'],
  'uc.session.restore': ['packages/web/tests/u14-product-shell.test.tsx', 'packages/web/tests/product-workspace-controller.test.ts'],
  'uc.session.trash': ['packages/web/tests/u14-product-shell.test.tsx', 'packages/web/tests/product-workspace-controller.test.ts'],
  'uc.session.rename': ['packages/web/tests/u14-product-shell.test.tsx', 'packages/web/tests/product-workspace-controller.test.ts'],
  'uc.session.pin': ['packages/web/tests/u14-product-shell.test.tsx', 'packages/web/tests/product-workspace-controller.test.ts'],
  'uc.conversation.group.toggle': ['packages/web/tests/u14-product-shell.test.tsx', 'packages/web/tests/web-ui.test.tsx'],
  'uc.composer.action.execute': ['packages/web/tests/u14-product-shell.test.tsx'],
  'uc.activity.center.open': ['packages/web/tests/web-ui.test.tsx'],
  'uc.shell.navigate': ['tests/u13-client-boundary.test.ts', 'packages/web/tests/u15-design-system.test.tsx'],
};

const U14_CONFORMANCE_TESTS = [
  'packages/web/tests/u14-product-shell.test.tsx',
  'packages/web/tests/web-ui.test.tsx',
  'packages/web/tests/product-workspace-controller.test.ts',
] as const;

const MIGRATED_U14_REFERENCE_USE_CASES: Record<string, readonly string[]> = {
  'uc.activity.inspect': ['uc.activity.center.open'],
  'uc.command-palette.open': ['uc.discovery.open'],
  'uc.command-palette.execute': ['uc.discovery.result.open'],
  'uc.composer.attachment.add': ['uc.composer.attachment.add'],
  'uc.composer.mention.insert': ['uc.composer.action.execute'],
  'uc.conversation.render': ['uc.conversation.group.toggle', 'uc.shell.navigate'],
  'uc.search.conversation': ['uc.discovery.open', 'uc.discovery.result.open'],
  'uc.server-profile.remote-control': ['uc.server-profile.switch'],
  'uc.server-profile.remote-workspace': ['uc.server-profile.switch'],
  'uc.session.list': ['uc.shell.navigate'],
  'uc.session.list-by-project': ['uc.shell.navigate'],
  'uc.session.list-global': ['uc.shell.navigate'],
  'uc.usage.inspect': ['uc.activity.center.open'],
  'uc.workspace.shell': ['uc.shell.navigate', 'uc.workbench.area.open'],
  'uc.session.navigation': ['uc.shell.navigate'],
};

const U16_RELEASE_CONFORMANCE_TESTS = [
  'tests/capability-parity.test.ts',
  'packages/runtime/tests/staged-migration.test.ts',
  'packages/runtime/tests/durable-resume.test.ts',
  'packages/core/tests/conformance/session-events.test.ts',
  'packages/runtime/tests/product-domain.test.ts',
  'packages/server/tests/product-routes.test.ts',
  'packages/client/tests/product-controller.test.ts',
  'packages/web/tests/u14-product-shell.test.tsx',
  'packages/web/tests/web-ui.test.tsx',
] as const;

const MIGRATED_RELEASE_REFERENCE_USE_CASES: Record<string, readonly string[]> = {
  'uc.child-agent.delegate': ['uc.child-session.create', 'uc.child-session.context', 'uc.child-session.message', 'uc.child-session.interrupt'],
  'uc.session.archive': ['uc.session.archive'],
  'uc.session.compact': ['uc.session.context-overflow.recover'],
  'uc.session.delete': ['uc.session.trash'],
  'uc.session.fork': ['uc.session.fork'],
  'uc.session.metadata.update': ['uc.session.rename', 'uc.session.pin', 'uc.session.archive', 'uc.session.restore'],
  'uc.session.rename': ['uc.session.rename'],
  'uc.session.read': ['uc.session.read'],
  'uc.session.resume': ['uc.session.resume'],
  'uc.session.create': ['uc.session.create'],
  'uc.session.history.page': ['uc.session.history.list'],
  'uc.session.unarchive': ['uc.session.restore'],
  'uc.run.cancel': ['uc.session.abort'],
  'uc.session.input.send': ['uc.session.prompt'],
  'uc.session.input.steer': ['uc.session.steer'],
  'uc.session.recover-checkpoint': ['uc.session.resume', 'uc.durable-root.migrate', 'uc.durable-root.rollback'],
  'uc.project.directory.select': ['uc.workspace.directory.list', 'uc.project.create'],
  'uc.composer.queue.manage': ['uc.session.follow-up', 'uc.session.follow-up.cancel', 'uc.session.steer'],
  'uc.session.export': ['uc.session.history.list', 'uc.review.export'],
  'uc.action-proposal.answer': ['uc.session.answer-interaction'],
  'uc.file.edit': ['uc.workspace.edit', 'uc.workspace.preview', 'uc.changes.diff'],
};

const CLIENT_METHOD_USE_CASES: Record<string, string> = {
  answerInteraction: 'uc.session.answer-interaction',
  abort: 'uc.session.abort',
  activate: 'uc.session.activate',
  answer: 'uc.session.answer-interaction',
  cancelFollowUp: 'uc.session.follow-up.cancel',
  close: 'uc.client.connection.close',
  createSession: 'uc.session.create',
  deactivate: 'uc.client.session.deactivate',
  deleteSession: 'uc.session.delete',
  followUp: 'uc.session.follow-up',
  getEventHistory: 'uc.session.history.list',
  getSession: 'uc.session.get',
  getSessionBaseline: 'uc.session.summary.baseline',
  installAgentPlugin: 'uc.agent-plugin.install',
  manageAgentPlugin: 'uc.agent-plugin.manage',
  updateAgentPlugin: 'uc.agent-plugin.update',
  uninstallAgentPlugin: 'uc.agent-plugin.uninstall',
  launchAgent: 'uc.agent-resource.launch',
  listAgents: 'uc.agent-resource.list',
  listAgentPlugins: 'uc.agent-plugin.list',
  listModels: 'uc.model.list',
  listSessions: 'uc.session.list',
  listSessionSkills: 'uc.skill.list-session',
  listToolProfiles: 'uc.tool-profile.list',
  listWorkspaceDirectories: 'uc.workspace.directory.list',
  loadOlderHistory: 'uc.session.history.list',
  prompt: 'uc.session.prompt',
  recover: 'uc.client.connection.recover',
  recoverCommand: 'uc.client.command-recovery.resolve',
  refreshAssets: 'uc.asset-catalog.refresh',
  resume: 'uc.session.resume',
  send: 'uc.session.input.send',
  start: 'uc.client.connection.start',
  steer: 'uc.session.steer',
  updateActiveSession: 'uc.session.update',
  updateSession: 'uc.session.update',
};

const UI_USE_CASES: Record<string, string> = {
  'web-ui:packages/web/src/features/settings/AdminSurface.tsx:ScopeButton:onClick:1394dd1f6c37:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:518b9807d8a3:1': 'uc.client.command-recovery.receipt',
  'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:337c8b6a61d6:1': 'uc.client.command-recovery.confirm',
  'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:29888d8eb42a:1': 'uc.client.command-recovery.execute',
  'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:0531e470977e:1': 'uc.client.command-recovery.dismiss',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:288e00cd1967:1': 'uc.admin.provider.configure',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:46d444e9fdb3:1': 'uc.admin.plugin.lifecycle',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:4da26e2fcf85:1': 'uc.admin.capability.delete',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:647eeb8d094c:1': 'uc.admin.provider.secret.rotate',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:66678b43d08a:1': 'uc.admin.plugin.lifecycle',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:7ce124512ed8:1': 'uc.admin.plugin.lifecycle',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:93716d266160:1': 'uc.admin.inventory.read',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:a9ffb8ccdd9b:1': 'uc.admin.provider.validate',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:ed00202547ad:1': 'uc.admin.provider.configure',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:f1483d2ab366:1': 'uc.admin.provider.secret.revoke',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:button:onClick:fc6abc0c1f89:1': 'uc.admin.capability.toggle',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:form:onSubmit:d49fa1b4fcd2:1': 'uc.admin.capability.upsert',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:form:onSubmit:c157bfa6dc73:1': 'uc.admin.plugin.lifecycle',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:7be675d948ba:1': 'uc.admin.capability.draft.edit',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:83478dc72f37:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:a9ae487ecb11:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:b69801dbd4df:1': 'uc.admin.capability.draft.edit',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:b7af16b9cf4e:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:input:onChange:d35d9a2e71aa:1': 'uc.admin.capability.draft.edit',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:select:onChange:b44fe21135cb:1': 'uc.admin.capability.draft.edit',
  'web-ui:packages/web/src/features/capabilities/CapabilityCenter.tsx:textarea:onChange:2d441d2e8bc8:1': 'uc.admin.capability.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:form:onSubmit:154d9b07ae41:1': 'uc.admin.provider.configure',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:form:onSubmit:f696b1960548:1': 'uc.admin.provider.configure',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:form:onSubmit:e966155f5256:1': 'uc.admin.provider.configure',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:b84ca83b2618:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:015d87f7be5d:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:06bc3124928c:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:1a577e7cb838:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:27fdda1309ff:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:31165aa41797:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:52e1a9eb29cc:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/capabilities/ProviderOnboarding.tsx:input:onChange:eafc901a4f8e:1': 'uc.admin.provider.draft.edit',
  'web-ui:packages/web/src/features/settings/AdminSurface.tsx:ScopeButton:onClick:8f6ba01d7c88:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/features/settings/AdminSurface.tsx:ScopeButton:onClick:bf79b1466744:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/features/settings/AdminSurface.tsx:ScopeButton:onClick:e8a8a1392c1b:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/features/settings/AdminSurface.tsx:button:onClick:27a1b7b1b9c0:1': 'uc.admin.surface.close',
  'web-ui:packages/web/src/features/settings/AdminSurface.tsx:button:onClick:73d2b1ca96b1:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/features/settings/AdminSurface.tsx:button:onClick:a698f65e32f7:1': 'uc.admin.inventory.read',
  'web-ui:packages/web/src/features/settings/AdminSurface.tsx:button:onClick:e901346ddb14:1': 'uc.admin.surface.open',
  'web-ui:packages/web/src/features/settings/SettingsCenter.tsx:button:onClick:5448a8a0c5db:1': 'uc.admin.setting.reset',
  'web-ui:packages/web/src/features/settings/SettingsCenter.tsx:form:onSubmit:db6fe75439e2:1': 'uc.admin.setting.set',
  'web-ui:packages/web/src/features/settings/SettingsCenter.tsx:input:onChange:30adc96ca0a9:1': 'uc.admin.setting.draft.edit',
  'web-ui:packages/web/src/features/settings/SettingsCenter.tsx:input:onChange:7001b809613f:1': 'uc.admin.setting.draft.edit',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:25a9b4d96410:1': 'uc.session.fork',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:4adfcbdaf348:1': 'uc.ui.session-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:59a6662218f3:1': 'uc.session.pin',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:7e42738d7d1d:1': 'uc.review.export',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:9004d60b5697:1': 'uc.ui.session-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:b1d2f6c56334:1': 'uc.ui.session-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:c5e61c5981c0:1': 'uc.session.duplicate',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:df91bf5f2a2a:1': 'uc.session.restore',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:ActionButton:onClick:f97701d51b29:1': 'uc.session.archive',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:button:onClick:621a1538c324:1': 'uc.ui.session-lifecycle-action.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:button:onClick:8048b75f2c50:1': 'uc.ui.session-lifecycle-dialog.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:form:onSubmit:2c6039334882:1': 'uc.session.trash',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:form:onSubmit:98135d2111dd:1': 'uc.session.rename',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:form:onSubmit:a87899d3e843:1': 'uc.session.delete',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:input:onChange:c63462fde5b2:1': 'uc.ui.session-rename-draft.presentation',
  'web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:select:onChange:a0ff66f50e60:1': 'uc.ui.session-trash-policy.presentation',
  'web-ui:packages/web/src/App.tsx:AskUserDialog:onSubmit:01e484ca9678:1': 'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/AskUserDialog.tsx:AskUserDialogContent:onSubmit:49375cc7e8aa:1':
    'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:4664da13dc7b:1':
    'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:92489a03aad0:1':
    'uc.session.answer-interaction',
  'web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:c338a28a8fdc:1':
    'uc.session.abort',
  'web-ui:packages/web/src/components/ChatView.tsx:button:onClick:26a9c7f597b6:1': 'uc.session.resume',
  'web-ui:packages/web/src/components/ChatView.tsx:button:onClick:3e485b540283:1': 'uc.session.history.list',
  'web-ui:packages/web/src/components/ConnectionStatus.tsx:button:onClick:8d89b4f87f32:1':
    'uc.client.connection.recover',
  'web-ui:packages/web/src/components/PromptInput.tsx:ControlButton:onClick:8ea583f84f5f:1':
    'uc.session.input.send-or-abort',
  'web-ui:packages/web/src/components/PromptInput.tsx:PromptSelect:onChange:508393f1a1ad:1':
    'uc.session.tool-profile.update',
  'web-ui:packages/web/src/components/PromptInput.tsx:PromptSelect:onChange:8f282ada7903:1':
    'uc.session.approval-mode.update',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:006a211035e8:1': 'uc.session.steer',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:2b11b07cc223:1': 'uc.ui.prompt-input.agent-selection',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:9a831f478671:1': 'uc.ui.prompt-input.agent-selection',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:31d22cd12cf1:1': 'uc.session.follow-up.cancel',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:441b33f06dba:1': 'uc.session.agent-plugin.update',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:6d5bfd235ffa:1': 'uc.session.model.update',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:b7e59b2f6395:1':
    'uc.session.reasoning-effort.update',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:cdf6ef3321db:1':
    'uc.session.reasoning-effort.update',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:AddProjectDialog:onSubmit:848c8eeac105:1': 'uc.project.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:0496f92bb45c:1': 'uc.project.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:2dd50011de6b:1': 'uc.session.activate',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:3ab01802148e:1': 'uc.session.delete',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:0211fe0c8ae0:1': 'uc.session.activate',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:541b0d3fbf7f:1': 'uc.session.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:5751ab64f685:1': 'uc.session.select',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:6cdf1fb629a8:1': 'uc.project.select',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:9f30d9e1cfd3:1': 'uc.session.delete',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:bc0ee32da050:1': 'uc.workspace.directory.list',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:ffe8256564ec:1': 'uc.workspace.directory.list',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:0be79efdb287:1': 'uc.workspace.directory.list',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:form:onSubmit:1622f2c80b85:1': 'uc.project.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:Dialog.Root:onOpenChange:4711461e0441:1':
    'uc.ui.session-create-dialog.presentation',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:form:onSubmit:1622f2c80b85:2': 'uc.session.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:input:onChange:7258524a75a6:1':
    'uc.ui.session-create-draft.presentation',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:1e2d6628bcd0:1':
    'uc.ui.session-create-dialog.presentation',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:29ef2c84f19f:1': 'uc.session.delete',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:57fa06303ee9:1': 'uc.session.select',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:7e2377bbbf42:1': 'uc.project.select',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:8ede999114bc:1': 'uc.session.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:b73a52e80f92:1': 'uc.session.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:b73a52e80f92:2': 'uc.session.create',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:b12e86c05fb8:1':
    'uc.ui.session-tree-toggle.presentation',
  'web-ui:packages/web/src/components/WorkspaceHeader.tsx:button:onClick:244056d40c51:1':
    'uc.client.connection.recover',
  'web-ui:packages/web/src/features/artifacts/ArtifactsPane.tsx:button:onClick:01dd3bce283a:1':
    'uc.artifact.download',
  'web-ui:packages/web/src/features/artifacts/ArtifactsPane.tsx:button:onClick:8163f3c95f0c:1':
    'uc.artifact.preview',
  'web-ui:packages/web/src/features/artifacts/ArtifactsPane.tsx:button:onClick:a3d8ad4cd08b:1': 'uc.session.select',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:065ce5a8d5e4:1':
    'uc.workbench.resource.refresh',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:185e0b54f96a:1': 'uc.workspace.preview',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:2be68a0b092e:1': 'uc.workspace.trash',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:454606f6350c:1': 'uc.workspace.download',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:8342a24bd83b:1': 'uc.workspace.list',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:84d430d0d269:1': 'uc.workspace.create',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:95fdd9727321:1':
    'uc.workbench.resource.retry',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:ab42c3699e88:1': 'uc.workspace.create',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:bd020b476259:1': 'uc.workspace.rename',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:ca7ecd8112f2:1': 'uc.workspace.list',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:button:onClick:e4843e85b273:1': 'uc.workspace.move',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:input:onChange:54af2b355dab:1': 'uc.workspace.create',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:input:onChange:7c5ce636acb6:1': 'uc.workspace.upload',
  'web-ui:packages/web/src/features/files/FilesPane.tsx:input:onChange:a0c900b89748:1': 'uc.workspace.move',
  'web-ui:packages/web/src/features/knowledge/KnowledgePane.tsx:button:onClick:64c5e9bffb47:1':
    'uc.knowledge.navigate',
  'web-ui:packages/web/src/features/knowledge/KnowledgePane.tsx:input:onChange:f81354997f3c:1':
    'uc.knowledge.filter',
  'web-ui:packages/web/src/features/search/SearchPane.tsx:button:onClick:53ba7cf58e4f:1': 'uc.search.scoped',
  'web-ui:packages/web/src/features/search/SearchPane.tsx:button:onClick:64bd2f1df573:1': 'uc.search.result.open',
  'web-ui:packages/web/src/features/search/SearchPane.tsx:form:onSubmit:0e578b70c40a:1': 'uc.search.scoped',
  'web-ui:packages/web/src/features/search/SearchPane.tsx:input:onChange:4e0432645f90:1': 'uc.search.scoped',
  'web-ui:packages/web/src/features/search/SearchPane.tsx:input:onChange:5682f81068df:1': 'uc.search.scoped',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:01d4f430d9c3:1': 'uc.git.discard',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:119d262103dc:1': 'uc.changes.diff-layout.select',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:3d81dd9b284d:1': 'uc.git.stage',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:67efde76001b:1': 'uc.git.publish',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:button:onClick:7a3b278f8573:1': 'uc.changes.diff',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:form:onSubmit:81e64f884317:1': 'uc.git.commit',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:input:onChange:a45f54557fde:1': 'uc.changes.commit-message.edit',
  'web-ui:packages/web/src/features/changes/ChangesView.tsx:select:onChange:84f940e79bae:1': 'uc.changes.diff',
  'web-ui:packages/web/src/features/changes/DiffFile.tsx:button:onClick:13cd8943037d:1': 'uc.changes.turn.open',
  'web-ui:packages/web/src/features/changes/DiffFile.tsx:button:onClick:1c2a9bbb9f51:1': 'uc.changes.file.open',
  'web-ui:packages/web/src/features/changes/DiffFile.tsx:button:onClick:4e9fbc620dae:1': 'uc.changes.file.open',
  'web-ui:packages/web/src/features/changes/DiffFile.tsx:button:onClick:c40459fb9f2c:1': 'uc.changes.diff.expand',
  'web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:0c60ac4734c8:1': 'uc.review.inspect',
  'web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:0c60ac4734c8:2': 'uc.review.inspect',
  'web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:10c161da03d9:1': 'uc.git.proposal.approve',
  'web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:40648e4a897f:1': 'uc.review.summary',
  'web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:711f4f2d864b:1': 'uc.review.continue',
  'web-ui:packages/web/src/features/review/ReviewPane.tsx:button:onClick:b8856f6de6db:1': 'uc.review.export',
  'web-ui:packages/web/src/features/workbench/WorkspaceResourcePane.tsx:button:onClick:517729a08dc0:1':
    'uc.workbench.resource.close',
  'web-ui:packages/web/src/features/browser/BrowserPane.tsx:button:onClick:8194a3be83f0:1':
    'uc.browser.preview.clear',
  'web-ui:packages/web/src/features/browser/BrowserPane.tsx:button:onClick:9ee21dbb8169:1':
    'uc.browser.preview.create',
  'web-ui:packages/web/src/features/jobs/JobsPane.tsx:button:onClick:ef24202265b8:1': 'uc.process.list',
  'web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:3116fac96b1a:1': 'uc.process.read',
  'web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:479b2fd94ebc:1':
    'uc.process.continue-in-chat',
  'web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:4f676ff27ec2:1': 'uc.process.background',
  'web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:598c61856b64:1': 'uc.process.output.copy',
  'web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:6de74c1c0955:1': 'uc.process.cancel',
  'web-ui:packages/web/src/features/jobs/OperationCard.tsx:button:onClick:dafb51b6a0a3:1': 'uc.process.retry',
  'web-ui:packages/web/src/features/terminal/TerminalPane.tsx:form:onSubmit:481182e419c8:1': 'uc.process.start',
  'web-ui:packages/web/src/features/terminal/TerminalPane.tsx:form:onSubmit:b1c4e72046be:1':
    'uc.browser.preview.create',
  'web-ui:packages/web/src/features/terminal/TerminalPane.tsx:form:onSubmit:ee63cedcc0ae:1': 'uc.process.input',
  'web-ui:packages/web/src/features/terminal/TerminalPane.tsx:input:onChange:1a33bba15df0:1':
    'uc.process.command.edit',
  'web-ui:packages/web/src/features/terminal/TerminalPane.tsx:input:onChange:4c33c672a2b7:1':
    'uc.browser.preview.url.edit',
  'web-ui:packages/web/src/features/terminal/TerminalPane.tsx:input:onChange:7b028cbb6b5e:1':
    'uc.process.input.edit',
  'web-ui:packages/web/src/components/SessionSidebar.tsx:button:onClick:e1b344af84fb:1':
    'uc.orchestration.open',
  'web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:0167ef7bb84d:1':
    'uc.automation.resume',
  'web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:2e45558d5723:1':
    'uc.automation.run-now',
  'web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:465b07170ae1:1':
    'uc.automation.pause',
  'web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:7bdb557ab422:1':
    'uc.automation.list',
  'web-ui:packages/web/src/features/automations/AutomationCenter.tsx:button:onClick:e0381bf25488:1':
    'uc.automation.activate',
  'web-ui:packages/web/src/features/automations/AutomationCenter.tsx:form:onSubmit:48d4cf55d20d:1':
    'uc.automation.create',
  'web-ui:packages/web/src/features/automations/AutomationCenter.tsx:input:onChange:a169de6e089d:1':
    'uc.automation.draft.name.edit',
  'web-ui:packages/web/src/features/orchestration/OrchestrationHub.tsx:button:onClick:031c03d09f01:1':
    'uc.orchestration.open',
  'web-ui:packages/web/src/features/orchestration/OrchestrationHub.tsx:button:onClick:031c03d09f01:2':
    'uc.orchestration.open',
  'web-ui:packages/web/src/features/orchestration/OrchestrationHub.tsx:button:onClick:d1a09e74dbed:1':
    'uc.orchestration.close',
  'web-ui:packages/web/src/features/orchestration/OrchestrationHub.tsx:button:onClick:f98dc74b1686:1':
    'uc.orchestration.tab.select',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:button:onClick:20eba7f11676:1':
    'uc.plan.step.retry',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:button:onClick:7ea1c4f5111e:1':
    'uc.plan.complete',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:button:onClick:ac946af859f8:1':
    'uc.plan.step.update',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:button:onClick:c1171d917cf9:1':
    'uc.plan.review.approve',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:form:onSubmit:3ddcd0ba6dc8:1':
    'uc.plan.put',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:form:onSubmit:6ac9804e3da7:1':
    'uc.goal.put',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:input:onChange:42ed3c2100d5:1':
    'uc.goal.draft.title.edit',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:input:onChange:8880405088d9:1':
    'uc.plan.draft.title.edit',
  'web-ui:packages/web/src/features/orchestration/SessionPlanningPane.tsx:input:onChange:fc7acf73435a:1':
    'uc.plan.draft.step-title.edit',
  'web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:2d6d1b0e0c00:1':
    'uc.workflow.run.control',
  'web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:31177f5cec12:1':
    'uc.workflow.run.control',
  'web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:8cf1506cf331:1':
    'uc.workflow.run.start',
  'web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:cf0a95140fcc:1':
    'uc.workflow.run.control',
  'web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:button:onClick:fae7364815bb:1':
    'uc.workflow.run.control',
  'web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:form:onSubmit:85c2bbb7b0e0:1':
    'uc.workflow.create',
  'web-ui:packages/web/src/features/orchestration/WorkflowEditor.tsx:input:onChange:de681309eeb9:1':
    'uc.workflow.draft.name.edit',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:button:onClick:8f8911561c68:1':
    'uc.template.list',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:button:onClick:a5245a808833:1':
    'uc.template.apply',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:form:onSubmit:72a617975b45:1':
    'uc.template.list',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:form:onSubmit:c38758ecb7d8:1':
    'uc.template.create',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:input:onChange:6f1989c25ac9:1':
    'uc.template.draft.name.edit',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:input:onChange:890f00a228ec:1':
    'uc.template.search-query.edit',
  'web-ui:packages/web/src/features/templates/TemplateLibrary.tsx:select:onChange:f40b5f4b3f85:1':
    'uc.template.draft.scope.select',
  'web-ui:packages/web/src/components/DesktopWorkspace.tsx:button:onClick:3dba67157073:1':
    'uc.child-agent.open',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:3658f4c7a79f:1':
    'uc.child-session.select',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:45a62a556c1d:1':
    'uc.child-session.interrupt',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:78af9c45efd9:1':
    'uc.child-agent.close',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:baef7d880dd6:1':
    'uc.child-agent.open',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:ca168fa18874:1':
    'uc.child-session.navigate',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:button:onClick:f8ebc4178e0b:1':
    'uc.child-session.message',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:form:onSubmit:c586ffeecd7b:1':
    'uc.child-session.create',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:input:onChange:555f6b3b3c98:1':
    'uc.child-session.draft.title.edit',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:textarea:onChange:88b75895c170:1':
    'uc.child-session.draft.message.edit',
  'web-ui:packages/web/src/features/agents/ChildAgentsHub.tsx:textarea:onChange:9a61e43b065a:1':
    'uc.child-session.draft.prompt.edit',
  'web-ui:packages/web/src/app/GlobalDiscovery.tsx:button:onClick:17282ee93c20:1': 'uc.discovery.result.open',
  'web-ui:packages/web/src/app/GlobalDiscovery.tsx:button:onClick:be872b232022:1': 'uc.discovery.result.open',
  'web-ui:packages/web/src/app/GlobalDiscovery.tsx:button:onClick:bfa019042db1:1': 'uc.discovery.close',
  'web-ui:packages/web/src/app/GlobalDiscovery.tsx:div:onMouseDown:a9a24fe7d99b:1': 'uc.discovery.close',
  'web-ui:packages/web/src/app/GlobalDiscovery.tsx:input:onChange:ec0af02696c8:1': 'uc.discovery.query.edit',
  'web-ui:packages/web/src/app/GlobalDiscovery.tsx:input:onKeyDown:d42698376887:1': 'uc.discovery.result.open',
  'web-ui:packages/web/src/app/ProductShell.tsx:RailButton:onClick:1ab8ce072348:1': 'uc.discovery.open',
  'web-ui:packages/web/src/app/ProductShell.tsx:RailButton:onClick:2367ba92849e:1': 'uc.shell.navigate',
  'web-ui:packages/web/src/app/ProductShell.tsx:RailButton:onClick:33a7159d4124:1': 'uc.discovery.open',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:22e889f9d188:1': 'uc.activity.center.open',
  'web-ui:packages/web/src/app/ProductShell.tsx:RailButton:onClick:498731259efa:1': 'uc.shell.navigate',
  'web-ui:packages/web/src/app/ProductShell.tsx:RailButton:onClick:9982c76dfb10:1': 'uc.shell.navigate',
  'web-ui:packages/web/src/app/ProductShell.tsx:RailButton:onClick:9982c76dfb10:2': 'uc.shell.navigate',
  'web-ui:packages/web/src/app/ProductShell.tsx:RailButton:onClick:a38fea09f330:1': 'uc.shortcut.help.open',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:27c6b5fafa2d:1': 'uc.project.select',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:460ab5f22f26:1': 'uc.workbench.area.open',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:a59556c05a62:1': 'uc.session.select',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:cecb2d473339:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:d09e3d6ebb64:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:de934a908ec2:1': 'uc.admin.scope.select',
  'web-ui:packages/web/src/app/ProductShell.tsx:button:onClick:e5a834e543ba:1': 'uc.shell.navigate',
  'web-ui:packages/web/src/app/ProductShell.tsx:form:onSubmit:13375f513caa:1': 'uc.server-profile.switch',
  'web-ui:packages/web/src/app/ProductShell.tsx:form:onSubmit:6423390e7325:1': 'uc.session.create',
  'web-ui:packages/web/src/app/ProductShell.tsx:form:onSubmit:670fa8aae609:1': 'uc.session.create',
  'web-ui:packages/web/src/app/ProductShell.tsx:input:onChange:1e76b3320859:1': 'uc.ui.server-profile-draft.presentation',
  'web-ui:packages/web/src/app/ProductShell.tsx:input:onChange:41850d029abe:1': 'uc.ui.session-create-draft.presentation',
  'web-ui:packages/web/src/components/PromptInput.tsx:ControlButton:onClick:6934eec3e9aa:1': 'uc.composer.action.execute',
  'web-ui:packages/web/src/components/PromptInput.tsx:button:onClick:b8adb6881d16:1': 'uc.session.abort',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:button:onClick:6c07103858d4:1': 'uc.composer.attachment.remove',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:button:onClick:714c53996ab4:1': 'uc.composer.attachment.menu',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:button:onClick:d2bb83f70e65:1': 'uc.composer.attachment.menu',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:33791651c31e:1': 'uc.ui.composer-attachment-draft.presentation',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:3ab54132b40c:1': 'uc.ui.composer-attachment-draft.presentation',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:40109ee8b90e:1': 'uc.ui.composer-attachment-draft.presentation',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:81a3f757d212:1': 'uc.composer.attachment.add',
  'web-ui:packages/web/src/features/composer/AttachmentTray.tsx:input:onChange:88891aaf1b04:1': 'uc.ui.composer-attachment-draft.presentation',
  'web-ui:packages/web/src/features/conversation/ConversationTurns.tsx:button:onClick:e68075589ddb:1': 'uc.conversation.group.toggle',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:button:onClick:3f775ff134dc:1': 'uc.project.select',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:button:onClick:5166697ae4c6:1': 'uc.session.select',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:button:onClick:ffd85e15d06a:1': 'uc.shell.navigate',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:form:onSubmit:38d60289f3d9:1': 'uc.project.create',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:form:onSubmit:e854bf43745b:1': 'uc.session.create',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:input:onChange:22060028dd6a:1': 'uc.ui.project-create-draft.presentation',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:input:onChange:d25f4919f6fe:1': 'uc.ui.project-create-draft.presentation',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:input:onChange:f18163d50902:1': 'uc.ui.session-create-draft.presentation',
  'web-ui:packages/web/src/features/home/HomeScreen.tsx:select:onChange:bd7b4b2143aa:1': 'uc.ui.session-create-draft.presentation',
};

const COMMAND_RECOVERY_REASONS: Record<string, string> = {
  'uc.client.command-recovery.resolve': 'Resolve a current Session-owned recovery choice; stale Session/generation confirmations are rejected. Only new-confirmed creates a new intent, retry probes the old receipt, and cancel sends nothing.',
  'uc.client.command-recovery.receipt': 'Probe the original receipt with the same commandId and retryOnly; an unknown or absent receipt must not start new execution.',
  'uc.client.command-recovery.confirm': 'Open the duplicate-effect warning locally; the first click does not send a command or execute work.',
  'uc.client.command-recovery.execute': 'After explicit human confirmation, execute the original unresolved payload as a new intent with a new commandId; this may duplicate earlier effects and cannot target a different Session.',
  'uc.client.command-recovery.dismiss': 'Dismiss the recovery notice without sending; the unresolved command receipt remains fenced so ordinary resubmission is not an implicit new intent.',
};

function metadataForEvidenceKey(key: string): ActionMetadata {
  const useCaseId = useCaseForEvidenceKey(key);
  if (useCaseId === 'uc.project.lifecycle.execute' || useCaseId === 'uc.session.lifecycle.execute') {
    return {
      useCaseId, uiDestination: 'Project / Session > Actions and confirmation',
      // One source callback forwards multiple commands, including trash/delete.
      // Conservatively describe the strongest effect, not a new domain command.
      effect: 'destructive', agentClass: 'human-only', egress: 'network', owningUnit: 'U4',
      migrationDestination: 'Existing ProductWorkspaceController lifecycle commands; no new Runtime API',
    };
  }
  if (useCaseId === 'uc.client.live-updates.observe' || useCaseId === 'uc.client.extension-connection.recover' || useCaseId === 'uc.client.connection.recover') {
    return {
      useCaseId, uiDestination: 'Session > Connection and live updates',
      effect: 'read', agentClass: 'direct', egress: 'network', owningUnit: 'U13',
      migrationDestination: 'Existing Client subscriptions and snapshot recovery; does not stop or replay domain execution',
    };
  }
  if (COMMAND_RECOVERY_REASONS[useCaseId]) {
    const localOnly = useCaseId.endsWith('.confirm') || useCaseId.endsWith('.dismiss');
    const receipt = useCaseId.endsWith('.receipt');
    return {
      useCaseId, uiDestination: 'Session > Unknown command result',
      agentClass: localOnly ? 'ui-only' : receipt ? 'direct' : 'human-only',
      effect: localOnly ? 'presentation' : receipt ? 'read' : 'write',
      egress: localOnly ? 'none' : 'network', owningUnit: localOnly ? 'U15' : 'U13',
      migrationDestination: '@cortx-ai/client SessionController.recoverCommand + @cortx-ai/web CommandRecoveryNotice; existing command receipt path, no new endpoint',
    };
  }
  const owningUnit = owningUnitForUseCase(useCaseId);
  const presentation =
    IMPLEMENTED_U8_WEB_USE_CASES.has(useCaseId) ||
    IMPLEMENTED_U9_WEB_USE_CASES.has(useCaseId) ||
    IMPLEMENTED_U10_WEB_USE_CASES.has(useCaseId) ||
    IMPLEMENTED_U11_WEB_USE_CASES.has(useCaseId) ||
    IMPLEMENTED_U12_WEB_USE_CASES.has(useCaseId) ||
    IMPLEMENTED_U14_WEB_USE_CASES.has(useCaseId) ||
    useCaseId.startsWith('uc.ui.') ||
    useCaseId === 'uc.web.route.open' ||
    ['uc.knowledge.filter', 'uc.knowledge.navigate', 'uc.search.result.open', 'uc.workbench.resource.close'].includes(useCaseId);
  const destructive = useCaseId.endsWith('.delete') || useCaseId.endsWith('.uninstall') || ['uc.git.discard', 'uc.git.reset', 'uc.process.cancel'].includes(useCaseId);
  const external =
    useCaseId.includes('plugin.install') ||
    useCaseId.includes('plugin.refresh') ||
    useCaseId === 'uc.git.publish' ||
    useCaseId === 'uc.browser.preview.create';
  const workspaceRead =
    useCaseId.startsWith('uc.workspace.') &&
    !U7_WORKSPACE_MUTATION_USE_CASES.has(useCaseId) &&
    !/\.(write|edit|bash)$/.test(useCaseId);
  const process = useCaseId === 'uc.workspace.bash' || useCaseId.startsWith('uc.process.');
  const browserPreview = useCaseId.startsWith('uc.browser.preview.');
  const write =
    !presentation &&
    !workspaceRead &&
    !U7_READ_USE_CASES.has(useCaseId) &&
    !U8_READ_USE_CASES.has(useCaseId) &&
    !U9_READ_USE_CASES.has(useCaseId) &&
    !U10_READ_USE_CASES.has(useCaseId) &&
    !U11_READ_USE_CASES.has(useCaseId) &&
    !U12_READ_USE_CASES.has(useCaseId) &&
    !useCaseId.endsWith('.list') &&
    !useCaseId.endsWith('.get') &&
    !useCaseId.endsWith('.subscribe') &&
    !useCaseId.endsWith('.baseline') &&
    !useCaseId.endsWith('.wait') &&
    !useCaseId.endsWith('.export');
  return {
    useCaseId,
    uiDestination: uiDestinationForUseCase(useCaseId),
    agentClass: presentation
      ? 'ui-only'
      : U12_HUMAN_ONLY_USE_CASES.has(useCaseId)
        ? 'human-only'
        : U12_PROPOSAL_USE_CASES.has(useCaseId)
          ? 'proposal'
      : U10_HUMAN_ONLY_USE_CASES.has(useCaseId)
        ? 'human-only'
      : U9_HUMAN_ONLY_USE_CASES.has(useCaseId)
        ? 'human-only'
        : U9_PROPOSAL_USE_CASES.has(useCaseId)
          ? 'proposal'
      : U8_HUMAN_ONLY_USE_CASES.has(useCaseId)
        ? 'human-only'
        : U8_PROPOSAL_USE_CASES.has(useCaseId)
          ? 'proposal'
      : destructive || useCaseId.includes('answer-interaction') || useCaseId.includes('approval-mode')
        ? 'human-only'
        : (process && !U9_READ_USE_CASES.has(useCaseId)) ||
            (browserPreview && !U9_READ_USE_CASES.has(useCaseId)) ||
            external ||
            U7_WORKSPACE_MUTATION_USE_CASES.has(useCaseId) ||
            useCaseId === 'uc.workspace.write' ||
            useCaseId === 'uc.workspace.edit'
          ? 'proposal'
          : 'direct',
    effect: presentation
      ? 'presentation'
      : destructive
        ? 'destructive'
        : external
          ? 'external'
          : write
            ? 'write'
            : 'read',
    egress: presentation
      ? 'none'
      : useCaseId.startsWith('uc.admin.provider.')
        ? 'provider'
        : useCaseId === 'uc.admin.plugin.lifecycle'
          ? 'plugin-source'
      : process
      ? 'local-process'
      : browserPreview
        ? 'network'
      : useCaseId === 'uc.git.publish'
        ? 'provider'
        : useCaseId.startsWith('uc.git.') || useCaseId.startsWith('uc.changes.')
          ? 'workspace'
      : useCaseId.startsWith('uc.workspace.')
        ? 'workspace'
        : useCaseId.includes('plugin.install') || useCaseId.includes('source.inspect')
          ? 'plugin-source'
          : 'none',
    owningUnit,
    migrationDestination: migrationDestinationForUnit(owningUnit, useCaseId),
  };
}

function useCaseForEvidenceKey(key: string): string {
  if (WORKBENCH_ACTION_USE_CASES[key]) return WORKBENCH_ACTION_USE_CASES[key];
  if (TASK79_ACTION_USE_CASES[key]) return TASK79_ACTION_USE_CASES[key];
  if (TASK20_ACTION_USE_CASES[key]) return TASK20_ACTION_USE_CASES[key];
  const explicitUi = UI_USE_CASES[key];
  if (explicitUi) return explicitUi;
  if (key === 'web-route:GET:/*') return 'uc.web.route.open';
  if (key.startsWith('server:')) {
    const routeKey = key.slice('server:'.length);
    return ROUTE_USE_CASES[routeKey] ?? `uc.server.route.${slug(routeKey)}`;
  }
  if (key.startsWith('web-api:') || key.startsWith('web-controller:')) {
    const method = key.slice(key.lastIndexOf('.') + 1);
    return CLIENT_METHOD_USE_CASES[method] ?? `uc.client.${kebab(method)}`;
  }
  if (key.startsWith('agent-tool:')) return `uc.workspace.${key.slice('agent-tool:'.length)}`;
  if (key.startsWith('plugin-admin:')) return `uc.plugin.${key.slice('plugin-admin:'.length).replaceAll('.', '-')}`;
  if (key.startsWith('web-ui:')) {
    const component = key.match(/packages\/web\/src\/(?:components\/|workbench\/)?([^:]+?)(?:\.tsx)?:/)?.[1] ?? 'shell';
    return `uc.ui.${kebab(component)}.presentation`;
  }
  return `uc.inventory.${slug(key)}`;
}

function owningUnitForUseCase(useCaseId: string): OwningUnit {
  if (IMPLEMENTED_U4_PRODUCT_USE_CASES.has(useCaseId) || IMPLEMENTED_U4_WEB_USE_CASES.has(useCaseId)) return 'U4';
  if (IMPLEMENTED_U5_PROJECTION_USE_CASES.has(useCaseId)) return 'U5';
  if (IMPLEMENTED_U6_WORKSPACE_USE_CASES.has(useCaseId)) return 'U6';
  if (IMPLEMENTED_U7_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U7_WEB_USE_CASES.has(useCaseId)) return 'U7';
  if (IMPLEMENTED_U8_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U8_WEB_USE_CASES.has(useCaseId)) return 'U8';
  if (IMPLEMENTED_U9_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U9_WEB_USE_CASES.has(useCaseId)) return 'U9';
  if (IMPLEMENTED_U10_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U10_WEB_USE_CASES.has(useCaseId)) return 'U10';
  if (IMPLEMENTED_U11_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U11_WEB_USE_CASES.has(useCaseId)) return 'U11';
  if (IMPLEMENTED_U12_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U12_WEB_USE_CASES.has(useCaseId) || useCaseId.startsWith('uc.admin.')) return 'U12';
  if (IMPLEMENTED_U14_WEB_USE_CASES.has(useCaseId)) return 'U14';
  if (useCaseId.startsWith('uc.git.') || useCaseId.startsWith('uc.changes.') || useCaseId.startsWith('uc.review.')) return 'U8';
  if (useCaseId.startsWith('uc.workspace.bash')) return 'U9';
  if (useCaseId.startsWith('uc.workspace.')) return 'U7';
  if (useCaseId.startsWith('uc.child-') || useCaseId === 'uc.workspace.agent') return 'U11';
  if (
    useCaseId.startsWith('uc.plugin.') ||
    useCaseId.startsWith('uc.skill') ||
    useCaseId.startsWith('uc.agent-resource') ||
    useCaseId.startsWith('uc.agent-plugin') ||
    useCaseId.startsWith('uc.model') ||
    useCaseId.startsWith('uc.tool-profile') ||
    useCaseId.includes('approval-mode')
  )
    return 'U12';
  if (useCaseId.startsWith('uc.client.') || useCaseId.startsWith('uc.server.') || useCaseId.includes('subscribe'))
    return 'U13';
  if (useCaseId.startsWith('uc.ui.')) return 'U15';
  if (useCaseId.startsWith('uc.web.') || useCaseId.startsWith('uc.project.')) return 'U14';
  if (useCaseId.includes('history') || useCaseId.includes('summary')) return 'U5';
  return 'U4';
}

function migrationDestinationForUnit(unit: OwningUnit, useCaseId: string): string {
  if (unit === 'U4' && IMPLEMENTED_U4_PRODUCT_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/runtime ProductDomainService + @cortx-ai/server product routes + @cortx-ai/client ProductController for ${useCaseId}`;
  }
  if (unit === 'U4' && IMPLEMENTED_U4_WEB_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/web ProductWorkspaceController for ${useCaseId}`;
  }
  if (unit === 'U5') {
    return `@cortx-ai/runtime aggregate commit log and projections + @cortx-ai/server feed routes + @cortx-ai/client projection controllers for ${useCaseId}`;
  }
  if (unit === 'U6') {
    return `@cortx-ai/runtime WorkspaceCapabilityRuntime + @cortx-ai/workspace-tools provider and Agent adapter for ${useCaseId}`;
  }
  if (unit === 'U7' && IMPLEMENTED_U7_DOMAIN_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/runtime WorkbenchDomainService + @cortx-ai/server workbench routes + @cortx-ai/client WorkbenchController for ${useCaseId}`;
  }
  if (unit === 'U7' && IMPLEMENTED_U7_WEB_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/web Files, Artifacts, Knowledge and Search panes for ${useCaseId}`;
  }
  if (unit === 'U8' && IMPLEMENTED_U8_DOMAIN_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/runtime ChangesDomainService + @cortx-ai/server changes routes + @cortx-ai/client ChangesController for ${useCaseId}`;
  }
  if (unit === 'U8' && IMPLEMENTED_U8_WEB_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/web Changes and Review panes for ${useCaseId}`;
  }
  if (unit === 'U9' && IMPLEMENTED_U9_DOMAIN_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/runtime ProcessDomainService or BrowserPreviewDomainService + @cortx-ai/server operation routes + @cortx-ai/client OperationsController for ${useCaseId}`;
  }
  if (unit === 'U9' && IMPLEMENTED_U9_WEB_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/web Terminal, Jobs and Browser panes for ${useCaseId}`;
  }
  if (unit === 'U10' && IMPLEMENTED_U10_DOMAIN_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/runtime OrchestrationService + @cortx-ai/server orchestration routes + @cortx-ai/client OrchestrationController for ${useCaseId}`;
  }
  if (unit === 'U10' && IMPLEMENTED_U10_WEB_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/web Goal, Plan, Template, Workflow and Automation surfaces for ${useCaseId}`;
  }
  if (unit === 'U11' && IMPLEMENTED_U11_DOMAIN_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/runtime ChildAgentDomainService + @cortx-ai/server child-agent routes + @cortx-ai/client AgentsController for ${useCaseId}`;
  }
  if (unit === 'U11' && IMPLEMENTED_U11_WEB_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/web ChildAgentsHub for ${useCaseId}`;
  }
  if (unit === 'U12' && IMPLEMENTED_U12_DOMAIN_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/runtime AdminDomainService + @cortx-ai/server admin routes + @cortx-ai/client AdminController for ${useCaseId}`;
  }
  if (unit === 'U12' && IMPLEMENTED_U12_WEB_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/web capability onboarding and scoped Settings surfaces for ${useCaseId}`;
  }
  if (unit === 'U14' && IMPLEMENTED_U14_WEB_USE_CASES.has(useCaseId)) {
    return `@cortx-ai/web ProductShell, Home, conversation, composer and discovery surfaces for ${useCaseId}`;
  }
  if (unit === 'U13') return `@cortx-ai/client transport + @cortx-ai/server adapter for ${useCaseId}`;
  if (unit === 'U15' || unit === 'U14') return `@cortx-ai/web product surface for ${useCaseId}`;
  if (unit === 'U7' || unit === 'U9') return `WorkspaceCapabilityProvider use case for ${useCaseId}`;
  return `@cortx-ai/runtime application use case for ${useCaseId}`;
}

function uiDestinationForUseCase(useCaseId: string): string {
  if (useCaseId.startsWith('uc.admin.provider.')) return 'Capabilities & Settings > Providers';
  if (useCaseId.startsWith('uc.admin.plugin.') || useCaseId.startsWith('uc.admin.capability.')) return 'Capabilities & Settings > Capabilities';
  if (useCaseId.startsWith('uc.admin.setting.') || useCaseId === 'uc.admin.scope.select') return 'Capabilities & Settings > Scoped Settings';
  if (useCaseId.startsWith('uc.admin.diagnostics.') || useCaseId.startsWith('uc.admin.operation.')) return 'Capabilities & Settings > Recovery and compatibility';
  if (useCaseId.startsWith('uc.admin.profile.')) return 'Capabilities & Settings > Server profile';
  if (useCaseId.startsWith('uc.admin.')) return 'Capabilities & Settings';
  if (useCaseId.startsWith('uc.automation.')) return 'Project > Automations';
  if (useCaseId.startsWith('uc.goal.') || useCaseId.startsWith('uc.plan.') || useCaseId.startsWith('uc.todo.') || useCaseId === 'uc.orchestration.session-context') return 'Session Context > Goal & Plan';
  if (useCaseId.startsWith('uc.template.')) return 'Project > Template Library';
  if (useCaseId.startsWith('uc.workflow.')) return 'Session Context > Workflows and Run history';
  if (useCaseId.startsWith('uc.orchestration.')) return 'Project and Session orchestration navigation';
  if (useCaseId.startsWith('uc.process.')) return 'Session > Terminal and Jobs';
  if (useCaseId.startsWith('uc.browser.preview.')) return 'Session > Browser';
  if (useCaseId.startsWith('uc.plugin.')) return 'Settings > Plugins';
  if (useCaseId.startsWith('uc.skill') || useCaseId.startsWith('uc.agent-resource')) return 'Composer assets and Settings';
  if (useCaseId.startsWith('uc.workspace.')) return 'Workbench workspace tools';
  if (useCaseId.startsWith('uc.artifact.')) return 'Session > Artifacts';
  if (useCaseId.startsWith('uc.knowledge.')) return 'Project Knowledge';
  if (useCaseId.startsWith('uc.search.')) return 'Global and Project search';
  if (useCaseId.startsWith('uc.workbench.resource.')) return 'Workbench resource pane';
  if (useCaseId.startsWith('uc.git.') || useCaseId.startsWith('uc.changes.')) return 'Session > Changes';
  if (useCaseId.startsWith('uc.review.')) return 'Session > Review';
  if (useCaseId.startsWith('uc.child-')) return 'Session > Child Sessions';
  if (useCaseId.includes('history') || useCaseId.includes('event')) return 'Session conversation timeline';
  if (useCaseId.startsWith('uc.product.') || useCaseId.startsWith('uc.session.')) return 'Projects / Sessions / conversation';
  if (useCaseId.startsWith('uc.session.') || useCaseId.startsWith('uc.project.'))
    return 'Projects / Sessions / conversation';
  if (useCaseId.startsWith('uc.model') || useCaseId.startsWith('uc.tool-profile')) return 'Composer and Settings';
  if (useCaseId.startsWith('uc.ui.')) return `Existing ${useCaseId.slice(6).replace(/\.presentation$/, '')} component surface`;
  if (useCaseId.startsWith('uc.client.') || useCaseId.startsWith('uc.server.'))
    return 'Connection status and diagnostics';
  return 'Cortx Workbench';
}

function sourceForEvidenceKey(key: string): string {
  // Historical keys remain frozen; only their current destination has moved.
  if (key.startsWith('web-ui:packages/web/src/features/settings/AdminSurface.tsx:'))
    return 'packages/web/src/app/ProductShell.tsx';
  if (key.startsWith('web-ui:'))
    return key.slice('web-ui:'.length).match(/^(packages\/.*?\.tsx):/)?.[1] ?? 'packages/web/src';
  if (key.startsWith('web-api:')) return 'packages/client/src/session/api-client.ts';
  if (key.startsWith('web-controller:')) return 'packages/client/src/session/controller.ts';
  if (key === 'web-route:GET:/*') return 'packages/web/index.html';
  if (key.startsWith('plugin-admin:')) return '../synax/packages/sdk/src/common/plugin-admin.ts';
  if (key.startsWith('agent-tool:')) {
    const tool = key.slice('agent-tool:'.length);
    if (tool === 'agent') return 'packages/runtime/src/capabilities/sub-agent/tool.ts';
    if (tool === 'skill') return 'packages/runtime/src/capabilities/skills/tool.ts';
    return `../cortx-plugins/workspace-tools/src/${tool}.ts`;
  }
  if (
    key === 'server:GET:/agent/actions' ||
    key.includes('/agent-context') ||
    key.includes('/sessions/:id/children')
  ) {
    return 'packages/server/src/routes/child-agent-routes.ts';
  }
  if (
    key.includes('/operations') ||
    key.includes('/processes') ||
    key.includes('/browser-previews') ||
    key.includes('<browser-preview-origin>')
  ) {
    return 'packages/server/src/routes/operation-routes.ts';
  }
  if (
    key.includes('/workspace') ||
    key.includes('/artifacts') ||
    key.includes('/knowledge') ||
    key === 'server:GET:/search'
  ) {
    return 'packages/server/src/routes/workbench-routes.ts';
  }
  if (key.includes('/api/plugins/')) return 'packages/server/src/plugin-admin-http.ts';
  if (key.includes('/admin/')) return 'packages/server/src/routes/admin-routes.ts';
  if (key.includes('/automations') || key.includes('/templates') || key.includes('/workflows') || key.includes('/workflow-runs') || key.includes('/goals') || key.includes('/plans') || key.includes('/todos') || key.includes('/orchestration')) return 'packages/server/src/routes/orchestration-routes.ts';
  if (key.includes('/projects/:id/ui')) return 'packages/server/src/routes/ui-routes.ts';
  if (key.includes('/product/')) return 'packages/server/src/routes/product-routes.ts';
  if (key.includes('/events') || key.includes('/feed')) return 'packages/server/src/routes/event-routes.ts';
  if (
    key.includes('/agents') ||
    key.includes('/agent-plugins') ||
    key.includes('/models') ||
    key.includes('/tool-profiles') ||
    key.includes('/workspaces')
  ) {
    return 'packages/server/src/routes/catalog-routes.ts';
  }
  if (key === 'server:GET:/protocol/handshake') return 'packages/server/src/middleware/protocol.ts';
  if (key === 'server:GET:/health') return 'packages/server/src/server.ts';
  if (key.includes('/projects')) return 'packages/server/src/routes/product-routes.ts';
  return 'packages/server/src/routes/session-routes.ts';
}

// These point to executable scenarios, not pre-filled pass receipts.
const BROWSER_TESTS_BY_SOURCE: Readonly<Record<string, string>> = {
  'locales/locale.tsx': 'locale',
  'App.tsx': 'requests',
  'app/ProductShell.tsx': 'admin',
  'components/AskUserDialog.tsx': 'requests',
  'components/DesktopWorkspace.tsx': 'composer',
  'components/SessionSidebar.tsx': 'sessions',
  'components/WorkspaceHeader.tsx': 'responsive',
  'features/composer/AttachmentTray.tsx': 'composer',
  'components/InteractionDialog.tsx': 'interactions',
  'design-system/ResponsiveWorkbenchFrame.tsx': 'responsive',
  'features/agents/ChildAgentsHub.tsx': 'orchestration',
  'features/browser/BrowserPane.tsx': 'browser-preview',
  'features/automations/AutomationCenter.tsx': 'orchestration',
  'features/capabilities/AgentPluginManager.tsx': 'plugins',
  'features/capabilities/CapabilityCenter.tsx': 'admin',
  'features/capabilities/ProviderOnboarding.tsx': 'admin',
  'features/changes/ChangesView.tsx': 'files',
  'features/composer/ResourceSelector.tsx': 'plugins',
  'features/files/FileEditor.tsx': 'files',
  'features/files/FilesPane.tsx': 'workspace-actions',
  'features/home/HomeScreen.tsx': 'projects',
  'features/orchestration/WorkflowEditor.tsx': 'orchestration',
  'features/projects/ProjectLifecycleActions.tsx': 'projects',
  'features/review/ProposalApproval.tsx': 'review',
  'features/review/ReviewPane.tsx': 'review',
  'features/sessions/SessionLifecycleActions.tsx': 'sessions',
  'features/settings/SettingsCenter.tsx': 'admin',
  'features/templates/TemplateLibrary.tsx': 'orchestration',
  'workbench/extension-host.tsx': 'extensions',
};

function browserTestsForEvidenceKey(key: string): string[] {
  const source = key.match(/^web-ui:packages\/web\/src\/(.*?\.tsx):/)?.[1];
  const suite = source && BROWSER_TESTS_BY_SOURCE[source];
  return suite ? [`packages/web/e2e/${suite}-browser.ts`] : [];
}

function currentRows(): CapabilityParityRow[] {
  const groups = new Map<string, string[]>();
  for (const key of FROZEN_CURRENT_ACTION_KEYS) {
    const useCaseId = useCaseForEvidenceKey(key);
    const keys = groups.get(useCaseId) ?? [];
    keys.push(key);
    groups.set(useCaseId, keys);
  }
  return [...groups.entries()].map(([useCaseId, evidenceKeys]) => {
    const metadata = metadataForEvidenceKey(evidenceKeys[0]!);
    const kinds = new Set(evidenceKeys.map(kindForEvidenceKey));
    const sources = [...new Set(evidenceKeys.map(sourceForEvidenceKey))].sort();
    const migratedAdminEntry = evidenceKeys.some(key => key.includes('/AdminSurface.tsx:'));
    const workbench = evidenceKeys.some(key => WORKBENCH_ACTION_USE_CASES[key]);
    const task20 = migratedAdminEntry || evidenceKeys.some(key => TASK20_ACTION_USE_CASES[key]);
    return {
      stableActionId: stableActionIdForUseCase(useCaseId),
      canonicalUseCaseId: useCaseId,
      evidenceKeys,
      source: 'cortx',
      sourceLocation: sources.join('; '),
      referenceRevision: workbench ? WORKBENCH_REVISION : task20 ? TASK20_RECONCILIATION_REVISION : CURRENT_CORTX_BASELINE_REVISION,
      classification: 'current',
      decisionReason: migratedAdminEntry
        ? 'Historical AdminSurface keys retained; entry and scope controls moved into ProductShell, Capabilities and Settings with diagnostics preserved.'
        : workbench ? 'Reviewed workbench controls mapped to their actual commands or local UI effects.'
        : COMMAND_RECOVERY_REASONS[useCaseId] ?? (task20
          ? 'explicit source reconciliation; mapping and test locations are not a release acceptance result.'
          : 'Existing Cortx behavior frozen before destructive replacement.'),
      supportedAdapters: COMMAND_RECOVERY_REASONS[useCaseId]
        ? useCaseId.endsWith('.confirm') ? ['Web'] : ['Web', '@cortx-ai/client']
        : useCaseId.endsWith('.lifecycle.execute') || useCaseId === 'uc.client.live-updates.observe' || useCaseId === 'uc.client.extension-connection.recover' || useCaseId === 'uc.client.connection.recover'
          ? ['Web', '@cortx-ai/client']
        : useCaseId === 'uc.workspace.save'
          ? ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web']
        : IMPLEMENTED_U4_PRODUCT_USE_CASES.has(useCaseId)
        ? ['Runtime use case', 'HTTP', '@cortx-ai/client', ...(kinds.has('web-ui') ? ['Web'] : [])]
        : IMPLEMENTED_U4_WEB_USE_CASES.has(useCaseId)
          ? ['Web', '@cortx-ai/client']
          : IMPLEMENTED_U5_PROJECTION_USE_CASES.has(useCaseId)
            ? ['Runtime projection', 'HTTP', '@cortx-ai/client', 'Web']
            : IMPLEMENTED_U6_WORKSPACE_USE_CASES.has(useCaseId)
              ? ['Runtime workspace provider', 'Agent Tool']
              : IMPLEMENTED_U7_DOMAIN_USE_CASES.has(useCaseId)
                ? ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web', 'Agent Tool']
                : IMPLEMENTED_U7_WEB_USE_CASES.has(useCaseId)
                  ? ['Web']
                  : IMPLEMENTED_U8_DOMAIN_USE_CASES.has(useCaseId)
                    ? ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web', 'Agent Tool']
                    : IMPLEMENTED_U8_WEB_USE_CASES.has(useCaseId)
                      ? ['Web']
                      : IMPLEMENTED_U9_DOMAIN_USE_CASES.has(useCaseId)
                        ? ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web', 'WorkspaceCapabilityProvider']
                        : IMPLEMENTED_U9_WEB_USE_CASES.has(useCaseId)
                          ? ['Web']
                          : IMPLEMENTED_U10_DOMAIN_USE_CASES.has(useCaseId)
                            ? ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web', 'Automation']
                            : IMPLEMENTED_U10_WEB_USE_CASES.has(useCaseId)
                              ? ['Web']
                              : IMPLEMENTED_U11_DOMAIN_USE_CASES.has(useCaseId)
                                ? ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web', 'Agent Tool']
                                : IMPLEMENTED_U11_WEB_USE_CASES.has(useCaseId)
                                  ? ['Web']
                                  : IMPLEMENTED_U12_DOMAIN_USE_CASES.has(useCaseId)
                                    ? ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web', 'Agent policy']
                                    : IMPLEMENTED_U12_WEB_USE_CASES.has(useCaseId)
                                      ? ['Web']
                                    : IMPLEMENTED_U14_WEB_USE_CASES.has(useCaseId)
                                      ? ['Web', '@cortx-ai/client']
                                  : adaptersForKinds(kinds),
      requirementIds: [
        ...(IMPLEMENTED_U14_WEB_USE_CASES.has(useCaseId)
          ? ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R21', 'R22', 'R23', 'R25', 'R26', 'R33', 'R41', 'R44', 'R47', 'R48', 'R49', 'R50', 'R51', 'R52', 'R53', 'R54', 'R55', 'R56', 'R57', 'R58', 'R59', 'R60', 'R61', 'R69', 'R70', 'R71', 'R72', 'R73', 'R74', 'R75', 'R76', 'R77', 'R78', 'R79', 'R80', 'R81', 'R82', 'R83', 'R84', 'R85', 'R86', 'R87', 'R91', 'R92', 'R93', 'R94', 'R95', 'R96', 'R97', 'R98', 'R100', 'R105', 'R106', 'R108', 'R113', 'R114']
        : IMPLEMENTED_U12_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U12_WEB_USE_CASES.has(useCaseId)
          ? ['R28', 'R41', 'R42', 'R61', 'R62', 'R63', 'R64', 'R65', 'R66', 'R67', 'R68', 'R69', 'R70', 'R71', 'R72', 'R76', 'R82', 'R84', 'R86', 'R87', 'R91', 'R92', 'R93', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R107', 'R108', 'R109', 'R110', 'R111', 'R112', 'R113', 'R114', 'R115']
          : IMPLEMENTED_U11_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U11_WEB_USE_CASES.has(useCaseId)
          ? ['R27', 'R33', 'R41', 'R55', 'R56', 'R64', 'R65', 'R66', 'R67', 'R68', 'R73', 'R77', 'R91', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R107', 'R108', 'R109', 'R110', 'R111', 'R112', 'R113', 'R114', 'R115']
          : IMPLEMENTED_U10_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U10_WEB_USE_CASES.has(useCaseId)
          ? ['R24', 'R41', 'R50', 'R51', 'R52', 'R53', 'R60', 'R73', 'R77', 'R83', 'R84', 'R85', 'R92', 'R93', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R107', 'R108', 'R109', 'R110', 'R111', 'R114']
          : IMPLEMENTED_U9_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U9_WEB_USE_CASES.has(useCaseId)
          ? ['R18', 'R19', 'R20', 'R47', 'R48', 'R49', 'R53', 'R54', 'R57', 'R58', 'R59', 'R60', 'R77', 'R79', 'R82', 'R92', 'R93', 'R94', 'R95', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R110', 'R111', 'R112', 'R113']
          : IMPLEMENTED_U8_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U8_WEB_USE_CASES.has(useCaseId)
          ? ['R15', 'R16', 'R17', 'R20', 'R37', 'R47', 'R48', 'R49', 'R54', 'R59', 'R60', 'R74', 'R79', 'R93', 'R94', 'R95', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R107', 'R112', 'R113', 'R114']
          : IMPLEMENTED_U7_DOMAIN_USE_CASES.has(useCaseId) || IMPLEMENTED_U7_WEB_USE_CASES.has(useCaseId)
          ? ['R12', 'R13', 'R14', 'R15', 'R16', 'R19', 'R20', 'R40', 'R54', 'R57', 'R58', 'R74', 'R78', 'R79', 'R80', 'R81', 'R82', 'R83', 'R84', 'R93', 'R94', 'R95', 'R96', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R113', 'R114']
          : IMPLEMENTED_U6_WORKSPACE_USE_CASES.has(useCaseId)
        ? ['R20', 'R47', 'R101', 'R103', 'R105', 'R106', 'R112', 'R114', 'R115']
        : IMPLEMENTED_U5_PROJECTION_USE_CASES.has(useCaseId)
        ? ['R25', 'R26', 'R91', 'R92', 'R93', 'R95', 'R99', 'R100']
        : kinds.has('web-ui')
          ? ['R8', 'R102', 'R114']
          : ['R8', 'R101', 'R114']),
        ...(ADDITIONAL_REQUIREMENT_EVIDENCE[useCaseId] ?? []),
      ],
      uiDestination: metadata.uiDestination,
      agentClass: metadata.agentClass,
      effect: metadata.effect,
      egress: metadata.egress,
      tests: [...new Set([
        ...testsForUseCase(useCaseId, kinds), ...(ADDITIONAL_TEST_EVIDENCE[useCaseId] ?? []),
        ...evidenceKeys.filter(key => TASK20_ACTION_USE_CASES[key] || WORKBENCH_ACTION_USE_CASES[key]).flatMap(browserTestsForEvidenceKey),
        ...(migratedAdminEntry ? ['packages/web/e2e/admin-browser.ts'] : []),
      ])],
      migrationDestination: metadata.migrationDestination,
      migrationStatus:
        IMPLEMENTED_U4_PRODUCT_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U4_WEB_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U5_PROJECTION_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U6_WORKSPACE_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U7_DOMAIN_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U7_WEB_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U8_DOMAIN_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U8_WEB_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U9_DOMAIN_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U9_WEB_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U10_DOMAIN_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U10_WEB_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U11_DOMAIN_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U11_WEB_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U12_DOMAIN_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U12_WEB_USE_CASES.has(useCaseId) ||
        IMPLEMENTED_U14_WEB_USE_CASES.has(useCaseId)
          ? 'migrated'
          : 'retained',
      owningUnit: metadata.owningUnit,
    };
  });
}

function kindForEvidenceKey(key: string): DiscoveredActionKind {
  if (key.startsWith('server:')) return 'server-route';
  if (key.startsWith('web-api:')) return 'web-api';
  if (key.startsWith('web-controller:')) return 'web-controller';
  if (key.startsWith('web-ui:')) return 'web-ui';
  if (key.startsWith('web-route:')) return 'web-route';
  if (key.startsWith('agent-tool:')) return 'agent-tool';
  return 'plugin-admin-action';
}

function adaptersForKinds(kinds: Set<DiscoveredActionKind>): string[] {
  const adapters: string[] = [];
  if (kinds.has('web-ui') || kinds.has('web-api') || kinds.has('web-controller') || kinds.has('web-route'))
    adapters.push('Web');
  if (
    kinds.has('server-route') ||
    kinds.has('web-api') ||
    kinds.has('web-controller') ||
    kinds.has('plugin-admin-action')
  )
    adapters.push('HTTP');
  if (kinds.has('agent-tool')) adapters.push('Agent Tool');
  return [...new Set(adapters)];
}

function testsForUseCase(useCaseId: string, kinds: Set<DiscoveredActionKind>): string[] {
  if (COMMAND_RECOVERY_REASONS[useCaseId]) return [
    'packages/tui/src/__tests__/command-recovery.test.tsx',
    'packages/client/tests/session-receipts.test.ts',
    'packages/web/tests/command-recovery.test.tsx',
    'packages/web/tests/app-recovery-feedback.test.ts',
    'packages/server/tests/lifecycle-http.test.ts',
  ];
  if (useCaseId === 'uc.session.answer-interaction' || useCaseId === 'uc.ui.interaction-dialog.presentation' || useCaseId === 'uc.ui.extension-host.presentation') return ['packages/server/tests/ui-openapi.test.ts', 'packages/client/tests/session-receipts.test.ts', 'packages/web/tests/u15-design-system.test.tsx'];
  if (useCaseId.startsWith('uc.plugin.ui-')) return ['packages/server/tests/ui-host-http.test.ts', 'packages/server/tests/ui-openapi.test.ts'];
  if (useCaseId.startsWith('uc.agent-plugin.') || useCaseId === 'uc.ui.agent-plugin-manager.presentation') return [
    'packages/runtime/tests/agent-plugin-installation.test.ts',
    'packages/server/tests/resource-openapi.test.ts',
    'packages/tui/src/__tests__/plugin-management.test.ts',
    'packages/web/tests/agent-plugin-manager.test.tsx',
  ];
  if (IMPLEMENTED_U4_PRODUCT_USE_CASES.has(useCaseId)) {
    return [
      'packages/server/tests/product-routes.test.ts',
      'packages/client/tests/product-controller.test.ts',
      ...(kinds.has('web-ui')
        ? ['packages/web/tests/product-workspace-controller.test.ts', 'packages/web/tests/web-ui.test.tsx']
        : []),
    ];
  }
  if (IMPLEMENTED_U4_WEB_USE_CASES.has(useCaseId))
    return ['packages/web/tests/product-workspace-controller.test.ts', 'packages/web/tests/web-ui.test.tsx'];
  if (IMPLEMENTED_U5_PROJECTION_USE_CASES.has(useCaseId)) {
    return [
      'packages/runtime/tests/aggregate-commit-log.test.ts',
      'packages/runtime/tests/session-projection.test.ts',
      'packages/server/tests/product-routes.test.ts',
      'packages/client/tests/product-controller.test.ts',
      'packages/client/tests/session-projection-controller.test.ts',
      'packages/web/tests/product-http-transport.test.ts',
      'packages/web/tests/product-workspace-controller.test.ts',
    ];
  }
  if (IMPLEMENTED_U6_WORKSPACE_USE_CASES.has(useCaseId)) {
    return [
      'packages/runtime/tests/workspace-provider.test.ts',
      '../cortx-plugins/workspace-tools/test/handshake.test.ts',
      '../cortx-plugins/workspace-tools/test/workspace-tools.test.ts',
      '../cortx-plugins/workspace-tools/test/sandbox.test.ts',
      '../cortx-plugins/workspace-tools/test/process-tree.test.ts',
    ];
  }
  if (IMPLEMENTED_U7_DOMAIN_USE_CASES.has(useCaseId)) {
    return [...U7_CONFORMANCE_TESTS];
  }
  if (IMPLEMENTED_U7_WEB_USE_CASES.has(useCaseId)) return ['packages/web/tests/workbench-panes.test.tsx'];
  if (IMPLEMENTED_U8_DOMAIN_USE_CASES.has(useCaseId)) return [...U8_CONFORMANCE_TESTS];
  if (IMPLEMENTED_U8_WEB_USE_CASES.has(useCaseId)) return ['packages/web/tests/changes-panes.test.tsx'];
  if (IMPLEMENTED_U9_DOMAIN_USE_CASES.has(useCaseId)) return [...U9_CONFORMANCE_TESTS];
  if (IMPLEMENTED_U9_WEB_USE_CASES.has(useCaseId)) return ['packages/web/tests/u9-operations-panes.test.tsx'];
  if (IMPLEMENTED_U10_DOMAIN_USE_CASES.has(useCaseId)) return [...U10_CONFORMANCE_TESTS];
  if (IMPLEMENTED_U10_WEB_USE_CASES.has(useCaseId)) return ['packages/web/tests/u10-orchestration-ui.test.tsx'];
  if (IMPLEMENTED_U11_DOMAIN_USE_CASES.has(useCaseId)) return [...U11_CONFORMANCE_TESTS];
  if (IMPLEMENTED_U11_WEB_USE_CASES.has(useCaseId)) return ['packages/web/tests/u11-agents-ui.test.tsx'];
  if (IMPLEMENTED_U12_DOMAIN_USE_CASES.has(useCaseId)) return [...U12_CONFORMANCE_TESTS];
  if (IMPLEMENTED_U12_WEB_USE_CASES.has(useCaseId)) return ['packages/web/tests/u12-admin-ui.test.tsx'];
  if (IMPLEMENTED_U14_WEB_USE_CASES.has(useCaseId)) return [...U14_CONFORMANCE_TESTS];
  if (useCaseId.startsWith('uc.plugin.'))
    return ['packages/server/tests/u8-server.test.ts', 'packages/runtime/tests/plugin-admin.test.ts'];
  if (useCaseId.startsWith('uc.workspace.'))
    return ['packages/runtime/tests/runtime.test.ts', '../cortx-plugins/workspace-tools/test/workspace-tools.test.ts'];
  if (kinds.has('web-ui')) return ['packages/web/tests/web-ui.test.tsx'];
  if (useCaseId.includes('event') || useCaseId.includes('history') || useCaseId.includes('summary'))
    return ['packages/server/tests/event-routes.test.ts', 'packages/web/tests/event-bridge.test.ts'];
  if (kinds.has('web-api') || kinds.has('web-controller')) return ['tests/product-dogfood-smoke.test.ts'];
  return ['packages/server/tests/server.test.ts'];
}

function stableActionIdForUseCase(useCaseId: string): string {
  if (useCaseId === 'uc.server.health.get') return 'cortx.server.get.health';
  return `cortx.${useCaseId.slice(3)}`;
}

function kebab(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .toLowerCase();
}

function slug(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase();
}

interface ReferenceSpec {
  source: 'codex' | 'dsh' | 'zcode';
  action: string;
  sourceLocation: string;
  classification: Exclude<CapabilityClassification, 'current'>;
  decisionReason: string;
  useCaseId: string;
  supportedAdapters: string[];
  uiDestination: string;
  agentClass: AgentActionClass;
  effect: EffectClass;
  egress: EgressClass;
  tests: string[];
  migrationDestination: string;
  owningUnit: OwningUnit;
}

const REFERENCE_SPECS: ReferenceSpec[] = [
  ref(
    'codex',
    'thread.start',
    'codex-rs/app-server/README.md#thread-start',
    'merged',
    'uc.session.create',
    'U4',
    'Projects > New Session',
  ),
  ref(
    'codex',
    'thread.resume',
    'codex-rs/app-server/README.md#thread-resume',
    'adopted',
    'uc.session.resume',
    'U4',
    'Session conversation',
  ),
  ref(
    'codex',
    'thread.list',
    'codex-rs/app-server/README.md#thread-list',
    'adopted',
    'uc.session.list',
    'U14',
    'Home and Sessions',
  ),
  ref(
    'codex',
    'thread.read',
    'codex-rs/app-server/README.md#thread-read',
    'adopted',
    'uc.session.read',
    'U4',
    'Session detail',
  ),
  ref(
    'codex',
    'thread.fork',
    'codex-rs/app-server/README.md#thread-fork',
    'adopted',
    'uc.session.fork',
    'U4',
    'Session conversation action menu',
  ),
  ref(
    'codex',
    'thread.archive',
    'codex-rs/app-server/README.md#thread-archive',
    'adopted',
    'uc.session.archive',
    'U4',
    'Session action menu',
  ),
  ref(
    'codex',
    'thread.unarchive',
    'codex-rs/app-server/README.md#thread-unarchive',
    'adopted',
    'uc.session.unarchive',
    'U16',
    'Archived Sessions',
  ),
  ref(
    'codex',
    'thread.delete',
    'codex-rs/app-server/README.md#thread-delete',
    'merged',
    'uc.session.delete',
    'U4',
    'Session action menu',
    'human-only',
    'destructive',
  ),
  ref(
    'codex',
    'thread.name-set',
    'codex-rs/app-server/README.md#thread-name-set',
    'merged',
    'uc.session.rename',
    'U4',
    'Session header',
  ),
  ref(
    'codex',
    'thread.turns-list',
    'codex-rs/app-server/README.md#thread-turns-list',
    'adopted',
    'uc.session.history.page',
    'U5',
    'Conversation timeline',
  ),
  ref(
    'codex',
    'thread.search-occurrences',
    'codex-rs/app-server/README.md#thread-searchOccurrences',
    'adopted',
    'uc.search.conversation',
    'U7',
    'Global and Project search',
  ),
  ref(
    'codex',
    'thread.metadata-update',
    'codex-rs/app-server/README.md#thread-metadata-update',
    'merged',
    'uc.session.metadata.update',
    'U4',
    'Session details',
  ),
  ref(
    'codex',
    'thread.settings-update',
    'codex-rs/app-server/README.md#thread-settings-update',
    'merged',
    'uc.session.execution-settings.update',
    'U12',
    'Session settings',
  ),
  ref(
    'codex',
    'thread.goal',
    'codex-rs/app-server/README.md#thread-goal-set',
    'merged',
    'uc.goal.manage',
    'U10',
    'Goal panel',
  ),
  ref(
    'codex',
    'thread.compact-start',
    'codex-rs/app-server/README.md#thread-compact-start',
    'adopted',
    'uc.session.compact',
    'U10',
    'Conversation action menu',
  ),
  ref(
    'codex',
    'turn.start',
    'codex-rs/app-server/README.md#turn-start',
    'merged',
    'uc.session.input.send',
    'U4',
    'Composer',
  ),
  ref(
    'codex',
    'turn.steer',
    'codex-rs/app-server/README.md#turn-steer',
    'adopted',
    'uc.session.input.steer',
    'U4',
    'Queued composer input',
  ),
  ref(
    'codex',
    'turn.interrupt',
    'codex-rs/app-server/README.md#turn-interrupt',
    'adopted',
    'uc.run.cancel',
    'U4',
    'Composer stop control',
  ),
  ref(
    'codex',
    'review.start',
    'codex-rs/app-server/README.md#review-start',
    'adopted',
    'uc.review.start',
    'U8',
    'Changes > Review',
  ),
  ref(
    'codex',
    'command.exec',
    'codex-rs/app-server/README.md#command-exec',
    'merged',
    'uc.terminal.command.run',
    'U9',
    'Terminal and Jobs',
    'proposal',
    'external',
    'local-process',
  ),
  ref(
    'codex',
    'background-terminals',
    'codex-rs/app-server/README.md#thread-backgroundTerminals-list',
    'adopted',
    'uc.job.terminal.manage',
    'U9',
    'Jobs',
  ),
  ref(
    'codex',
    'model.list',
    'codex-rs/app-server/README.md#model-list',
    'merged',
    'uc.model.catalog.list',
    'U12',
    'Composer and Settings',
  ),
  ref(
    'codex',
    'skills.list',
    'codex-rs/app-server/README.md#skills-list',
    'merged',
    'uc.skill.catalog.list',
    'U12',
    'Skills settings',
  ),
  ref(
    'codex',
    'plugin.manage',
    'codex-rs/app-server/README.md#plugin-read',
    'merged',
    'uc.plugin.manage',
    'U12',
    'Plugins settings',
    'human-only',
    'external',
    'plugin-source',
  ),
  ref(
    'codex',
    'app.connectors',
    'codex-rs/app-server/README.md#app-list',
    'merged',
    'uc.connector.manage',
    'U12',
    'MCP and connectors',
  ),
  ref(
    'codex',
    'collaboration-mode',
    'codex-rs/app-server/README.md#turn-start',
    'merged',
    'uc.child-agent.delegate',
    'U11',
    'Child Sessions',
  ),
  ref(
    'codex',
    'realtime-voice',
    'codex-rs/app-server/README.md#thread-realtime-start',
    'excluded',
    'uc.reference.codex.realtime-voice',
    'U2',
    'Excluded by product identity',
  ),
  ref(
    'codex',
    'account-login',
    'codex-rs/app-server/README.md#account-login-start',
    'excluded',
    'uc.reference.codex.account-login',
    'U2',
    'Excluded by product identity',
  ),
  ref(
    'codex',
    'feedback-upload',
    'codex-rs/app-server/README.md#feedback-upload',
    'excluded',
    'uc.reference.codex.feedback-upload',
    'U2',
    'Excluded by product identity',
  ),

  ref(
    'zcode',
    'workspace-task-list',
    'restored/source-ts/packages/ui/src/useWorkspaceTaskLists.ts',
    'merged',
    'uc.session.list-by-project',
    'U14',
    'Projects and Sessions',
  ),
  ref(
    'zcode',
    'global-task-list',
    'restored/source-ts/packages/ui/src/useGlobalTaskList.ts',
    'adopted',
    'uc.session.list-global',
    'U14',
    'Home and Sessions',
  ),
  ref(
    'zcode',
    'task-fork',
    'restored/source-ts/packages/server/local-services.ts#forkSession',
    'adopted',
    'uc.session.fork',
    'U4',
    'Session conversation action menu',
  ),
  ref(
    'zcode',
    'task-rewind-preview',
    'restored/source-ts/packages/server/local-services.ts#previewFileRewind',
    'adopted',
    'uc.session.rewind.preview',
    'U8',
    'Changes > Restore preview',
  ),
  ref(
    'zcode',
    'task-rewind-apply',
    'restored/source-ts/packages/server/local-services.ts#applyFileRewind',
    'adopted',
    'uc.session.rewind.apply',
    'U8',
    'Changes > Restore',
    'human-only',
    'destructive',
  ),
  ref(
    'zcode',
    'file-tree',
    'restored/source-ts/packages/ui/src/workspaceFileTreeRestoration.ts',
    'adopted',
    'uc.file.tree.browse',
    'U7',
    'Files',
  ),
  ref(
    'zcode',
    'file-read-preview',
    'restored/source-ts/packages/server/local-services.ts#createFileService',
    'adopted',
    'uc.file.read',
    'U7',
    'Files editor',
  ),
  ref(
    'zcode',
    'file-edit',
    'restored/source-ts/packages/server/local-services.ts#createFileService',
    'merged',
    'uc.file.edit',
    'U7',
    'Files editor',
    'proposal',
    'write',
    'workspace',
  ),
  ref(
    'zcode',
    'composer-attachments',
    'restored/source-ts/packages/ui/src/composerAttachments.ts',
    'adopted',
    'uc.composer.attachment.add',
    'U14',
    'Composer',
  ),
  ref(
    'zcode',
    'composer-mentions',
    'restored/source-ts/packages/ui/src/mentionHooks.ts',
    'adopted',
    'uc.composer.mention.insert',
    'U14',
    'Composer',
  ),
  ref(
    'zcode',
    'changes-diff',
    'restored/source-ts/packages/ui/src/gitActionMenuRestoration.ts',
    'adopted',
    'uc.change.diff.review',
    'U8',
    'Changes',
  ),
  ref(
    'zcode',
    'git-status',
    'restored/source-ts/packages/server/git-service.ts',
    'adopted',
    'uc.git.status',
    'U8',
    'Changes and Git',
  ),
  ref(
    'zcode',
    'git-commit',
    'restored/source-ts/packages/ui/src/gitActionMenuRestoration.ts',
    'adopted',
    'uc.git.commit',
    'U8',
    'Git action menu',
    'human-only',
    'write',
    'workspace',
  ),
  ref(
    'zcode',
    'git-push',
    'restored/source-ts/packages/ui/src/gitActionMenuRestoration.ts',
    'adopted',
    'uc.git.push',
    'U8',
    'Git action menu',
    'human-only',
    'external',
    'network',
  ),
  ref(
    'zcode',
    'terminal',
    'restored/source-ts/packages/server/local-services.ts#createTerminalService',
    'merged',
    'uc.terminal.manage',
    'U9',
    'Terminal and Jobs',
    'proposal',
    'external',
    'local-process',
  ),
  ref(
    'zcode',
    'browser-preview',
    'restored/source-ts/packages/ui/src/browserRestoration.ts',
    'adopted',
    'uc.browser.preview',
    'U9',
    'Browser',
  ),
  ref(
    'zcode',
    'command-center',
    'restored/source-ts/packages/ui/src/commandCenterRestoration.ts',
    'merged',
    'uc.command-palette.open',
    'U14',
    'Command palette',
  ),
  ref(
    'zcode',
    'custom-commands',
    'restored/source-ts/packages/server/commands-service.ts',
    'merged',
    'uc.template.command.manage',
    'U10',
    'Template Library',
  ),
  ref(
    'zcode',
    'model-settings',
    'restored/source-ts/packages/server/model-provider-service.ts',
    'merged',
    'uc.model.provider.configure',
    'U12',
    'Providers and Models',
  ),
  ref(
    'zcode',
    'usage-diagnostics',
    'restored/source-ts/packages/ui/src/components/UsageSettings.tsx',
    'adopted',
    'uc.usage.inspect',
    'U14',
    'Usage and diagnostics',
  ),
  ref(
    'zcode',
    'skills',
    'restored/source-ts/packages/server/skills-service.ts',
    'merged',
    'uc.skill.manage',
    'U12',
    'Skills settings',
  ),
  ref(
    'zcode',
    'subagents',
    'restored/source-ts/packages/server/subagents-service.ts',
    'merged',
    'uc.child-agent.manage',
    'U11',
    'Child Sessions and Agents',
  ),
  ref(
    'zcode',
    'plugins',
    'restored/source-ts/packages/server/plugins-service.ts',
    'merged',
    'uc.plugin.manage',
    'U12',
    'Plugins settings',
  ),
  ref(
    'zcode',
    'mcp-sync',
    'restored/source-ts/packages/server/mcp-sync.ts',
    'merged',
    'uc.mcp.manage',
    'U12',
    'MCP settings',
  ),
  ref(
    'zcode',
    'repo-wiki',
    'restored/source-ts/packages/server/repo-wiki.ts',
    'merged',
    'uc.knowledge.generate',
    'U7',
    'Project Knowledge',
  ),
  ref(
    'zcode',
    'remote-targets',
    'restored/source-ts/packages/services/remote-target.ts',
    'merged',
    'uc.server-profile.remote-workspace',
    'U12',
    'Server profiles',
  ),
  ref(
    'zcode',
    'auto-update',
    'restored/docs/version-3.3.4-restoration-map.md',
    'adopted',
    'uc.compatibility.update-guidance',
    'U12',
    'Settings > Diagnostics',
  ),
  ref(
    'zcode',
    'team-members',
    'restored/source-ts/packages/ui/src/components/UsageSettings.tsx',
    'excluded',
    'uc.reference.zcode.team-members',
    'U2',
    'Excluded by product identity',
  ),
  ref(
    'zcode',
    'coding-plan-billing',
    'restored/source-ts/packages/server/coding-plan-subscription.ts',
    'excluded',
    'uc.reference.zcode.billing',
    'U2',
    'Excluded by product identity',
  ),
  ref(
    'zcode',
    'whiteboard',
    'restored/source-ts/packages/ui/src/lexicalTypeAheadDecls.ts',
    'excluded',
    'uc.reference.zcode.whiteboard',
    'U2',
    'Excluded by product identity',
  ),
  ref(
    'zcode',
    'web-remote-control',
    'restored/source-ts/packages/ui/src/webRemoteTaskViewRestoration.ts',
    'merged',
    'uc.server-profile.remote-control',
    'U12',
    'Server profiles',
  ),

  ref('dsh', 'workspace-shell', 'packages/client/ui-workspace', 'merged', 'uc.workspace.shell', 'U14', 'Workbench'),
  ref('dsh', 'task-sidebar', 'packages/client/ui-sidebar', 'merged', 'uc.session.navigation', 'U14', 'Projects and Sessions'),
  ref(
    'dsh',
    'conversation',
    'packages/client/ui-conversation',
    'merged',
    'uc.conversation.render',
    'U14',
    'Conversation',
  ),
  ref(
    'dsh',
    'input-queue',
    'packages/client/ui-conversation/src/client/queue',
    'adopted',
    'uc.composer.queue.manage',
    'U10',
    'Composer queue',
  ),
  ref('dsh', 'plan-mode', 'packages/plan/plan-mode', 'merged', 'uc.plan.manage', 'U10', 'Plan panel'),
  ref('dsh', 'goal', 'packages/goal/goal', 'merged', 'uc.goal.manage', 'U10', 'Goal panel'),
  ref('dsh', 'todo', 'packages/todo/tool-todo', 'merged', 'uc.todo.manage', 'U10', 'Todo panel'),
  ref(
    'dsh',
    'workflow-definition',
    'packages/workflow/workflow',
    'adopted',
    'uc.workflow.manage',
    'U10',
    'Workflow Library',
  ),
  ref(
    'dsh',
    'workflow-run',
    'packages/client/ui-workflow-run',
    'adopted',
    'uc.workflow.run',
    'U10',
    'Workflow run panel',
  ),
  ref(
    'dsh',
    'schedule-automation',
    'packages/schedule/schedule',
    'adopted',
    'uc.automation.schedule',
    'U10',
    'Automation',
  ),
  ref('dsh', 'jobs', 'packages/jobs/jobs', 'merged', 'uc.job.manage', 'U9', 'Jobs'),
  ref(
    'dsh',
    'attachments',
    'packages/attachment/attachment',
    'merged',
    'uc.composer.attachment.add',
    'U14',
    'Composer',
  ),
  ref(
    'dsh',
    'user-questions',
    'packages/interaction/user-questions',
    'merged',
    'uc.action-proposal.answer',
    'U3',
    'Conversation interaction',
  ),
  ref(
    'dsh',
    'permission-presets',
    'packages/interaction/permission-presets',
    'merged',
    'uc.permission.profile.select',
    'U12',
    'Composer and Permissions',
  ),
  ref(
    'dsh',
    'commands',
    'packages/interaction/commands',
    'merged',
    'uc.command-palette.execute',
    'U14',
    'Command palette',
  ),
  ref('dsh', 'skills', 'packages/skill/skill', 'merged', 'uc.skill.manage', 'U12', 'Skills settings'),
  ref(
    'dsh',
    'agent-presets',
    'packages/client/ui-agent-preset',
    'adopted',
    'uc.agent-preset.manage',
    'U12',
    'Agents settings',
  ),
  ref('dsh', 'subagents', 'packages/subagent/subagent', 'merged', 'uc.child-agent.manage', 'U11', 'Child Sessions'),
  ref(
    'dsh',
    'subagent-control',
    'packages/subagent/tool-subagent-control',
    'adopted',
    'uc.child-agent.control',
    'U11',
    'Child Session controls',
  ),
  ref(
    'dsh',
    'checkpoint-recovery',
    'packages/session/session-checkpoint-policy',
    'adopted',
    'uc.session.recover-checkpoint',
    'U16',
    'Recovery diagnostics',
  ),
  ref(
    'dsh',
    'compaction-checkpoint',
    'packages/compaction/compaction/src/checkpoint.ts',
    'merged',
    'uc.session.compact',
    'U10',
    'Conversation action menu',
  ),
  ref(
    'dsh',
    'session-query',
    'packages/session-query/session-query',
    'adopted',
    'uc.search.session-query',
    'U7',
    'Search',
  ),
  ref(
    'dsh',
    'session-export',
    'packages/session-query/session-log-export',
    'adopted',
    'uc.session.export',
    'U7',
    'Session action menu',
  ),
  ref(
    'dsh',
    'plugin-slots',
    'packages/client/ui-slots',
    'merged',
    'uc.web.plugin-slot.contribute',
    'U12',
    'Declarative host slots',
  ),
  ref(
    'dsh',
    'plugin-inventory',
    'packages/host/plugin-inventory',
    'merged',
    'uc.plugin.inventory',
    'U12',
    'Plugins settings',
  ),
  ref('dsh', 'deliverables', 'packages/client/ui-deliverables', 'merged', 'uc.artifact.inspect', 'U7', 'Artifacts'),
  ref('dsh', 'trajectory', 'packages/client/ui-trajectory', 'merged', 'uc.activity.inspect', 'U14', 'Activity center'),
  ref(
    'dsh',
    'directory-picker',
    'packages/client/ui-directory-picker-browse',
    'merged',
    'uc.project.directory.select',
    'U4',
    'Add Project',
  ),
  ref('dsh', 'model-selection', 'packages/client/ui-model-selection', 'merged', 'uc.model.select', 'U12', 'Composer'),
  ref(
    'dsh',
    'feedback-command',
    'packages/feedback/command-feedback',
    'excluded',
    'uc.reference.dsh.feedback-command',
    'U2',
    'Excluded by product identity',
  ),
];

function ref(
  source: ReferenceSpec['source'],
  action: string,
  sourceLocation: string,
  classification: ReferenceSpec['classification'],
  useCaseId: string,
  owningUnit: OwningUnit,
  uiDestination: string,
  agentClass: AgentActionClass = 'direct',
  effect: EffectClass = 'write',
  egress: EgressClass = 'none',
): ReferenceSpec {
  const excluded = classification === 'excluded';
  return {
    source,
    action,
    sourceLocation,
    classification,
    decisionReason: excluded
      ? exclusionReason(source, action)
      : classification === 'merged'
        ? 'The user goal is applicable, but Cortx unifies it with the canonical product use case instead of copying a parallel module.'
        : 'The user-visible capability fits the single-developer Cortx workbench identity and is adopted into the canonical product use case.',
    useCaseId,
    supportedAdapters: excluded
      ? ['Classification gate']
      : ['Web', 'HTTP', agentClass === 'ui-only' ? 'UI-only' : 'Agent policy'],
    uiDestination,
    agentClass,
    effect,
    egress,
    tests: excluded ? ['tests/capability-parity.test.ts'] : [`planned:${owningUnit}:conformance:${useCaseId}`],
    migrationDestination: excluded
      ? `Excluded in U2: ${exclusionReason(source, action)}`
      : `Owning ${owningUnit} canonical use case ${useCaseId}`,
    owningUnit,
  };
}

function exclusionReason(source: ReferenceSpec['source'], action: string): string {
  if (action === 'realtime-voice')
    return 'Cortx is a text-first coding workbench; realtime voice transport is not part of its product identity.';
  if (action === 'account-login')
    return 'Cortx uses explicit Server profiles and Provider credentials, not a Codex vendor account plane.';
  if (action.includes('feedback'))
    return 'Vendor feedback submission is an operational channel, not a workspace capability.';
  if (action === 'team-members')
    return 'The settled product identity is a single-developer workbench, not a team administration plane.';
  if (action === 'coding-plan-billing')
    return 'Provider subscription and billing management belongs to the Provider, not Cortx.';
  if (action === 'whiteboard')
    return 'A freeform whiteboard is outside the coding workbench workflow and durable product model.';
  return `${source} ${action} does not fit the settled Cortx product identity.`;
}

function referenceRows(): CapabilityParityRow[] {
  return REFERENCE_SPECS.map((spec) => {
    const migratedU7 = MIGRATED_U7_REFERENCE_USE_CASES[spec.useCaseId];
    const migratedU8 = MIGRATED_U8_REFERENCE_USE_CASES[spec.useCaseId];
    const migratedU9 = MIGRATED_U9_REFERENCE_USE_CASES[spec.useCaseId];
    const migratedU10 = MIGRATED_U10_REFERENCE_USE_CASES[spec.useCaseId];
    const migratedU11 = MIGRATED_U11_REFERENCE_USE_CASES[spec.useCaseId];
    const migratedU12 = MIGRATED_U12_REFERENCE_USE_CASES[spec.useCaseId];
    const migratedU14 = MIGRATED_U14_REFERENCE_USE_CASES[spec.useCaseId];
    const migratedU16 = MIGRATED_RELEASE_REFERENCE_USE_CASES[spec.useCaseId];
    const migratedUseCases = migratedU7 ?? migratedU8 ?? migratedU9 ?? migratedU10 ?? migratedU11 ?? migratedU12 ?? migratedU14 ?? migratedU16;
    return {
      stableActionId: `reference.${spec.source}.${spec.action}`,
      canonicalUseCaseId: spec.useCaseId,
      evidenceKeys: [`reference:${spec.source}:${spec.action}`],
      source: spec.source,
      sourceLocation: spec.sourceLocation,
      referenceRevision: PINNED_REFERENCE_REVISIONS[spec.source],
      classification: spec.classification,
      decisionReason: spec.decisionReason,
      supportedAdapters: spec.supportedAdapters,
      requirementIds: migratedUseCases
        ? migratedU16
          ? ['R8', 'R9', 'R21', 'R26', 'R29', 'R30', 'R31', 'R39', 'R61', 'R76', 'R87', 'R99', 'R100', 'R114']
          : migratedU14
          ? ['R1', 'R2', 'R3', 'R4', 'R5', 'R8', 'R9', 'R10', 'R11', 'R21', 'R22', 'R23', 'R25', 'R26', 'R33', 'R41', 'R44', 'R47', 'R48', 'R49', 'R50', 'R51', 'R52', 'R53', 'R54', 'R55', 'R56', 'R57', 'R58', 'R59', 'R60', 'R61', 'R69', 'R70', 'R71', 'R72', 'R73', 'R74', 'R75', 'R76', 'R77', 'R78', 'R79', 'R80', 'R81', 'R82', 'R83', 'R84', 'R85', 'R86', 'R87', 'R91', 'R92', 'R93', 'R94', 'R95', 'R96', 'R97', 'R98', 'R100', 'R105', 'R106', 'R108', 'R113', 'R114']
          : migratedU12
          ? ['R28', 'R41', 'R42', 'R61', 'R62', 'R63', 'R64', 'R65', 'R66', 'R67', 'R68', 'R69', 'R70', 'R71', 'R72', 'R76', 'R82', 'R84', 'R86', 'R87', 'R91', 'R92', 'R93', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R107', 'R108', 'R109', 'R110', 'R111', 'R112', 'R113', 'R114', 'R115']
          : migratedU11
          ? ['R27', 'R33', 'R41', 'R55', 'R56', 'R64', 'R65', 'R66', 'R67', 'R68', 'R73', 'R77', 'R91', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R107', 'R108', 'R109', 'R110', 'R111', 'R112', 'R113', 'R114', 'R115']
          : migratedU10
          ? ['R24', 'R41', 'R50', 'R51', 'R52', 'R53', 'R60', 'R73', 'R77', 'R83', 'R84', 'R85', 'R92', 'R93', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R107', 'R108', 'R109', 'R110', 'R111', 'R114']
          : migratedU9
          ? ['R18', 'R19', 'R20', 'R47', 'R48', 'R49', 'R53', 'R54', 'R57', 'R58', 'R59', 'R60', 'R77', 'R79', 'R82', 'R92', 'R93', 'R94', 'R95', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R110', 'R111', 'R112', 'R113']
          : migratedU8
          ? ['R15', 'R16', 'R17', 'R20', 'R59', 'R60', 'R101', 'R102', 'R103', 'R104', 'R105', 'R106', 'R107', 'R112', 'R113', 'R114']
          : ['R12', 'R13', 'R14', 'R15', 'R16', 'R54', 'R78', 'R79', 'R80', 'R81', 'R82', 'R83', 'R84', 'R101', 'R102', 'R103', 'R104', 'R113', 'R114']
        : ['R9', 'R114'],
      uiDestination: spec.uiDestination,
      agentClass: spec.agentClass,
      effect: migratedUseCases
        ? migratedU14
          ? 'presentation'
          : migratedU12
          ? migratedUseCases.every((useCaseId) => U12_READ_USE_CASES.has(useCaseId)) ? 'read' : spec.effect
          : migratedU11
          ? migratedUseCases.every((useCaseId) => U11_READ_USE_CASES.has(useCaseId)) ? 'read' : spec.effect
          : migratedU10
          ? migratedUseCases.every((useCaseId) => U10_READ_USE_CASES.has(useCaseId)) ? 'read' : spec.effect
          : migratedU9
          ? migratedUseCases.every((useCaseId) => U9_READ_USE_CASES.has(useCaseId))
            ? 'read'
            : migratedUseCases.some((useCaseId) => useCaseId.startsWith('uc.browser.preview.'))
              ? 'external'
              : spec.effect
          : migratedU8 && !migratedUseCases.every((useCaseId) => U8_READ_USE_CASES.has(useCaseId))
            ? spec.effect
            : 'read'
        : spec.effect,
      egress: migratedU14
        ? 'none'
        : migratedU11
        ? 'none'
        : migratedU12
        ? migratedUseCases.some((useCaseId) => useCaseId.startsWith('uc.admin.provider.'))
          ? 'provider'
          : migratedUseCases.includes('uc.admin.plugin.lifecycle')
            ? 'plugin-source'
            : 'none'
        : migratedU10
        ? 'none'
        : migratedU9
        ? migratedUseCases.some((useCaseId) => useCaseId.startsWith('uc.browser.preview.')) ? 'network' : 'local-process'
        : migratedU8
        ? migratedUseCases.includes('uc.git.publish') ? 'provider' : 'workspace'
        : migratedUseCases && spec.useCaseId.startsWith('uc.file.') ? 'workspace' : spec.egress,
      tests: migratedUseCases ? [...(migratedU16 ? U16_RELEASE_CONFORMANCE_TESTS : migratedU14 ? U14_CONFORMANCE_TESTS : migratedU12 ? U12_CONFORMANCE_TESTS : migratedU11 ? U11_CONFORMANCE_TESTS : migratedU10 ? U10_CONFORMANCE_TESTS : migratedU9 ? U9_CONFORMANCE_TESTS : migratedU8 ? U8_CONFORMANCE_TESTS : U7_CONFORMANCE_TESTS)] : spec.tests,
      migrationDestination: migratedUseCases
        ? `${migratedU16 ? 'U16 release conformance and staged migration closure' : migratedU14 ? 'U14 ProductShell / Home / conversation / composer / discovery surfaces' : migratedU12 ? 'U12 AdminDomainService / AdminController / capability and Settings surfaces' : migratedU11 ? 'U11 ChildAgentDomainService' : migratedU10 ? 'U10 OrchestrationService' : migratedU9 ? 'U9 ProcessDomainService / BrowserPreviewDomainService' : migratedU8 ? 'U8 ChangesDomainService' : 'U7 WorkbenchDomainService'} canonical use cases: ${migratedUseCases.join(', ')}`
        : spec.migrationDestination,
      migrationStatus: spec.classification === 'excluded' ? 'excluded' : migratedUseCases ? 'migrated' : 'planned',
      owningUnit: spec.owningUnit,
    };
  });
}

export const CAPABILITY_PARITY_MATRIX: CapabilityParityRow[] = [...currentRows(), ...referenceRows()].sort(
  (left, right) => left.stableActionId.localeCompare(right.stableActionId),
);

const LEGAL_CLASSIFICATIONS = new Set<CapabilityClassification>(['adopted', 'current', 'excluded', 'merged']);
const LEGAL_OWNERS = new Set<OwningUnit>([
  'U2',
  'U3',
  'U4',
  'U5',
  'U6',
  'U7',
  'U8',
  'U9',
  'U10',
  'U11',
  'U12',
  'U13',
  'U14',
  'U15',
  'U16',
]);
const LEGAL_REVISIONS = new Set<string>([
  CURRENT_CORTX_BASELINE_REVISION,
  TASK20_RECONCILIATION_REVISION,
  WORKBENCH_REVISION,
  ...Object.values(PINNED_REFERENCE_REVISIONS),
]);

export function validateCapabilityParity(
  rows: readonly CapabilityParityRow[],
  discovered = discoverCurrentActions(),
): string[] {
  const issues: string[] = [];
  const stableIds = new Set<string>();
  const evidenceOwners = new Map<string, string>();
  const requiredStringFields: Array<keyof CapabilityParityRow> = [
    'stableActionId',
    'canonicalUseCaseId',
    'sourceLocation',
    'referenceRevision',
    'decisionReason',
    'uiDestination',
    'migrationDestination',
  ];

  for (const row of rows) {
    if (stableIds.has(row.stableActionId)) issues.push(`duplicate stable action ID: ${row.stableActionId}`);
    stableIds.add(row.stableActionId);
    for (const field of requiredStringFields) {
      if (typeof row[field] !== 'string' || !(row[field] as string).trim()) {
        issues.push(`${row.stableActionId}: ${field} must be non-empty`);
      }
    }
    for (const [field, values] of [
      ['evidenceKeys', row.evidenceKeys],
      ['supportedAdapters', row.supportedAdapters],
      ['requirementIds', row.requirementIds],
      ['tests', row.tests],
    ] as const) {
      if (!values.length || values.some((value) => !value.trim()))
        issues.push(`${row.stableActionId}: ${field} must be non-empty`);
    }
    if (!LEGAL_CLASSIFICATIONS.has(row.classification)) {
      issues.push(`${row.stableActionId}: illegal classification ${String(row.classification)}`);
    }
    if (!LEGAL_OWNERS.has(row.owningUnit))
      issues.push(`${row.stableActionId}: illegal owning unit ${String(row.owningUnit)}`);
    if (!LEGAL_REVISIONS.has(row.referenceRevision)) {
      issues.push(`${row.stableActionId}: reference revision ${row.referenceRevision} is not pinned`);
    }
    if (row.source !== 'cortx' && row.referenceRevision !== PINNED_REFERENCE_REVISIONS[row.source]) {
      issues.push(`${row.stableActionId}: ${row.source} revision drifted from its frozen reference`);
    }
    if (
      row.classification === 'excluded' &&
      !row.decisionReason.includes('not') &&
      !row.decisionReason.includes('outside')
    ) {
      issues.push(`${row.stableActionId}: excluded row must state a product-identity reason`);
    }
    if (row.migrationStatus === 'planned' && !/^U(?:[2-9]|1[0-6])$/.test(row.owningUnit)) {
      issues.push(`${row.stableActionId}: planned row requires an owning U-ID`);
    }
    if (row.migrationStatus === 'planned') {
      issues.push(`${row.stableActionId}: release matrix cannot contain planned capability rows`);
    }
    if (row.tests.some((test) => test.startsWith('planned:'))) {
      issues.push(`${row.stableActionId}: release matrix cannot contain placeholder conformance tests`);
    }
    for (const key of row.evidenceKeys) {
      const owner = evidenceOwners.get(key);
      if (owner) issues.push(`duplicate evidence key: ${key} (${owner}, ${row.stableActionId})`);
      evidenceOwners.set(key, row.stableActionId);
    }
  }

  for (const action of discovered) {
    if (!evidenceOwners.has(action.key)) issues.push(`missing discovered action: ${action.key}`);
  }
  for (const key of FROZEN_CURRENT_ACTION_KEYS) {
    if (!evidenceOwners.has(key)) issues.push(`unmapped frozen action: ${key}`);
  }
  const discoveredKeys = new Set(discovered.map(action => action.key));
  for (const key of Object.keys(WORKBENCH_ACTION_USE_CASES)) {
    if (!discoveredKeys.has(key)) issues.push(`stale workbench action: ${key}`);
  }
  return issues.sort();
}
