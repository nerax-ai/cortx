import { beforeAll, expect, test } from 'bun:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { fileURLToPath } from 'node:url';
import { generateResourceOpenApi, WEB_HTTP_OPERATIONS } from '../../../scripts/generate-resource-openapi';
import { generateLifecycleOpenApi } from '../../../scripts/generate-lifecycle-openapi';
import { generateUiOpenApi } from '../../../scripts/generate-ui-openapi';
import { startWorkbenchFixture } from './workbench-browser-fixture';

// These are existing Web calls, not newly introduced product endpoints.
const required = [
  'GET /protocol/handshake', 'GET /models', 'GET /tool-profiles', 'GET /workspaces/directories',
  'DELETE /sessions/{id}',
  ...['rename', 'pin', 'archive', 'restore', 'trash'].map(action => `POST /projects/{id}/${action}`),
  ...['rename', 'pin', 'archive', 'restore', 'trash', 'duplicate', 'fork'].map(action => `POST /product/sessions/{id}/${action}`),
  'DELETE /product/sessions/{id}',
  'GET /admin/profile', 'GET /admin/actions', 'GET /admin/diagnostics',
  ...['create', 'rename', 'move', 'upload', 'trash'].map(action => `POST /sessions/{id}/workspace/${action}`),
  'GET /sessions/{id}/artifacts', 'GET /artifacts/{id}/preview', 'GET /artifacts/{id}/download',
  'GET /projects/{id}/knowledge', 'GET /search',
  'GET /sessions/{id}/children', 'POST /sessions/{id}/children',
  'POST /sessions/{id}/children/{childId}/messages', 'POST /sessions/{id}/children/{childId}/interrupt',
  'GET /sessions/{id}/changes',
  ...['stage', 'commit', 'publish', 'discard'].map(action => `POST /sessions/{id}/git/${action}`),
  ...['background', 'input', 'retry'].map(action => `POST /sessions/{id}/operations/{operationId}/${action}`),
  'GET /sessions/{id}/orchestration', 'POST /sessions/{id}/goals', 'POST /sessions/{id}/plans',
  'POST /sessions/{id}/plans/{planId}/approve', 'POST /sessions/{id}/plans/{planId}/complete',
  'POST /sessions/{id}/plans/{planId}/steps/{stepId}', 'POST /sessions/{id}/plans/{planId}/steps/{stepId}/retry',
  'GET /workflows', 'POST /workflows', 'POST /sessions/{id}/workflow-runs',
  'POST /sessions/{id}/workflow-runs/{workflowRunId}/control',
  'GET /projects/{projectId}/automations', 'POST /projects/{projectId}/automations',
  ...['activate', 'pause', 'run-now', 'resume'].map(action => `POST /projects/{projectId}/automations/{automationId}/${action}`),
];
let api: ReturnType<typeof generateResourceOpenApi>;
let lifecycle: ReturnType<typeof generateLifecycleOpenApi>;
let ui: ReturnType<typeof generateUiOpenApi>;
let schemas: Ajv2020;
// Compile the three source programs as bounded setup; assertions retain their
// normal test budget rather than timing TypeScript compilation as a Web action.
beforeAll(() => {
  api = generateResourceOpenApi();
  lifecycle = generateLifecycleOpenApi();
  ui = generateUiOpenApi();
  schemas = new Ajv2020({ strict: false, allErrors: true });
  schemas.addSchema({ $id: 'https://cortx.test/web-http', components: api.components });
}, 30_000);
function validate(name: string, value: unknown) {
  const check = schemas.getSchema(`https://cortx.test/web-http#/components/schemas/${name}`)!;
  expect(check, name).toBeDefined();
  expect(check(value), `${name}: ${JSON.stringify(check.errors)}`).toBe(true);
  if (value && typeof value === 'object' && 'expectedRevision' in value && typeof value.expectedRevision === 'number') {
    for (const expectedRevision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(check({ ...value, expectedRevision }), `${name} rejects ${expectedRevision}`).toBe(false);
    }
  }
}
test('the generated contract includes every retained Web management and workspace call', () => {
  const actual = Object.entries(api.paths).flatMap(([path, methods]) => Object.keys(methods).map(method => `${method.toUpperCase()} ${path}`));
  expect(required.filter(key => !actual.includes(key))).toEqual([]);
  expect(WEB_HTTP_OPERATIONS.map(item => `${item.method} ${item.path.replace(/:(\w+)/g, '{$1}')}`).sort()).toEqual([...required].sort());
  for (const operation of WEB_HTTP_OPERATIONS) {
    const check = schemas.getSchema(`https://cortx.test/web-http#/components/schemas/${operation.response}`)!;
    expect(check, operation.response).toBeDefined();
    expect(check({}), `${operation.response} must not be an unconstrained placeholder`).toBe(false);
    expect(check(null), operation.response).toBe(false);
    if (operation.request) {
      const request = schemas.getSchema(`https://cortx.test/web-http#/components/schemas/${operation.request}`)!;
      expect(request({}), `${operation.request} requires its source DTO fields`).toBe(false);
    }
  }
  validate('GoalInput', { title: 'Existing goal', goalId: 'goal', expectedRevision: 1 });
  validate('PlanInput', { title: 'Existing plan', planId: 'plan', expectedRevision: 1, steps: [] });
});

