import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { CATALOG_ENDPOINT_POLICIES } from '../packages/server/src/routes/catalog-routes.js';
import { SESSION_ENDPOINT_POLICIES } from '../packages/server/src/routes/session-routes.js';
import { PRODUCT_ENDPOINT_POLICIES } from '../packages/server/src/routes/product-routes.js';
import { ORCHESTRATION_ENDPOINT_POLICIES } from '../packages/server/src/routes/orchestration-routes.js';
import { PLUGIN_ADMIN_ENDPOINT_POLICIES } from '../packages/server/src/plugin-admin-http.js';
import { CHANGES_ENDPOINT_POLICIES } from '../packages/server/src/routes/changes-routes.js';
import { ADMIN_ENDPOINT_POLICIES } from '../packages/server/src/routes/admin-routes.js';
import { CHILD_AGENT_ENDPOINT_POLICIES } from '../packages/server/src/routes/child-agent-routes.js';
import { WORKBENCH_ENDPOINT_POLICIES } from '../packages/server/src/routes/workbench-routes.js';
import { OPERATION_ENDPOINT_POLICIES } from '../packages/server/src/routes/operation-routes.js';
import { PROTOCOL_ENDPOINT_POLICIES } from '../packages/server/src/middleware/protocol.js';
import { constrainAnswerInput, generateOpenApi, type HttpOperation } from './openapi.js';

const routes = [...CATALOG_ENDPOINT_POLICIES, ...SESSION_ENDPOINT_POLICIES, ...PRODUCT_ENDPOINT_POLICIES, ...ORCHESTRATION_ENDPOINT_POLICIES, ...PLUGIN_ADMIN_ENDPOINT_POLICIES, ...CHANGES_ENDPOINT_POLICIES, ...ADMIN_ENDPOINT_POLICIES, ...CHILD_AGENT_ENDPOINT_POLICIES, ...WORKBENCH_ENDPOINT_POLICIES, ...OPERATION_ENDPOINT_POLICIES, ...PROTOCOL_ENDPOINT_POLICIES];
const productIdentity = [{ name: 'Idempotency-Key', in: 'header' as const, required: false, schema: { type: 'string' as const }, description: 'Required unless commandId is supplied in JSON. JSON commandId takes precedence.' }];
const route = (method: string, path: string, contract: Omit<HttpOperation, 'method' | 'path'>): HttpOperation => {
  const actual = routes.find((item) => item.method === method && item.path === path);
  if (!actual) throw new Error(`Contract refers to an unregistered route: ${method} ${path}`);
  return {
    ...contract, method: actual.method, path: actual.path,
    // Only Session routes use Runtime incarnation/retry; Workspace and Browser use commandId.
    commandHeaders: contract.commandHeaders ?? (path.startsWith('/sessions/:id') && SESSION_ENDPOINT_POLICIES.some(item => item.path === path && item.method === method)
      && (method === 'PATCH' || method === 'POST')),
  };
};

