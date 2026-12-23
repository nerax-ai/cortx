import type { AgentCatalogEntry, AgentPluginCatalogEntry, AgentPluginChange, AgentPluginInstallRequest, AgentPluginUpdateRequest } from '../packages/sdk/src/agent-plugins.js';
import type { RuntimeAgentLaunchRequest } from '../packages/runtime/src/runtime.js';
import type {
  RuntimeCommandOptions, RuntimeSessionCopyRequest, RuntimeFollowUpAdmission, RuntimeSessionCreateRequest,
  RuntimeSessionInfo, RuntimeSessionUpdateRequest,
} from '../packages/runtime/src/session.js';
import type { SkillInfo } from '../packages/sdk/src/skill.js';
import type { errorResponse } from '../packages/server/src/http.js';
import type { CreateProjectInput, RegisterSessionInput } from '../packages/runtime/src/product-sessions/types.js';
import type { PortableProject, PortableProjectSession } from '../packages/sdk/src/envelopes/product.js';
import type { PortableTemplate, PortableTemplateBody, PortableTemplateList, PortableTemplateListItem } from '../packages/sdk/src/orchestration.js';
import type { PluginAdminAction, PluginAdminResult, PluginAdminEventDelivery, PluginAdminSnapshot, PluginAdminCatalogEntry, PluginAdminDescriptor, PluginAdminLock } from '../../synax/packages/sdk/src/common/plugin-admin.js';
import type { ProductProjectionBaseline, SessionProjectionReadModel } from '../packages/runtime/src/projections/product-projection.js';
import type { ProductProjectionPacket } from '../packages/server/src/routes/product-routes.js';
import type { publicSessionSummary } from '../packages/server/src/routes/session-summary-serialization.js';
import type { PortableActionExecutionReceipt } from '../packages/sdk/src/envelopes/proposal.js';
import type { PortableAdminInventory, PortableAdminCommand, PortableAdminCommandResult } from '../packages/sdk/src/admin.js';
import type { PortableSessionContextSnapshot } from '../packages/sdk/src/agents.js';
import type { ChangesDomainService } from '../packages/runtime/src/changes/service.js';
import type { PortableReviewSummary } from '../packages/sdk/src/changes.js';
import type { WorkbenchController, WorkbenchDownload } from '../packages/client/src/workbench/controller.js';
import type { PortableWorkspacePage, PortableWorkspacePreview, PortableWorkspaceMutationResult } from '../packages/sdk/src/workbench.js';
import type { BrowserPreviewDomainService } from '../packages/runtime/src/browser/service.js';
import type { PortableBrowserPreviewBinding } from '../packages/sdk/src/browser.js';
import type { PortableProcessOperation, PortableProcessListPage } from '../packages/sdk/src/operations.js';
import type { OperationsController } from '../packages/client/src/operations/controller.js';
import type { ProductController } from '../packages/client/src/product/controller.js';
import type { OrchestrationController } from '../packages/client/src/orchestration/controller.js';
import type { AgentsController, CreateChildSessionCommand } from '../packages/client/src/agents/controller.js';
import type { ChangesController } from '../packages/client/src/changes/controller.js';
import type { AdminDomainService } from '../packages/runtime/src/admin/service.js';
import type { WebWorkspaceDirectoryListing } from '../packages/client/src/session/contracts.js';
import type { CortxRuntime } from '../packages/runtime/src/runtime.js';
import type { listServerModels } from '../packages/server/src/routes/catalog-routes.js';
import type { protocolHandshake } from '../packages/server/src/middleware/protocol.js';

/** Identity may also arrive through Idempotency-Key, as enforced by the existing HTTP boundary. */
type ProductCommandIdentity = { commandId?: RegisterSessionInput['commandId'] };
type TemplateWriteBody = Omit<PortableTemplateBody, 'unavailableAgentPreset'>;
type WireBody<T> = Omit<T, 'projectId' | 'sessionId'> & ProductCommandIdentity;

interface MessageRequest extends RuntimeCommandOptions {
  /** @pattern \S */
  message: string;
}

