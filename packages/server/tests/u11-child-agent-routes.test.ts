import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import {
  MemoryProductDomainRepository,
  ProductDomainService,
  ProjectDomain,
  createActor,
  type BrowserPreviewDomainService,
  type ChangesDomainService,
  type ProcessDomainService,
  type WorkbenchDomainService,
} from '@cortx-ai/runtime';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server.js';
import type { ServerConfig } from '../src/types.js';
import { AgentsController, HttpProductTransport } from '../../client/src/index.js';
import { createChildAgentContextLoader } from '../src/routes/child-agent-routes.js';

describe('U11 Child Agent Server routes', () => {
  let root: string;
  let workspace: string;
  let projectDomain: ProjectDomain;
  let products: ProductDomainService;
  let handle: ServerRuntimeHandle;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-u11-server-')));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    projectDomain = new ProjectDomain({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId: `u11:${crypto.randomUUID()}`,
        root,
        secretsBackend: new MemoryPluginSecretsBackend('u11'),
      }),
    });
    await projectDomain.start();
    products = new ProductDomainService(new MemoryProductDomainRepository(), {
      allowedWorkspaceRoots: [root],
      createId: sequenceByKind(),
    });
    const owner = createActor({
      actorId: 'seed',
      kind: 'human',
      principalId: 'principal-a',
      authenticated: true,
      capabilities: ['workspace.read', 'workspace.write'],
    });
    const project = await products.createProject({
      actor: owner,
      commandId: 'seed-project',
      profileId: 'profile-1',
      runtimeDomainId: projectDomain.runtimeDomainId,
      workspacePath: workspace,
      title: 'Cortx',
      defaults: { branch: 'refactor/u11', providerToken: 'must-not-leak' },
    });
    await products.registerSession({
      actor: owner,
      commandId: 'seed-parent',
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: {
        sessionId: 'session-1',
        ownerPrincipalId: owner.principalId,
        profileId: project.profileId,
        workingDirectory: workspace,
      },
      title: 'Parent',
      agentPreset: { presetId: 'review', agent: { plugin: 'not-installed', id: 'not-installed:agent:reviewer' }, overrides: {} },
      overrides: { allowedModels: ['test'], tools: ['readFile'], skills: ['review'] },
    });
    handle = createServerRuntime(config());
    await handle.runtime.createSession({
      id: 'session-1',
      creatorPrincipalId: owner.principalId,
      workingDirectory: workspace,
      model: 'test',
      metadata: { serverProfileId: project.profileId, projectId: project.projectId },
    });
  });

  afterEach(async () => {
    await handle.close();
    await projectDomain.close();
    await rm(root, { recursive: true, force: true });
  });

  test('a Product preset reference never manufactures execution trust', async () => {
    const loader = createChildAgentContextLoader({ products, runtime: handle.runtime, orchestration: handle.orchestrationService, service: () => handle.childAgentDomainService });
    const context = await loader({ projectId: 'project-1', sessionId: 'session-1', actor: createActor({ actorId: 'human', kind: 'human', principalId: 'principal-a', authenticated: true, capabilities: [] }) });
    expect(context).toMatchObject({ agents: [{
      id: 'not-installed:agent:reviewer', reference: 'not-installed/not-installed:agent:reviewer', trust: 'untrusted', source: 'plugin',
    }] });
  });

  test('creates, replays, lists, messages, interrupts and navigates an independent Child Session', async () => {
    const body = childBody('create-child');
    const first = await human('/sessions/session-1/children', body);
    expect(first.status).toBe(201);
    const created = await first.json() as any;
    expect(created).toMatchObject({
      result: {
        productSession: { lineage: { parentSessionId: 'session-1' } },
        runtimeSession: { model: 'test' },
        context: { project: { projectId: 'project-1' }, policy: { approval: 'authenticated-human-only' } },
        toolResult: { ok: true, kind: 'child-session-created' },
      },
    });
    expect(typeof created.result.runtimeSession.id).toBe('string');
    expect(created.result.productSession.sessionId).toBe(created.result.runtimeSession.id);
    expect(JSON.stringify(created.result.context)).not.toContain('must-not-leak');

    const replay = await human('/sessions/session-1/children', body);
    expect((await replay.json() as any).result.productSession.sessionId).toBe(created.result.productSession.sessionId);
    expect(handle.runtime.listSessions()).toHaveLength(2);

    const listed = await request('human-key', '/sessions/session-1/children');
    expect(await listed.json()).toMatchObject({ children: [{ sessionId: created.result.productSession.sessionId }] });
    const context = await request('human-key', `/sessions/${created.result.productSession.sessionId}/agent-context`);
    expect(await context.json()).toMatchObject({
      context: {
        productSession: { parentSessionId: 'session-1' },
        session: { sessionId: created.result.productSession.sessionId },
        recovery: { resumable: true },
      },
    });

    const message = await human(`/sessions/session-1/children/${created.result.productSession.sessionId}/messages`, {
      commandId: 'message-child',
      expectedRevision: created.result.productSession.revision,
      message: 'Please add regression tests.',
    });
    const messaged = await message.json() as any;
    expect(messaged.session.childWork.messages).toHaveLength(1);
    const interrupted = await human(`/sessions/session-1/children/${created.result.productSession.sessionId}/interrupt`, {
      commandId: 'interrupt-child',
      expectedRevision: messaged.session.revision,
      reason: 'Scope changed',
    });
    expect(await interrupted.json()).toMatchObject({
      session: { childWork: { status: 'interrupted', attention: true, stopReason: { code: 'parent_interrupted' } } },
    });
  });

  test('applies the same typed create use case to an Agent and denies approval answers from non-humans', async () => {
    const created = await agent('/sessions/session-1/children', childBody('agent-create'));
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ result: { productSession: { lineage: { parentSessionId: 'session-1' } } } });

    const answer = await agent('/sessions/missing/answer', {
      commandId: 'launder-approval',
      toolCallId: 'approval-1',
      response: 'allow',
    });
    expect(answer.status).toBe(403);
    expect(await answer.json()).toEqual({ error: expect.objectContaining({ code: 'permission_denied' }) });

    const automationAnswer = await automation('/sessions/missing/answer', {
      commandId: 'automation-launder-approval',
      toolCallId: 'approval-2',
      response: 'allow',
    });
    expect(automationAnswer.status).toBe(403);
    expect(await automationAnswer.json()).toEqual({ error: expect.objectContaining({ code: 'permission_denied' }) });
  });

  test('isolates child lineage by principal and profile', async () => {
    const created = await human('/sessions/session-1/children', childBody('owner-child'));
    expect(created.status).toBe(201);
    const denied = await request('other-key', '/sessions/session-1/children');
    expect(denied.status).toBe(403);
  });

  test('refuses to reuse a predictable Child Session id bound to another workspace', async () => {
    const commandId = 'preoccupied-child-session';
    const otherWorkspace = join(root, 'other-workspace');
    await mkdir(otherWorkspace);
    const sessionId = `child-session_${createHash('sha256').update(`session-1:${commandId}`).digest('hex').slice(0, 24)}`;
    await handle.runtime.createSession({
      id: sessionId,
      creatorPrincipalId: 'principal-a',
      workingDirectory: otherWorkspace,
      model: 'test',
      metadata: {
        serverProfileId: 'profile-1',
        projectId: 'project-1',
        parentSessionId: 'session-1',
      },
    });

    const response = await human('/sessions/session-1/children', childBody(commandId));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'session_allocation_failed' } });
    const children = await products.listSessions('project-1', createActor({
      actorId: 'inspect', kind: 'human', principalId: 'principal-a', authenticated: true,
      capabilities: [],
    }));
    expect(children.filter((session) => session.lineage.parentSessionId === 'session-1')).toEqual([]);
  });

  test('runs the real Web and @cortx-ai/client adapters through the same durable create use case', async () => {
    const controller = new AgentsController({
      transport: new HttpProductTransport({
        apiKey: 'human-key', baseUrl: 'https://cortx.test',
        request: async (path, init = {}) => request('human-key', path, init),
      }),
      actor: { principalId: 'principal-a', delegationChain: [] },
      createCommandId: () => 'web-child-create',
    });
    const input = {
      projectId: 'project-1', parentSessionId: 'session-1', expectedParentRevision: 1,
      title: 'Web child', prompt: 'Created from Web',
      delegation: { capabilities: ['workspace.read'], models: ['test'], tools: ['readFile'], skills: ['review'], egressDestinations: [], permissionProfile: 'standard' as const },
    };

    const first = await controller.createChildSession(input);
    const children = await controller.loadChildren({ projectId: 'project-1', parentSessionId: 'session-1' });

    expect(first.productSession).toMatchObject({ lineage: { parentSessionId: 'session-1' } });
    expect(first.productSession.sessionId).toBe(first.runtimeSession.id);
    expect(children).toHaveLength(1);
    expect(children[0]?.sessionId).toBe(first.productSession.sessionId);
  });

  function config(): ServerConfig {
    return {
      apiKey: 'root-key',
      apiKeys: [
        { id: 'principal-a', key: 'human-key', allowedWorkspaceRoots: [root], actionCapabilities: ['workspace.read', 'workspace.write'] },
        { id: 'principal-a', key: 'agent-key', actorKind: 'agent', allowedWorkspaceRoots: [root], actionCapabilities: ['workspace.read', 'child.delegate', 'child.message', 'child.interrupt'] },
        { id: 'principal-a', key: 'automation-key', actorKind: 'automation', allowedWorkspaceRoots: [root], actionCapabilities: ['workspace.read', 'child.delegate'] },
        { id: 'principal-b', key: 'other-key', allowedWorkspaceRoots: [root], actionCapabilities: ['workspace.read'] },
      ],
      serverProfileId: 'profile-1',
      projectDomain,
      productDomainService: products,
      workbenchDomainService: noopService() as WorkbenchDomainService,
      changesDomainService: noopService() as ChangesDomainService,
      processDomainService: noopService() as ProcessDomainService,
      browserPreviewDomainService: noopService() as BrowserPreviewDomainService,
      browserPreviewOrigin: 'https://preview.cortx.test',
      language: { stream: async function* () {} } as never,
      model: 'test',
      models: ['test'],
      defaultWorkingDirectory: root,
      allowedWorkspaceRoots: [root],
      toolMode: 'none',
      workspaceProviderRequired: false,
      automationSchedulerIntervalMs: false,
    };
  }

  function childBody(commandId: string) {
    return {
      commandId,
      expectedRevision: 1,
      title: 'Review auth',
      prompt: 'Review authentication.',
      delegation: {
        capabilities: ['workspace.read', 'server.admin'],
        models: ['test'],
        tools: ['readFile'],
        skills: ['review'],
        egressDestinations: [],
        permissionProfile: 'full-access',
      },
    };
  }

  function human(path: string, body: Record<string, unknown>) { return json('human-key', path, body); }
  function agent(path: string, body: Record<string, unknown>) { return json('agent-key', path, body); }
  function automation(path: string, body: Record<string, unknown>) { return json('automation-key', path, body); }
  function json(key: string, path: string, body: Record<string, unknown>) {
    return request(key, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  function request(key: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${key}`);
    return handle.app.request(path, {
      ...init,
      headers,
    }, { remoteAddress: '127.0.0.1' });
  }
});

function noopService() { return { executeQuery: async () => ({}), executeCommand: async () => ({}), approveProposal: async () => ({}), readOperation: async () => ({}), close: async () => {} } as any; }
function sequenceByKind() { let project = 0; return () => `project-${++project}`; }