/** Delivered resources and the Product/Template operations consuming their reference metadata. */
export const RESOURCE_HTTP_OPERATIONS = [
  route('GET', '/agents', { operationId: 'listAgents', response: 'AgentCatalog' }),
  route('POST', '/agents/launch', { operationId: 'launchAgent', request: 'AgentLaunchInput', bodyRequired: true, response: 'SessionCreated', status: 201 }),
  route('GET', '/agent-plugins', { operationId: 'listAgentPlugins', response: 'PluginCatalog' }),
  route('POST', '/agent-plugins/install', { operationId: 'installAgentPlugin', request: 'PluginInstallInput', bodyRequired: true, response: 'PluginInstalled', status: 201 }),
  route('PATCH', '/agent-plugins/:id', { operationId: 'manageAgentPlugin', request: 'PluginChangeInput', bodyRequired: true, response: 'PluginInstalled' }),
  route('POST', '/agent-plugins/:id/update', { operationId: 'updateAgentPlugin', request: 'PluginUpdateInput', response: 'PluginInstalled' }),
  route('DELETE', '/agent-plugins/:id', { operationId: 'uninstallAgentPlugin', response: 'PluginUninstalled' }),
  route('POST', '/sessions', { operationId: 'createSession', request: 'SessionCreateInput', response: 'SessionCreated', status: 201 }),
  route('GET', '/sessions', { operationId: 'listSessions', response: 'SessionList' }),
  route('GET', '/sessions/:id', { operationId: 'getSession', response: 'SessionRead' }),
  route('PATCH', '/sessions/:id', { operationId: 'updateSession', request: 'SessionUpdateInput', response: 'SessionRead' }),
  route('GET', '/sessions/:id/skills', { operationId: 'listSessionSkills', response: 'SkillCatalog' }),
  route('POST', '/sessions/:id/prompt', { operationId: 'promptSession', request: 'MessageInput', bodyRequired: true, response: 'SessionCommand' }),
  route('POST', '/sessions/:id/steer', { operationId: 'steerSession', request: 'MessageInput', bodyRequired: true, response: 'SessionCommand' }),
  route('POST', '/sessions/:id/follow-up', { operationId: 'followUpSession', request: 'FollowUpInput', bodyRequired: true, response: 'FollowUpAccepted' }),
  route('POST', '/sessions/:id/follow-up/:inputId/steer', { operationId: 'promoteFollowUp', request: 'CommandInput', response: 'SessionCommand' }),
  route('POST', '/sessions/:id/follow-up/:inputId/cancel', { operationId: 'cancelFollowUp', request: 'CommandInput', response: 'SessionCommand' }),
  route('POST', '/sessions/:id/fork-at', { operationId: 'forkRuntimeAt', request: 'ForkAtInput', bodyRequired: true, response: 'SessionCreated', status: 201 }),
  route('POST', '/sessions/:id/resume', { operationId: 'resumeSession', request: 'CommandInput', response: 'SessionCommand' }),
  route('POST', '/sessions/:id/abort', { operationId: 'abortSession', request: 'CommandInput', response: 'SessionCommand' }),
  route('POST', '/sessions/:id/answer', { operationId: 'answerSession', request: 'AnswerInput', bodyRequired: true, response: 'SessionCommand' }),
  route('POST', '/projects', { operationId: 'createProject', request: 'ProjectCreateInput', bodyRequired: true, response: 'ProjectRead', status: 201, parameters: productIdentity }),
  route('POST', '/projects/:id/sessions', { operationId: 'registerProductSession', request: 'ProductSessionRegisterInput', bodyRequired: true, response: 'ProductSessionRead', status: 201, parameters: productIdentity }),
  route('GET', '/projects/:id/sessions', { operationId: 'listProductSessions', response: 'ProductSessionList' }),
  route('GET', '/product/sessions/:id', { operationId: 'getProductSession', response: 'ProductSessionRead' }),
  route('POST', '/templates', { operationId: 'createTemplate', request: 'TemplateCreateInput', bodyRequired: true, response: 'TemplateRead', status: 201, parameters: productIdentity }),
  route('GET', '/templates', { operationId: 'listTemplates', response: 'TemplateList', parameters: [
    { name: 'projectId', in: 'query', required: false, schema: { type: 'string' } },
    { name: 'q', in: 'query', required: false, schema: { type: 'string' } },
  ] }),
  route('POST', '/templates/:templateId/update', { operationId: 'updateTemplate', request: 'TemplateUpdateInput', bodyRequired: true, response: 'TemplateRead', parameters: productIdentity }),
  route('POST', '/templates/:templateId/apply', { operationId: 'applyTemplate', request: 'TemplateApplyInput', bodyRequired: true, response: 'TemplateApplied', status: 201, parameters: productIdentity }),
] as const;

// Extension administration deliberately retains its PluginAdminResult envelope.
// Global body admission (413) precedes that adapter and uses Portable Error.
const extensionErrors = {
  errorStatuses: [400, 403, 404, 409, 413, 429, 500, 504],
  errorSchemas: Object.fromEntries([400, 403, 404, 409, 429, 500, 504].map(status => [status, 'ExtensionError'])),
};
const projectionCursor = [{ name: 'after', in: 'query' as const, required: false, schema: { type: 'string' as const } }];