test('resource, lifecycle and UI contracts preserve all four live Web streams and header-scoped configuration', () => {
  for (const [contract, path] of [
    [api, '/product/feed'], [lifecycle, '/sessions/feed'],
    [lifecycle, '/sessions/{id}/events'], [ui, '/projects/{id}/ui/events'],
  ] as const) {
    expect(contract.paths[path]?.get.responses['200'].content).toHaveProperty('text/event-stream.x-sse-json-packet.$ref');
  }
  expect(lifecycle.paths['/sessions/{id}/events/history']?.get).toBeDefined();
  const general = api.paths['/api/plugins/actions'].post;
  const contribution = ui.paths['/api/plugins/actions'].post;
  expect(general.operationId).toBe('manageExtension');
  expect(contribution.operationId).toBe('configureUiExtension');
  expect(contribution.parameters.filter(item => item.required).map(item => item.name)).toEqual(['X-Cortx-UI-Contribution', 'X-Cortx-UI-Generation']);
});

test('retained Web calls have real socket request, success and typed error evidence', async () => {
  const fixture = await startWorkbenchFixture({
    workspaceProviderModule: fileURLToPath(new URL('../../../../cortx-plugins/workspace-tools/dist/index.js', import.meta.url)),
    reviewActions: true, actionCapabilities: ['workspace.read', 'workspace.write', 'process.spawn', 'process.signal'],
  });
  const successful = new Set<string>();
  const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });
  const command = (body: Record<string, unknown> = {}) => ({ commandId: crypto.randomUUID(), ...body });
  const call = async (operationId: string, params: Record<string, string> = {}, body?: unknown, options: { status?: number; query?: string; headers?: Record<string, string> } = {}) => {
    const operation = WEB_HTTP_OPERATIONS.find(item => item.operationId === operationId)!;
    expect(operation, operationId).toBeDefined();
    const status = options.status ?? operation.status ?? 200;
    if (body !== undefined && operation.request) validate(operation.request, body);
    const path = operation.path.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(params[name] ?? 'missing'));
    const response = await fetch(`${fixture.baseURL}${path}${options.query ?? ''}`, {
      method: operation.method,
      headers: { Authorization: `Bearer ${fixture.apiKey}`, 'Content-Type': 'application/json', ...options.headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    expect(response.status, `${operationId}: ${JSON.stringify(value)}`).toBe(status);
    const declared = api.paths[operation.path.replace(/:(\w+)/g, '{$1}')][operation.method.toLowerCase()];
    expect(declared.responses[String(status)], `${operationId} ${status}`).toBeDefined();
    validate(status >= 400 ? 'Error' : operation.response, value);
    if (response.ok) successful.add(operationId);
    return value;
  };
  try {
    await call('handshake');
    await call('handshake', {}, undefined, { status: 426, headers: { 'x-cortx-protocol-version': '999' } });
    await call('listModels');
    await call('listToolProfiles');
    await call('listWorkspaceDirectories', {}, undefined, { query: `?path=${encodeURIComponent(fixture.workspace)}` });
    await call('readAdminProfile');
    await call('readAdminActions');
    await call('readAdminDiagnostics');
    const projectParams = { id: fixture.projectId };
    let { project } = await fixture.request(`/projects/${fixture.projectId}`);
    for (const [action, fields] of [
      ['rename', { title: 'HTTP contract' }], ['pin', { pinned: true }], ['archive', {}], ['restore', {}],
    ] as const) {
      ({ project } = await call(`${action}Project`, projectParams, command({ expectedRevision: project.revision, ...fields })));
    }
    await call('renameProject', projectParams, command({ expectedRevision: 1, title: 'Stale' }), { status: 409 });
    const { sessionId } = await fixture.request('/sessions', post({ workingDirectory: fixture.workspace }));
    let { session } = await fixture.request(`/projects/${fixture.projectId}/sessions`, post(command({ sessionId, title: 'HTTP session', expectedProjectRevision: project.revision })));
    const sessionParams = { id: sessionId };
    await call('listChildSessions', sessionParams, undefined, { status: 403, headers: { Authorization: `Bearer ${fixture.otherApiKey}` } });
    for (const [action, fields] of [
      ['rename', { title: 'Renamed session' }], ['pin', { pinned: true }], ['archive', {}], ['restore', {}],
    ] as const) {
      ({ session } = await call(`${action}ProductSession`, sessionParams, command({ expectedRevision: session.revision, ...fields })));
    }
    for (const action of ['duplicate', 'fork']) {
      const copy = await call(`${action}ProductSession`, sessionParams, command({ expectedRevision: session.revision, title: `${action} copy` }));
      expect(copy.session.sessionId).not.toBe(sessionId);
    }

    const created = await call('createWorkspaceFile', sessionParams, command({ path: 'new.txt', kind: 'file', content: 'contract bytes' }));
    const renamed = await call('renameWorkspaceFile', sessionParams, command({ path: 'new.txt', name: 'renamed.txt', expectedRevision: created.entry.revision }));
    const moved = await call('moveWorkspaceFile', sessionParams, command({ path: 'renamed.txt', destination: 'moved.txt', expectedRevision: renamed.entry.revision }));
    await call('uploadWorkspaceFile', sessionParams, command({ path: 'uploaded.txt', mediaType: 'text/plain', contentBase64: Buffer.from('uploaded').toString('base64') }));
    await call('trashWorkspaceFile', sessionParams, command({ path: 'moved.txt', expectedRevision: moved.entry.revision }));
    await call('createWorkspaceFile', sessionParams, command({ path: '../outside.txt', kind: 'file' }), { status: 400 });
    const { artifact } = await fixture.request(`/sessions/${sessionId}/artifacts`, post(command({ name: 'HTTP artifact', mediaType: 'text/plain', contentBase64: Buffer.from('artifact').toString('base64'), source: { projectId: fixture.projectId, sessionId } })));
    await call('listArtifacts', sessionParams);
    await call('previewArtifact', { id: artifact.artifactId });
    await call('downloadArtifact', { id: artifact.artifactId });
    await call('readKnowledge', projectParams, undefined, { query: `?sessionId=${sessionId}` });
    await call('searchWorkspace', {}, undefined, { query: `?q=HTTP&projectId=${fixture.projectId}&sessionId=${sessionId}` });

    await call('listChildSessions', sessionParams);
    const child = await call('createChildSession', sessionParams, command({ expectedRevision: session.revision, title: 'Child', prompt: 'Read fixture', delegation: { capabilities: ['workspace.read'], models: ['fixture/fixture-model'], tools: [], skills: [], egressDestinations: [], permissionProfile: 'standard' } }));
    const childParams = { ...sessionParams, childId: child.result.productSession.sessionId };
    const changed = await call('messageChildSession', childParams, command({ expectedRevision: child.result.productSession.revision, message: 'Keep scope' }));
    await call('interruptChildSession', childParams, command({ expectedRevision: changed.session.revision, reason: 'Fixture complete' }));

    await call('readChanges', sessionParams);
    // Reuse the review fixture's isolated physical effect; real Changes authorization,
    // command handling and serialization are exercised, not a remote Git push.
    for (const [action, fields] of [
      ['stage', { paths: ['example.txt'] }], ['commit', { message: 'Fixture' }],
      ['discard', { paths: ['example.txt'] }],
    ] as const) {
      await call(`${action}GitChanges`, sessionParams, command({ expectedRevision: fixture.review!.control.revision, ...fields }));
    }
    // The current domain deliberately fails closed: a generic workspace grant
    // does not authorize external Git egress. Do not fabricate a successful push.
    const deniedPublish = await call('publishGitChanges', sessionParams, command({ expectedRevision: fixture.review!.control.revision }), { status: 403 });
    expect(deniedPublish.error.code).toBe('action_admission_denied');

    // The official Linux provider deliberately refuses process creation without
    // an audited isolation adapter. Check the live denial AND each control route;
    // never replace the provider with an unrestricted subprocess or claim success.
    const unavailable = new Set<string>();
    if (process.platform === 'linux') {
      const start = await fetch(`${fixture.baseURL}/sessions/${sessionId}/processes`, {
        ...post(command({ command: 'true', mode: 'foreground' })),
        headers: { Authorization: `Bearer ${fixture.apiKey}`, 'Content-Type': 'application/json' },
      });
      const denied = await start.json();
      expect(start.status, JSON.stringify(denied)).toBe(503);
      validate('Error', denied);
      expect(denied.error).toMatchObject({ code: 'capability_unavailable', details: { capability: 'terminal', repair: { action: 'repair-platform' } } });
      for (const action of ['background', 'input', 'retry']) {
        const id = `${action}SessionProcess`;
        const missing = await call(id, { ...sessionParams, operationId: 'missing' },
          command({ expectedRevision: 1, ...(action === 'input' ? { input: 'HTTP_INPUT' } : {}) }), { status: 404 });
        expect(missing.error.code).toBe('artifact_not_found');
        unavailable.add(id);
      }
    } else {
      let process = await fixture.request(`/sessions/${sessionId}/processes`, post(command({
        command: 'while IFS= read -r line; do printf "%s\\n" "$line"; done', mode: 'foreground',
      })));
      const processParams = { ...sessionParams, operationId: process.operation.operationId };
      const processPath = `/sessions/${sessionId}/operations/${processParams.operationId}`;
      process = await call('backgroundSessionProcess', processParams, command({ expectedRevision: process.operation.revision }));
      await call('inputSessionProcess', processParams, command({ expectedRevision: process.operation.revision, input: 'HTTP_INPUT\n' }));
      for (let attempt = 0; attempt < 500; attempt++) {
        process = await fixture.request(processPath);
        if (JSON.stringify(process.output).includes('HTTP_INPUT')) break;
        await Bun.sleep(10);
      }
      expect(JSON.stringify(process.output)).toContain('HTTP_INPUT');
      process = await fixture.request(`${processPath}/cancel`, post(command({ expectedRevision: process.operation.revision })));
      process = await call('retrySessionProcess', processParams, command({ expectedRevision: process.operation.revision }));
      await fixture.request(`${processPath}/cancel`, post(command({ expectedRevision: process.operation.revision })));
    }

    await call('readOrchestration', sessionParams);
    const { goal } = await call('putGoal', sessionParams, command({ title: 'HTTP verification' }));
    let { plan } = await call('putPlan', sessionParams, command({ goalId: goal.goalId, title: 'Test plan', steps: [{ stepId: 'check', title: 'Check' }] }));
    const planParams = { ...sessionParams, planId: plan.planId, stepId: 'check' };
    ({ plan } = await call('approvePlan', planParams, command({ expectedRevision: plan.revision })));
    ({ plan } = await call('updatePlanStep', planParams, command({ expectedRevision: plan.revision, status: 'failed', failure: 'controlled failure' })));
    ({ plan } = await call('retryPlanStep', planParams, command({ expectedRevision: plan.revision })));
    ({ plan } = await call('updatePlanStep', planParams, command({ expectedRevision: plan.revision, status: 'completed' })));
    await call('completePlan', planParams, command({ expectedRevision: plan.revision }));
    await call('listWorkflows');
    const { workflow } = await call('createWorkflow', {}, command({ scope: { kind: 'project', projectId: fixture.projectId }, name: 'HTTP workflow', stages: [{ stageId: 'verify', title: 'Verify', operationKind: 'workflow' }] }));
    const { workflowRun } = await call('startWorkflow', sessionParams, command({ workflowId: workflow.workflowId, expectedRevision: workflow.revision }));
    await call('controlWorkflow', { ...sessionParams, workflowRunId: workflowRun.workflowRunId }, command({ expectedRevision: workflowRun.revision, action: 'cancel' }));

    const { template } = await fixture.request('/templates', post(command({ scope: { kind: 'project', projectId: fixture.projectId }, kind: 'session', name: 'HTTP template', body: { title: 'Automated session' } })));
    const automationParams = { projectId: fixture.projectId };
    await call('listAutomations', automationParams);
    let { automation } = await call('createAutomation', automationParams, command({ name: 'HTTP automation', templateId: template.templateId, schedule: { kind: 'interval', everyMs: 86400000 }, delegatedCapabilities: [], stopFor: 'approval' }));
    for (const action of ['activate', 'pause', 'run-now', 'resume']) {
      ({ automation } = await call(`${action}Automation`, { ...automationParams, automationId: automation.automationId }, command({ expectedRevision: automation.revision })));
    }
    ({ session } = await fixture.request(`/product/sessions/${sessionId}`));
    ({ session } = await call('trashProductSession', sessionParams, command({ expectedRevision: session.revision })));
    await call('removeProductSession', sessionParams, command({ expectedRevision: session.revision }));
    await call('deleteRuntimeSession', sessionParams);
    ({ project } = await fixture.request(`/projects/${fixture.projectId}`));
    await call('trashProject', projectParams, command({ expectedRevision: project.revision }));
    expect([...successful].sort()).toEqual(WEB_HTTP_OPERATIONS.filter(item => item.operationId !== 'publishGitChanges' && !unavailable.has(item.operationId)).map(item => item.operationId).sort());
    for (const operation of WEB_HTTP_OPERATIONS) {
      await call(operation.operationId, {}, undefined, { status: 401, headers: { Authorization: 'Bearer invalid-fixture-key' } });
    }
  } finally { await fixture.close(); }
}, 30_000);