/** Wire wrappers around the existing source DTOs; not another runtime protocol. */
export interface ResourceHttpSchemas {
  ProtocolHandshake: ReturnType<typeof protocolHandshake>;
  ModelCatalog: { models: ReturnType<typeof listServerModels> };
  ToolProfileCatalog: { toolProfiles: Awaited<ReturnType<CortxRuntime['listToolProfiles']>> };
  WorkspaceDirectories: WebWorkspaceDirectoryListing;
  SessionDeleted: { ok: true };
  RevisionInput: Pick<Parameters<ProductController['archiveProject']>[0], 'expectedRevision'> & ProductCommandIdentity;
  ProjectRenameInput: WireBody<Parameters<ProductController['renameProject']>[0]>;
  ProjectPinInput: WireBody<Parameters<ProductController['setProjectPinned']>[0]>;
  SessionRenameInput: WireBody<Parameters<ProductController['renameSession']>[0]>;
  SessionPinInput: WireBody<Parameters<ProductController['setSessionPinned']>[0]>;
  ForkAtInput: { point: NonNullable<RuntimeSessionCopyRequest['point']>; commandId: string };
  SessionForkInput: WireBody<Parameters<ProductController['forkSession']>[0]>;
  SessionCopyInput: WireBody<Parameters<ProductController['duplicateSession']>[0]>;
  SessionTrashInput: WireBody<Parameters<ProductController['trashSession']>[0]>;
  AdminProfile: { profile: ReturnType<AdminDomainService['profile']> };
  AdminActions: { catalog: ReturnType<AdminDomainService['actionCatalog']> };
  AdminDiagnostics: { diagnostics: Awaited<ReturnType<AdminDomainService['diagnostics']>> };
  WorkspaceCreateInput: WireBody<Parameters<WorkbenchController['createFile']>[0]>;
  WorkspaceRenameInput: WireBody<Parameters<WorkbenchController['renameFile']>[0]>;
  WorkspaceMoveInput: WireBody<Parameters<WorkbenchController['moveFile']>[0]>;
  WorkspaceUploadInput: WireBody<Parameters<WorkbenchController['uploadFile']>[0]>;
  WorkspaceTrashInput: WireBody<Parameters<WorkbenchController['trashFile']>[0]>;
  ArtifactList: { artifacts: Awaited<ReturnType<WorkbenchController['listArtifacts']>> };
  ArtifactPreview: Awaited<ReturnType<WorkbenchController['previewArtifact']>>;
  Knowledge: Awaited<ReturnType<WorkbenchController['readKnowledge']>>;
  Search: Awaited<ReturnType<WorkbenchController['search']>>;
  ChildList: { children: Awaited<ReturnType<AgentsController['loadChildren']>> };
  ChildCreateInput: Omit<CreateChildSessionCommand, 'projectId' | 'parentSessionId' | 'expectedParentRevision'> & { expectedRevision: CreateChildSessionCommand['expectedParentRevision'] } & ProductCommandIdentity;
  ChildCreated: { result: Awaited<ReturnType<AgentsController['createChildSession']>> };
  ChildMessageInput: Pick<Parameters<AgentsController['messageChild']>[0], 'message' | 'expectedRevision'> & ProductCommandIdentity;
  ChildInterruptInput: Pick<Parameters<AgentsController['interruptChild']>[0], 'reason' | 'expectedRevision'> & ProductCommandIdentity;
  Changes: Awaited<ReturnType<ChangesController['loadChanges']>>;
  GitStageInput: WireBody<Parameters<ChangesController['stage']>[0]>;
  GitCommitInput: WireBody<Parameters<ChangesController['commit']>[0]>;
  GitPublishInput: WireBody<Parameters<ChangesController['publish']>[0]>;
  GitDiscardInput: WireBody<Parameters<ChangesController['discard']>[0]>;
  ProcessInput: Pick<Parameters<OperationsController['sendInput']>[0], 'expectedRevision' | 'input'> & ProductCommandIdentity;
  GitMutation: Awaited<ReturnType<ChangesController['stage']>>;
  OrchestrationContext: { context: Awaited<ReturnType<OrchestrationController['loadSessionContext']>> };
  GoalInput: WireBody<Parameters<OrchestrationController['putGoal']>[0]>;
  GoalRead: { goal: Awaited<ReturnType<OrchestrationController['putGoal']>> };
  PlanInput: WireBody<Parameters<OrchestrationController['putPlan']>[0]>;
  PlanRead: { plan: Awaited<ReturnType<OrchestrationController['putPlan']>> };
  PlanStepInput: Omit<WireBody<Parameters<OrchestrationController['updatePlanStep']>[0]>, 'planId' | 'stepId'>;
  WorkflowList: { workflows: Awaited<ReturnType<OrchestrationController['listWorkflows']>> };
  WorkflowInput: Parameters<OrchestrationController['createWorkflow']>[0] & ProductCommandIdentity;
  WorkflowRead: { workflow: Awaited<ReturnType<OrchestrationController['createWorkflow']>> };
  WorkflowStartInput: WireBody<Parameters<OrchestrationController['startWorkflow']>[0]>;
  WorkflowControlInput: Omit<WireBody<Parameters<OrchestrationController['controlWorkflow']>[0]>, 'workflowRunId'>;
  WorkflowRun: { workflowRun: Awaited<ReturnType<OrchestrationController['startWorkflow']>> };
  AutomationList: { automations: Awaited<ReturnType<OrchestrationController['listAutomations']>> };
  AutomationInput: WireBody<Parameters<OrchestrationController['createAutomation']>[0]>;
  AutomationRead: { automation: Awaited<ReturnType<OrchestrationController['createAutomation']>> };
  WorkspaceSaveInput: Pick<Parameters<WorkbenchController['saveFile']>[0], 'path' | 'content' | 'expectedRevision'> & ProductCommandIdentity;
  WorkspacePage: PortableWorkspacePage;
  WorkspacePreview: PortableWorkspacePreview;
  WorkspaceDownload: WorkbenchDownload;
  WorkspaceMutation: PortableWorkspaceMutationResult;
  ProcessStartInput: Pick<Parameters<OperationsController['startProcess']>[0], 'command' | 'mode' | 'timeoutMs'> & ProductCommandIdentity;
  ProcessCancelInput: Pick<Parameters<OperationsController['cancel']>[0], 'expectedRevision'> & ProductCommandIdentity;
  ProcessOperation: PortableProcessOperation;
  ProcessList: PortableProcessListPage;
  BrowserPreviewInput: Pick<Parameters<BrowserPreviewDomainService['create']>[0], 'operationId' | 'url'> & ProductCommandIdentity;
  BrowserPreviewBinding: PortableBrowserPreviewBinding;
  BrowserPreviewContent: string;
  ExtensionAction: PluginAdminAction;
  ExtensionResult: PluginAdminResult;
  ExtensionSnapshot: Extract<PluginAdminResult, { ok: true }> & { action: 'snapshot.get'; data: PluginAdminSnapshot };
  ExtensionCatalog: Extract<PluginAdminResult, { ok: true }> & { action: 'catalog.list'; data: PluginAdminCatalogEntry[] };
  ExtensionDescriptors: Extract<PluginAdminResult, { ok: true }> & { action: 'descriptor.list'; data: PluginAdminDescriptor[] };
  ExtensionLock: Extract<PluginAdminResult, { ok: true }> & { action: 'lock.export'; data: PluginAdminLock };
  ExtensionError: Extract<PluginAdminResult, { ok: false }>;
  ExtensionEventPacket: PluginAdminEventDelivery;
  ProposalApprovalInput: {
    /** @pattern \S */
    expectedActionHash: Parameters<ChangesDomainService['approveProposal']>[1];
  };
  ProposalReceipt: PortableActionExecutionReceipt;
  ReviewSummary: PortableReviewSummary;
  ProductProjection: { projection: ProductProjectionBaseline };
  SessionProjection: { projection: Omit<SessionProjectionReadModel, 'runtimeSession'> & { runtimeSession?: ReturnType<typeof publicSessionSummary> } };
  ProductProjectionPacket: ProductProjectionPacket;
  AdminInventory: { inventory: PortableAdminInventory };
  AdminCommandInput: Omit<PortableAdminCommand, 'commandId'> & Partial<Pick<PortableAdminCommand, 'commandId'>>;
  AdminCommandResult: { result: PortableAdminCommandResult };
  AgentContext: { context: PortableSessionContextSnapshot };
  PluginCatalog: { plugins: AgentPluginCatalogEntry[] };
  AgentCatalog: { agents: AgentCatalogEntry[] };
  PluginInstalled: { plugin: AgentPluginCatalogEntry };
  PluginInstallInput: AgentPluginInstallRequest;
  PluginUpdateInput: AgentPluginUpdateRequest;
  PluginChangeInput: AgentPluginChange;
  PluginUninstalled: { id: string; cleanupPending: boolean };
  SessionCreateInput: Omit<RuntimeSessionCreateRequest, 'tools' | 'creatorPrincipalId'>;
  SessionUpdateInput: RuntimeSessionUpdateRequest & RuntimeCommandOptions;
  AgentLaunchInput: RuntimeAgentLaunchRequest & { session?: Omit<ResourceHttpSchemas['SessionCreateInput'], 'agent'> };
  SessionCreated: { sessionId: string; session: RuntimeSessionInfo };
  SessionRead: { session: RuntimeSessionInfo };
  SessionList: { sessions: RuntimeSessionInfo[] };
  SessionCommand: { ok: true; session: RuntimeSessionInfo };
  FollowUpAccepted: { ok: true; admission: RuntimeFollowUpAdmission; session: RuntimeSessionInfo };
  SkillCatalog: { skills: Array<Pick<SkillInfo, 'name' | 'description' | 'arguments' | 'dirPath'>> };
  MessageInput: MessageRequest;
  FollowUpInput: MessageRequest & { inputId?: string };
  AnswerInput: RuntimeCommandOptions & (
    | { toolCallId: string; response: string; expectedRequest: import('../packages/runtime/src/session.js').RuntimePendingInteraction; requestId?: never; answer?: never }
    | { requestId: string; answer: import('../packages/sdk/src/ui.js').InteractionAnswer; toolCallId?: never; response?: never; expectedRequest?: never }
  );
  CommandInput: RuntimeCommandOptions;
  ProjectCreateInput: Pick<CreateProjectInput, 'title' | 'workspacePath' | 'defaults'> & ProductCommandIdentity;
  ProjectRead: { project: PortableProject };
  ProductSessionRegisterInput: Pick<RegisterSessionInput, 'title' | 'expectedProjectRevision' | 'agentPreset' | 'overrides'> & Pick<PortableProjectSession, 'sessionId'> & ProductCommandIdentity;
  ProductSessionRead: { session: PortableProjectSession };
  ProductSessionList: { sessions: PortableProjectSession[] };
  TemplateCreateInput: Pick<PortableTemplate, 'scope' | 'kind' | 'name'> & Partial<Pick<PortableTemplate, 'description'>> & { body: TemplateWriteBody } & ProductCommandIdentity;
  TemplateUpdateInput: Partial<Pick<PortableTemplate, 'name' | 'description' | 'state'>> & { body?: TemplateWriteBody; expectedRevision: PortableTemplate['revision'] } & ProductCommandIdentity;
  TemplateApplyInput: Pick<PortableProjectSession, 'projectId'> & { expectedRevision: PortableTemplate['revision'] } & ProductCommandIdentity;
  TemplateRead: { template: PortableTemplate };
  TemplateList: PortableTemplateList;
  TemplateApplied: { application: { template: PortableTemplate; session: PortableProjectSession; inheritance: PortableTemplateListItem['inheritance'] } };
  Error: ReturnType<typeof errorResponse>['body'];
}