/** Additional delivered management/projection slice, independently socket-covered. */
export const MANAGEMENT_HTTP_OPERATIONS = [
  route('POST', '/api/plugins/actions', { operationId: 'manageExtension', request: 'ExtensionAction', bodyRequired: true, response: 'ExtensionResult', ...extensionErrors }),
  route('GET', '/api/plugins/snapshot', { operationId: 'getExtensionSnapshot', response: 'ExtensionSnapshot', ...extensionErrors }),
  route('GET', '/api/plugins/catalog', { operationId: 'getExtensionCatalog', response: 'ExtensionCatalog', ...extensionErrors }),
  route('GET', '/api/plugins/descriptors', { operationId: 'getExtensionDescriptors', response: 'ExtensionDescriptors', parameters: [{ name: 'type', in: 'query', required: false, schema: { type: 'string' } }], ...extensionErrors }),
  route('GET', '/api/plugins/lock', { operationId: 'getExtensionLock', response: 'ExtensionLock', ...extensionErrors }),
  route('GET', '/api/plugins/events', { operationId: 'observeExtensions', response: 'ExtensionEventPacket', streamPacket: 'ExtensionEventPacket', parameters: [
    { name: 'afterCursor', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
    { name: 'capacity', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
  ], ...extensionErrors }),
  route('POST', '/action-proposals/:id/approve', { operationId: 'approveActionProposal', request: 'ProposalApprovalInput', bodyRequired: true, response: 'ProposalReceipt' }),
  route('GET', '/sessions/:id/review', { operationId: 'getSessionReview', response: 'ReviewSummary', parameters: [
    { name: 'scope', in: 'query', required: false, schema: { type: 'string', enum: ['workspace', 'session', 'turn'] } },
    { name: 'turnId', in: 'query', required: false, schema: { type: 'string' } },
    { name: 'sessionId', in: 'query', required: false, schema: { type: 'string' } },
    { name: 'path', in: 'query', required: false, schema: { type: 'string' } },
    { name: 'base', in: 'query', required: false, schema: { type: 'string' } },
    { name: 'staged', in: 'query', required: false, schema: { type: 'boolean' } },
    { name: 'contextLines', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
  ] }),
  route('GET', '/product/projection', { operationId: 'getProductProjection', response: 'ProductProjection' }),
  route('GET', '/product/feed', { operationId: 'observeProductProjection', response: 'ProductProjectionPacket', streamPacket: 'ProductProjectionPacket', parameters: projectionCursor }),
  route('GET', '/product/sessions/:id/projection', { operationId: 'getSessionProjection', response: 'SessionProjection' }),
  route('GET', '/product/sessions/:id/feed', { operationId: 'observeSessionProjection', response: 'ProductProjectionPacket', streamPacket: 'ProductProjectionPacket', parameters: projectionCursor }),
  route('GET', '/admin/inventory', { operationId: 'getAdminInventory', response: 'AdminInventory', parameters: [
    { name: 'scope', in: 'query', required: false, schema: { type: 'string', enum: ['global', 'project', 'session'] } },
    { name: 'projectId', in: 'query', required: false, schema: { type: 'string' } },
    { name: 'sessionId', in: 'query', required: false, schema: { type: 'string' } },
  ] }),
  route('POST', '/admin/commands', { operationId: 'executeAdminCommand', request: 'AdminCommandInput', bodyRequired: true, response: 'AdminCommandResult', parameters: productIdentity }),
  route('GET', '/sessions/:id/agent-context', { operationId: 'getSessionAgentContext', response: 'AgentContext' }),
] as const;

/** Raw edit reads and conditional save, consumed by the real browser editor. */
export const WORKSPACE_HTTP_OPERATIONS = [
  route('GET', '/sessions/:id/workspace', { operationId: 'listWorkspaceFiles', response: 'WorkspacePage', parameters: [
    { name: 'path', in: 'query', required: false, schema: { type: 'string' } },
    { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
    { name: 'selectedPath', in: 'query', required: false, schema: { type: 'string' } },
  ] }),
  route('GET', '/sessions/:id/workspace/preview', { operationId: 'previewWorkspaceFile', response: 'WorkspacePreview', parameters: [{ name: 'path', in: 'query', required: true, schema: { type: 'string' } }] }),
  route('GET', '/sessions/:id/workspace/download', { operationId: 'downloadWorkspaceFile', response: 'WorkspaceDownload', parameters: [{ name: 'path', in: 'query', required: true, schema: { type: 'string' } }] }),
  route('POST', '/sessions/:id/workspace/save', { operationId: 'saveWorkspaceText', request: 'WorkspaceSaveInput', bodyRequired: true, response: 'WorkspaceMutation', parameters: productIdentity, errorStatuses: [400, 401, 403, 404, 409, 413, 500, 502] }),
] as const;

/** Source-derived Process consumers; these commands use commandId, not Runtime retry headers. */
export const PROCESS_HTTP_OPERATIONS = [
  route('POST', '/sessions/:id/processes', { operationId: 'startSessionProcess', request: 'ProcessStartInput', bodyRequired: true, response: 'ProcessOperation', commandHeaders: false, parameters: productIdentity }),
  route('GET', '/sessions/:id/operations', { operationId: 'listSessionProcesses', response: 'ProcessList', parameters: [
    { name: 'cursor', in: 'query', required: false, schema: { type: 'string', pattern: '^\\d+$' } },
    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
  ] }),
  route('GET', '/sessions/:id/operations/:operationId', { operationId: 'readSessionProcess', response: 'ProcessOperation', parameters: [
    { name: 'after', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
    { name: 'generation', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
  ] }),
  route('POST', '/sessions/:id/operations/:operationId/cancel', { operationId: 'cancelSessionProcess', request: 'ProcessCancelInput', bodyRequired: true, response: 'ProcessOperation', commandHeaders: false, parameters: productIdentity }),
] as const;

/** The wildcard proxy is on a dedicated origin, never a workbench API path. */
export const BROWSER_HTTP_OPERATIONS: readonly HttpOperation[] = [
  route('POST', '/sessions/:id/browser-previews', { operationId: 'createBrowserPreview', request: 'BrowserPreviewInput', bodyRequired: true,
    response: 'BrowserPreviewBinding', commandHeaders: false, parameters: productIdentity }),
  ...(['GET', 'HEAD'] as const).map(method => {
    const policy = OPERATION_ENDPOINT_POLICIES.find(item => item.method === method && item.access === 'scoped-preview-token');
    if (!policy) throw new Error(`Missing Browser proxy policy for ${method}`);
    return { method, path: '/', operationId: method === 'GET' ? 'fetchBrowserPreview' : 'headBrowserPreview',
      response: 'BrowserPreviewContent', responseMediaTypes: ['*/*'], errorStatuses: [400, 403, 410, 413, 500] };
  }),
];

/** Remaining calls made by the existing Web controllers; same generator and DTOs. */
export const WEB_HTTP_OPERATIONS: readonly HttpOperation[] = [
  route('GET', '/protocol/handshake', { operationId: 'handshake', response: 'ProtocolHandshake', errorStatuses: [400, 401, 403, 426, 500], parameters: [
    { name: 'x-cortx-protocol-version', in: 'header', required: false, schema: { type: 'integer', minimum: 1 } },
    { name: 'x-cortx-client-version', in: 'header', required: false, schema: { type: 'string' } },
    { name: 'x-cortx-profile-id', in: 'header', required: false, schema: { type: 'string' } },
  ] }),
  route('GET', '/models', { operationId: 'listModels', response: 'ModelCatalog' }),
  route('GET', '/tool-profiles', { operationId: 'listToolProfiles', response: 'ToolProfileCatalog' }),
  route('GET', '/workspaces/directories', { operationId: 'listWorkspaceDirectories', response: 'WorkspaceDirectories', parameters: [
    { name: 'path', in: 'query', required: false, schema: { type: 'string' } },
  ] }),
  route('DELETE', '/sessions/:id', { operationId: 'deleteRuntimeSession', response: 'SessionDeleted' }),
  ...(['rename', 'pin', 'archive', 'restore', 'trash'] as const).map(action => route('POST', `/projects/:id/${action}`, {
    operationId: `${action}Project`, request: action === 'rename' ? 'ProjectRenameInput' : action === 'pin' ? 'ProjectPinInput' : 'RevisionInput',
    bodyRequired: true, response: 'ProjectRead', parameters: productIdentity,
  })),
  ...(['rename', 'pin', 'archive', 'restore', 'trash', 'duplicate', 'fork'] as const).map(action => route('POST', `/product/sessions/:id/${action}`, {
    operationId: `${action}ProductSession`, request: action === 'rename' ? 'SessionRenameInput' : action === 'pin' ? 'SessionPinInput'
      : action === 'trash' ? 'SessionTrashInput' : action === 'fork' ? 'SessionForkInput' : action === 'duplicate' ? 'SessionCopyInput' : 'RevisionInput',
    bodyRequired: true, response: 'ProductSessionRead', parameters: productIdentity, status: action === 'duplicate' || action === 'fork' ? 201 : 200,
  })),
  route('DELETE', '/product/sessions/:id', { operationId: 'removeProductSession', request: 'RevisionInput', bodyRequired: true, response: 'ProductSessionRead', parameters: productIdentity }),
  route('GET', '/admin/profile', { operationId: 'readAdminProfile', response: 'AdminProfile' }),
  route('GET', '/admin/actions', { operationId: 'readAdminActions', response: 'AdminActions' }),
  route('GET', '/admin/diagnostics', { operationId: 'readAdminDiagnostics', response: 'AdminDiagnostics' }),
  ...(['create', 'rename', 'move', 'upload', 'trash'] as const).map(action => route('POST', `/sessions/:id/workspace/${action}`, {
    operationId: `${action}WorkspaceFile`, request: `Workspace${action[0].toUpperCase()}${action.slice(1)}Input`, bodyRequired: true,
    response: 'WorkspaceMutation', parameters: productIdentity, errorStatuses: [400, 401, 403, 404, 409, 413, 500, 502],
  })),
  route('GET', '/sessions/:id/artifacts', { operationId: 'listArtifacts', response: 'ArtifactList' }),
  route('GET', '/artifacts/:id/preview', { operationId: 'previewArtifact', response: 'ArtifactPreview' }),
  route('GET', '/artifacts/:id/download', { operationId: 'downloadArtifact', response: 'WorkspaceDownload' }),
  route('GET', '/projects/:id/knowledge', { operationId: 'readKnowledge', response: 'Knowledge', parameters: [
    { name: 'sessionId', in: 'query', required: true, schema: { type: 'string' } },
  ] }),
  route('GET', '/search', { operationId: 'searchWorkspace', response: 'Search', parameters: [
    { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
    ...['projectId', 'sessionId', 'scope', 'cursor'].map(name => ({ name, in: 'query' as const, required: false, schema: { type: 'string' as const } })),
    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
  ] }),
  route('GET', '/sessions/:id/children', { operationId: 'listChildSessions', response: 'ChildList' }),
  route('POST', '/sessions/:id/children', { operationId: 'createChildSession', request: 'ChildCreateInput', bodyRequired: true, response: 'ChildCreated', status: 201, parameters: productIdentity }),
  route('POST', '/sessions/:id/children/:childId/messages', { operationId: 'messageChildSession', request: 'ChildMessageInput', bodyRequired: true, response: 'ProductSessionRead', parameters: productIdentity }),
  route('POST', '/sessions/:id/children/:childId/interrupt', { operationId: 'interruptChildSession', request: 'ChildInterruptInput', bodyRequired: true, response: 'ProductSessionRead', parameters: productIdentity }),
  route('GET', '/sessions/:id/changes', { operationId: 'readChanges', response: 'Changes', parameters: MANAGEMENT_HTTP_OPERATIONS.find(item => item.operationId === 'getSessionReview')!.parameters }),
  ...(['stage', 'commit', 'publish', 'discard'] as const).map(action => route('POST', `/sessions/:id/git/${action}`, {
    operationId: `${action}GitChanges`, request: `Git${action[0].toUpperCase()}${action.slice(1)}Input`, bodyRequired: true, response: 'GitMutation', parameters: productIdentity,
  })),
  ...(['background', 'input', 'retry'] as const).map(action => route('POST', `/sessions/:id/operations/:operationId/${action}`, {
    operationId: `${action}SessionProcess`, request: action === 'input' ? 'ProcessInput' : 'ProcessCancelInput',
    bodyRequired: true, response: 'ProcessOperation', commandHeaders: false, parameters: productIdentity,
  })),
  route('GET', '/sessions/:id/orchestration', { operationId: 'readOrchestration', response: 'OrchestrationContext' }),
  route('POST', '/sessions/:id/goals', { operationId: 'putGoal', request: 'GoalInput', bodyRequired: true, response: 'GoalRead', status: 201, parameters: productIdentity }),
  route('POST', '/sessions/:id/plans', { operationId: 'putPlan', request: 'PlanInput', bodyRequired: true, response: 'PlanRead', status: 201, parameters: productIdentity }),
  ...(['approve', 'complete'] as const).map(action => route('POST', `/sessions/:id/plans/:planId/${action}`, { operationId: `${action}Plan`, request: 'RevisionInput', bodyRequired: true, response: 'PlanRead', parameters: productIdentity })),
  route('POST', '/sessions/:id/plans/:planId/steps/:stepId', { operationId: 'updatePlanStep', request: 'PlanStepInput', bodyRequired: true, response: 'PlanRead', parameters: productIdentity }),
  route('POST', '/sessions/:id/plans/:planId/steps/:stepId/retry', { operationId: 'retryPlanStep', request: 'RevisionInput', bodyRequired: true, response: 'PlanRead', parameters: productIdentity }),
  route('GET', '/workflows', { operationId: 'listWorkflows', response: 'WorkflowList', parameters: [{ name: 'projectId', in: 'query', required: false, schema: { type: 'string' } }] }),
  route('POST', '/workflows', { operationId: 'createWorkflow', request: 'WorkflowInput', bodyRequired: true, response: 'WorkflowRead', status: 201, parameters: productIdentity }),
  route('POST', '/sessions/:id/workflow-runs', { operationId: 'startWorkflow', request: 'WorkflowStartInput', bodyRequired: true, response: 'WorkflowRun', status: 201, parameters: productIdentity }),
  route('POST', '/sessions/:id/workflow-runs/:workflowRunId/control', { operationId: 'controlWorkflow', request: 'WorkflowControlInput', bodyRequired: true, response: 'WorkflowRun', parameters: productIdentity }),
  route('GET', '/projects/:projectId/automations', { operationId: 'listAutomations', response: 'AutomationList' }),
  route('POST', '/projects/:projectId/automations', { operationId: 'createAutomation', request: 'AutomationInput', bodyRequired: true, response: 'AutomationRead', status: 201, parameters: productIdentity }),
  ...(['activate', 'pause', 'run-now', 'resume'] as const).map(action => route('POST', `/projects/:projectId/automations/:automationId/${action}`, {
    operationId: `${action}Automation`, request: 'RevisionInput', bodyRequired: true, response: 'AutomationRead', parameters: productIdentity,
  })),
];

export function generateResourceOpenApi() {
  const api = generateOpenApi({
    typeFile: resolve(import.meta.dir, 'resource-api-types.ts'), typeName: 'ResourceHttpSchemas',
    title: 'Cortx resources, management and projection API', operations: [...RESOURCE_HTTP_OPERATIONS, ...MANAGEMENT_HTTP_OPERATIONS, ...WORKSPACE_HTTP_OPERATIONS, ...PROCESS_HTTP_OPERATIONS, ...BROWSER_HTTP_OPERATIONS, ...WEB_HTTP_OPERATIONS],
  });
  for (const method of ['get', 'head']) {
    const operation = api.paths['/'][method];
    Object.assign(operation, {
      security: [],
      'x-cortx-preview-proxy': { pathTemplate: '{+previewPath}', urlSource: 'binding.proxyUrl', preservesQuery: true },
      servers: [{ url: '{scheme}://{previewId}.{previewHost}', variables: {
        scheme: { default: 'http', enum: ['http', 'https'] },
        previewId: { default: 'issued-preview-token' },
        previewHost: { default: 'preview.localhost:3000' },
      } }],
      description: 'This OpenAPI operation describes the dedicated preview root. Descendant paths require the explicit x-cortx-preview-proxy RFC6570 reserved-path extension, not a standard path parameter. Use binding.proxyUrl with its exact scheme, token subdomain and configured port, resolving only same-origin root-relative paths and preserving queries. No ambient credentials are forwarded. HTTP is limited to the exact local preview origin. A binding is created only for a Session-owned live process and expires after its TTL; this is not continuous process ownership revalidation. Content is untrusted.',
    });
    if (method === 'head') operation.responses['200'].content = {};
  }
  api.components.schemas.BrowserPreviewInput = { allOf: [api.components.schemas.BrowserPreviewInput, {
    properties: { operationId: { type: 'string', pattern: '\\S' }, url: { type: 'string', pattern: '\\S' }, commandId: { type: 'string', pattern: '\\S' } },
  }] };
  constrainAnswerInput(api);
  api.components.schemas.WorkspaceSaveInput = { allOf: [api.components.schemas.WorkspaceSaveInput, {
    properties: { path: { pattern: '\\S' }, expectedRevision: { pattern: '\\S' } },
  }] };
  // Controller numbers alone cannot express the Server's positive safe-integer
  // CAS precondition. File/Git revisions remain opaque strings, not this rule.
  for (const name of [
    'RevisionInput', 'ProjectRenameInput', 'ProjectPinInput', 'SessionRenameInput', 'SessionPinInput', 'SessionCopyInput', 'SessionForkInput', 'SessionTrashInput',
    'ChildCreateInput', 'ChildMessageInput', 'ChildInterruptInput', 'ProcessInput', 'ProcessCancelInput',
    'GoalInput', 'PlanInput', 'PlanStepInput', 'WorkflowStartInput', 'WorkflowControlInput',
  ]) {
    api.components.schemas[name] = { allOf: [api.components.schemas[name], {
      properties: { expectedRevision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
    }] };
  }
  // Match the existing command parser; identity may arrive via the header.
  api.components.schemas.AdminCommandInput = { allOf: [api.components.schemas.AdminCommandInput, {
    properties: {
      expectedRevision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      commandId: { type: 'string', pattern: '^\\s*[a-zA-Z0-9@._:/-]+\\s*$', not: { pattern: '\\.\\.' } },
    },
  }] };
  // Preserve the same path-or-git rejection enforced by authorizedPluginSource.
  for (const name of ['PluginInstallInput', 'PluginUpdateInput']) {
    api.components.schemas[name] = {
      allOf: [api.components.schemas[name], { not: { required: ['path', 'git'] } }],
    };
  }
  // The empty refresh branch must not swallow malformed single-source values.
  // Reuse the generated install source validation instead of duplicating its fields.
  api.components.schemas.PluginUpdateInput = {
    allOf: [api.components.schemas.PluginUpdateInput, {
      anyOf: [
        { $ref: '#/components/schemas/PluginInstallInput' },
        { not: { anyOf: [{ required: ['path'] }, { required: ['git'] }] } },
      ],
    }],
  };
  // TypeScript's Omit does not express forbidden extra JSON fields. Mirror the
  // publicSessionOptions boundary without closing arbitrary metadata objects.
  for (const name of ['SessionCreateInput', 'SessionUpdateInput']) {
    api.components.schemas[name] = {
      allOf: [api.components.schemas[name], { not: { anyOf: [{ required: ['tools'] }, { required: ['skillPacks'] }] } }],
    };
  }
  api.components.schemas.AgentLaunchInput = {
    allOf: [api.components.schemas.AgentLaunchInput, { properties: { session: { allOf: [{ $ref: '#/components/schemas/SessionCreateInput' }, { not: { required: ['agent'] } }] } } }],
  };
  api.components.schemas.SessionUpdateInput = { allOf: [api.components.schemas.SessionUpdateInput, { not: { required: ['agent'] } }] };
  // The parser accepts exactly the generated current Preset fields. Keep arbitrary
  // user overrides open; only close these two source-derived object shapes.
  const preset = api.components.schemas.PortableAgentPresetSelection;
  preset.additionalProperties = false;
  const agent = preset.properties!.agent;
  if (typeof agent === 'object') {
    const reference = agent.$ref ? api.components.schemas[agent.$ref.split('/').pop()!]! : agent;
    reference.additionalProperties = false;
    for (const name of ['plugin', 'id']) {
      const field = reference.properties?.[name];
      if (typeof field === 'object') field.pattern = '\\S';
    }
  }
  for (const name of ['ProductSessionRegisterInput', 'TemplateCreateInput', 'TemplateUpdateInput']) {
    const original = api.components.schemas[name];
    const readOnlyDiagnostic = { not: { required: ['unavailableAgentPreset'] } };
    api.components.schemas[name] = { allOf: [original, name.startsWith('Template')
      ? { properties: { body: readOnlyDiagnostic } }
      : readOnlyDiagnostic,
    ] };
  }
  return api;
}

if (import.meta.main) {
  const output = process.argv[2];
  if (!output) throw new Error('Usage: bun scripts/generate-resource-openapi.ts <output.json>');
  await writeFile(resolve(output), `${JSON.stringify(generateResourceOpenApi(), null, 2)}\n`);
}
