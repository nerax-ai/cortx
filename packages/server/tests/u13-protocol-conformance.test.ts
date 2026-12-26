import { describe, expect, test } from 'bun:test';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import {
  MemoryOrchestrationRepository,
  MemoryProductDomainRepository,
  OrchestrationService,
  ProductDomainService,
  ProjectDomain,
  createActor,
} from '@cortx-ai/runtime';
import type { PortableGoal } from '@cortx-ai/sdk';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HttpProductTransport, OrchestrationController } from '../../client/src';
import { CAPABILITY_PARITY_MATRIX } from '../../../docs/product/capability-parity-matrix';
import { discoverCurrentActions } from '../../../scripts/capability-inventory';
import { ADMIN_ENDPOINT_POLICIES } from '../src/routes/admin-routes';
import { CHANGES_ENDPOINT_POLICIES } from '../src/routes/changes-routes';
import { CHILD_AGENT_ENDPOINT_POLICIES } from '../src/routes/child-agent-routes';
import { EVENT_ENDPOINT_POLICIES } from '../src/routes/event-routes';
import { CATALOG_ENDPOINT_POLICIES } from '../src/routes/catalog-routes';
import { OPERATION_ENDPOINT_POLICIES } from '../src/routes/operation-routes';
import { ORCHESTRATION_ENDPOINT_POLICIES } from '../src/routes/orchestration-routes';
import { PRODUCT_ENDPOINT_POLICIES } from '../src/routes/product-routes';
import { SESSION_ENDPOINT_POLICIES } from '../src/routes/session-routes';
import { WORKBENCH_ENDPOINT_POLICIES } from '../src/routes/workbench-routes';
import { UI_ENDPOINT_POLICIES } from '../src/routes/ui-routes';
import { PLUGIN_ADMIN_ENDPOINT_POLICIES } from '../src/plugin-admin-http';
import { commandEnvelope, PROTOCOL_ENDPOINT_POLICIES, resource } from '../src/middleware/protocol';
import { actorFromAuthPrincipal } from '../src/authorization';
import { createServerRuntime, SERVER_ENDPOINT_POLICIES, type ServerRuntimeHandle } from '../src/server';
import type { ServerConfig } from '../src/types';
import {
  U13_ACTOR_CONFORMANCE_CASES,
  U13_ACTOR_PROTOCOL_CONFORMANCE_RECEIPTS,
  U13_ADAPTER_CONFORMANCE_RECEIPTS,
  U13_REQUIRED_ACTOR_CLASSES,
  U13_REQUIRED_ADAPTERS,
  U13_REQUIRED_PROTOCOL_CLASSES,
  U13_REQUIRED_RESILIENCE_BEHAVIORS,
  U13_RESILIENCE_CONFORMANCE_RECEIPTS,
  U13_VERTICAL_CONFORMANCE_RECEIPTS,
  type U13ProtocolClass,
} from './fixtures/u13-conformance-receipts';

const repositoryRoot = resolve(import.meta.dir, '../../..');

const ENDPOINT_POLICY_GROUPS = {
  ADMIN_ENDPOINT_POLICIES,
  CHANGES_ENDPOINT_POLICIES,
  CHILD_AGENT_ENDPOINT_POLICIES,
  CATALOG_ENDPOINT_POLICIES,
  EVENT_ENDPOINT_POLICIES,
  OPERATION_ENDPOINT_POLICIES,
  ORCHESTRATION_ENDPOINT_POLICIES,
  PRODUCT_ENDPOINT_POLICIES,
  PLUGIN_ADMIN_ENDPOINT_POLICIES,
  PROTOCOL_ENDPOINT_POLICIES,
  SERVER_ENDPOINT_POLICIES,
  SESSION_ENDPOINT_POLICIES,
  WORKBENCH_ENDPOINT_POLICIES,
  UI_ENDPOINT_POLICIES,
} as const;

describe('U13 shared protocol conformance', () => {
  test('classifies every exported endpoint policy and every mounted route with executable parity evidence', async () => {
    const fixture = await createConformanceFixture();
    try {
      const exportedPolicyNames = await discoverExportedPolicyNames();
      expect(Object.keys(ENDPOINT_POLICY_GROUPS).sort()).toEqual(exportedPolicyNames);

      const policies = Object.values(ENDPOINT_POLICY_GROUPS).flat();
      const policyKeys = new Set(policies.map(endpointEvidenceKey));
      expect(policyKeys.size).toBe(policies.length);
      const staticallyDiscoveredRouteKeys = discoverCurrentActions(repositoryRoot)
        .filter((action) => action.kind === 'server-route')
        .map((action) => action.key);
      expect(staticallyDiscoveredRouteKeys.filter((key) => !policyKeys.has(key))).toEqual([]);
      const mountedRouteKeys = new Set(fixture.handle.app.routes.flatMap(mountedRouteEvidenceKeys));
      expect([...mountedRouteKeys].filter((key) => !policyKeys.has(key))).toEqual([]);
      expect([...policyKeys].filter((key) => !mountedRouteKeys.has(key))).toEqual([]);

      const parityByEvidence = new Map(
        CAPABILITY_PARITY_MATRIX.flatMap((row) => row.evidenceKeys.map((key) => [key, row] as const)),
      );
      for (const key of policyKeys) {
        const row = parityByEvidence.get(key);
        expect(row, `${key} has no parity use-case classification`).toBeDefined();
        expect(row?.canonicalUseCaseId).toMatch(/^uc\./);
        expect(row?.supportedAdapters.length).toBeGreaterThan(0);
        expect(row?.tests.some((path) => !path.startsWith('planned:'))).toBe(true);
        expect(await hasExecutableEvidence(row?.tests ?? []), `${key} has no executable test receipt`).toBe(true);
      }

      const parityServerKeys = new Set(
        CAPABILITY_PARITY_MATRIX.flatMap((row) => row.evidenceKeys.filter((key) => key.startsWith('server:'))),
      );
      expect([...parityServerKeys].filter((key) => !policyKeys.has(key))).toEqual([]);

      const receiptByGroup = new Map(
        U13_VERTICAL_CONFORMANCE_RECEIPTS.map((receipt) => [receipt.policyGroup, receipt]),
      );
      expect([...receiptByGroup.keys()].sort()).toEqual(Object.keys(ENDPOINT_POLICY_GROUPS).sort());
      for (const [name, group] of Object.entries(ENDPOINT_POLICY_GROUPS)) {
        const receipt = receiptByGroup.get(name);
        expect(receipt, `${name} has no vertical conformance receipt`).toBeDefined();
        const actualClasses = new Set(group.map(protocolClassForPolicy));
        expect([...actualClasses].filter((kind) => !receipt?.protocolClasses.includes(kind))).toEqual([]);
        expect(await allPathsExist(receipt?.tests ?? []), `${name} receipt points to a missing test`).toBe(true);
      }

      expect(U13_ACTOR_CONFORMANCE_CASES.map((entry) => entry.actorClass).sort()).toEqual(
        [...U13_REQUIRED_ACTOR_CLASSES].sort(),
      );
      expect(new Set(U13_ACTOR_CONFORMANCE_CASES.map((entry) => entry.key)).size).toBe(
        U13_REQUIRED_ACTOR_CLASSES.length,
      );
      expect(
        U13_ACTOR_PROTOCOL_CONFORMANCE_RECEIPTS.map(
          ({ actorClass, protocolClass }) => `${actorClass}:${protocolClass}`,
        ).sort(),
      ).toEqual(
        U13_REQUIRED_ACTOR_CLASSES.flatMap((actorClass) =>
          U13_REQUIRED_PROTOCOL_CLASSES.map((protocolClass) => `${actorClass}:${protocolClass}`),
        ).sort(),
      );
      expect(await allPathsExist(U13_ACTOR_PROTOCOL_CONFORMANCE_RECEIPTS.map((receipt) => receipt.test))).toBe(true);

      expect(U13_ADAPTER_CONFORMANCE_RECEIPTS.map((receipt) => receipt.adapter).sort()).toEqual(
        [...U13_REQUIRED_ADAPTERS].sort(),
      );
      expect(await allPathsExist(U13_ADAPTER_CONFORMANCE_RECEIPTS.map((receipt) => receipt.test))).toBe(true);
      for (const receipt of U13_ADAPTER_CONFORMANCE_RECEIPTS) {
        expect(CAPABILITY_PARITY_MATRIX.some((row) => row.canonicalUseCaseId === receipt.useCaseId)).toBe(true);
      }

      expect(U13_RESILIENCE_CONFORMANCE_RECEIPTS.map((receipt) => receipt.behavior).sort()).toEqual(
        [...U13_REQUIRED_RESILIENCE_BEHAVIORS].sort(),
      );
      expect(await allPathsExist(U13_RESILIENCE_CONFORMANCE_RECEIPTS.map((receipt) => receipt.test))).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  test('table-tests query, mutation and stream policy through authenticated shared actors into real use cases', async () => {
    const fixture = await createConformanceFixture();
    try {
      for (const actorCase of U13_ACTOR_CONFORMANCE_CASES) {
        const response = await fixture.request(actorCase.key, `/sessions/${fixture.sessions.actor}/orchestration`);
        if (actorCase.ownerAccess === 'deny') {
          expect(response.status, `${actorCase.actorClass} query`).toBe(403);
          expect(await response.json()).toMatchObject({ error: { kind: 'error', code: 'forbidden' } });
        } else {
          expect(response.status, `${actorCase.actorClass} query`).toBe(200);
          expect(await response.json()).toMatchObject({ context: { sessionId: fixture.sessions.actor } });
        }
      }

      let goalRevision: number | undefined;
      const mutationActorIds: string[] = [];
      for (const actorCase of U13_ACTOR_CONFORMANCE_CASES) {
        const response = await fixture.json(actorCase.key, `/sessions/${fixture.sessions.actor}/goals`, {
          commandId: `actor-mutation:${actorCase.actorClass}`,
          title: `Goal by ${actorCase.actorClass}`,
          ...(goalRevision === undefined ? {} : { expectedRevision: goalRevision }),
        });
        if (actorCase.ownerAccess === 'deny') {
          expect(response.status, `${actorCase.actorClass} mutation`).toBe(403);
          expect(await response.json()).toMatchObject({ error: { kind: 'error', code: 'forbidden' } });
          continue;
        }
        expect(response.status, `${actorCase.actorClass} mutation`).toBe(201);
        const body = (await response.json()) as { goal: PortableGoal };
        expect(body.goal.history.at(-1)?.actorId).toBe(actorCase.actorId);
        goalRevision = body.goal.revision;
        mutationActorIds.push(body.goal.history.at(-1)!.actorId);
      }
      expect(mutationActorIds).toEqual(
        U13_ACTOR_CONFORMANCE_CASES.filter((entry) => entry.ownerAccess === 'allow').map((entry) => entry.actorId),
      );

      for (const actorCase of U13_ACTOR_CONFORMANCE_CASES) {
        const controller = new AbortController();
        const response = await fixture.request(
          actorCase.key,
          `/product/sessions/${fixture.sessions.actor}/feed?after=${encodeURIComponent(fixture.handle.runtime.commitLog.currentCursor())}`,
          { signal: controller.signal },
        );
        if (actorCase.ownerAccess === 'deny') {
          expect(response.status, `${actorCase.actorClass} stream`).toBe(403);
          expect(await response.json()).toMatchObject({ error: { kind: 'error', code: 'forbidden' } });
          controller.abort();
          continue;
        }
        expect(response.status, `${actorCase.actorClass} stream`).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        expect(await readFirstSseJson(response)).toMatchObject({
          type: 'replay-complete',
          cursor: expect.stringMatching(/^global-commit:/),
        });
        controller.abort();
      }
    } finally {
      await fixture.close();
    }
  });

  test('keeps UI/client HTTP, Agent and Automation facts, refs, receipts and denials equivalent', async () => {
    const fixture = await createConformanceFixture();
    const transports: HttpProductTransport[] = [];
    try {
      const uiTransport = fixture.transport('creator-key');
      transports.push(uiTransport);
      const uiController = new OrchestrationController({
        transport: uiTransport,
        actor: { principalId: 'principal-a', delegationChain: [] },
        runtimeIncarnation: fixture.handle.runtime.runtimeIncarnation,
        createCommandId: () => 'adapter-ui',
      });
      const uiGoal = await uiController.putGoal({
        projectId: fixture.projectId,
        sessionId: fixture.sessions.ui,
        title: 'Adapter parity',
        description: 'Same shared use case',
      });
      const uiReplay = await fixture.json('creator-key', `/sessions/${fixture.sessions.ui}/goals`, {
        commandId: 'adapter-ui',
        title: 'Adapter parity',
        description: 'Same shared use case',
      });
      expect(await uiReplay.json()).toEqual({ goal: uiGoal });

      const agentGoal = await executeAndReplayAdapterGoal(
        fixture,
        'delegated-agent',
        'agent-tool',
        fixture.sessions.agent,
        'adapter-agent',
      );
      const automationGoal = await executeAndReplayAdapterGoal(
        fixture,
        'automation',
        'automation',
        fixture.sessions.automation,
        'adapter-automation',
      );

      expect([uiGoal, agentGoal, automationGoal].map(normalizeGoalFact)).toEqual([
        normalizeGoalFact(uiGoal),
        normalizeGoalFact(uiGoal),
        normalizeGoalFact(uiGoal),
      ]);
      expect(uiGoal.history.at(-1)?.actorId).toBe('human-creator');
      expect(agentGoal.history.at(-1)?.actorId).toBe('delegated-agent');
      expect(automationGoal.history.at(-1)?.actorId).toBe('automation-1');

      const receipts = ['adapter-ui', 'adapter-agent', 'adapter-automation'].map((commandId) =>
        fixture.handle.runtime.commitLog.records().filter((record) => record.commitId === `orchestration:${commandId}`),
      );
      expect(receipts.map((records) => records.length)).toEqual([1, 1, 1]);
      expect(receipts.map(([record]) => normalizeCommitFact(record!))).toEqual([
        normalizeCommitFact(receipts[0]![0]!),
        normalizeCommitFact(receipts[0]![0]!),
        normalizeCommitFact(receipts[0]![0]!),
      ]);
      for (const [goal, [record]] of [
        [uiGoal, receipts[0]!],
        [agentGoal, receipts[1]!],
        [automationGoal, receipts[2]!],
      ] as const) {
        expect({ type: record!.aggregateType, id: record!.aggregateId, revision: record!.aggregateRevision }).toEqual({
          type: 'goal',
          id: goal.goalId,
          revision: goal.revision,
        });
        expect(record!.globalCommitCursor).toMatch(/^global-commit:/);
      }

      const approvalTransport = fixture.transport('creator-key');
      transports.push(approvalTransport);
      const ids = ['adapter-plan-create', 'adapter-plan-approve'];
      const approvalController = new OrchestrationController({
        transport: approvalTransport,
        actor: { principalId: 'principal-a', delegationChain: [] },
        runtimeIncarnation: fixture.handle.runtime.runtimeIncarnation,
        createCommandId: () => ids.shift()!,
      });
      const plan = await approvalController.putPlan({
        projectId: fixture.projectId,
        sessionId: fixture.sessions.denial,
        title: 'Approval parity',
        steps: [{ stepId: 'one', title: 'One' }],
      });
      const agentDenied = await fixture.json(
        'agent-key',
        `/sessions/${fixture.sessions.denial}/plans/${plan.planId}/approve`,
        {
          commandId: 'adapter-agent-denied',
          expectedRevision: plan.revision,
        },
      );
      const automationDenied = await fixture.json(
        'automation-key',
        `/sessions/${fixture.sessions.denial}/plans/${plan.planId}/approve`,
        {
          commandId: 'adapter-automation-denied',
          expectedRevision: plan.revision,
        },
      );
      expect(agentDenied.status).toBe(403);
      expect(automationDenied.status).toBe(403);
      expect(await automationDenied.json()).toEqual(await agentDenied.json());
      expect(
        await approvalController.approvePlan({
          projectId: fixture.projectId,
          sessionId: fixture.sessions.denial,
          planId: plan.planId,
          expectedRevision: plan.revision,
        }),
      ).toMatchObject({ reviewState: 'approved', revision: 2 });
    } finally {
      for (const transport of transports) transport.close();
      await fixture.close();
    }
  });

  test('matches handshake, cursor, incarnation and request-limit behavior to the documented typed contract', async () => {
    const fixture = await createConformanceFixture();
    try {
      const docs = await readFile(join(repositoryRoot, 'docs/server-api.md'), 'utf8');
      for (const term of [
        'GET /protocol/handshake',
        'incompatible_protocol',
        'request_too_large',
        'globalCommitCursor',
        'expectedRuntimeIncarnation',
        'reset-required',
      ])
        expect(docs).toContain(term);

      const handshake = await fixture.request('creator-key', '/protocol/handshake', {
        headers: { 'x-cortx-protocol-version': '1', 'x-cortx-client-version': '0.2.0' },
      });
      expect(await handshake.json()).toMatchObject({
        protocolVersion: 1,
        compatible: true,
        server: { profileId: 'profile-1', canonicalOrigin: 'https://cortx.test' },
        runtime: { incarnation: fixture.handle.runtime.runtimeIncarnation },
        request: { maxBodyBytes: 512 },
        capabilities: { typedErrors: true, globalCommitCursor: true, boundedStreams: true },
      });

      const incompatible = await fixture.request('creator-key', '/protocol/handshake', {
        headers: { 'x-cortx-protocol-version': '99', 'x-cortx-client-version': '9.0.0' },
      });
      expect(incompatible.status).toBe(426);
      expect(await incompatible.json()).toMatchObject({
        error: { kind: 'error', protocolVersion: 1, code: 'incompatible_protocol', retryable: false },
      });

      const declared = await fixture.request('creator-key', `/sessions/${fixture.sessions.actor}/goals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '513' },
        body: JSON.stringify({ commandId: 'declared-limit', title: 'never invoked' }),
      });
      expect(declared.status).toBe(413);
      expect(await declared.json()).toMatchObject({
        error: {
          kind: 'error',
          protocolVersion: 1,
          code: 'request_too_large',
          retryable: false,
          details: { maxBodyBytes: 512 },
        },
      });

      const streamed = await fixture.request('creator-key', `/sessions/${fixture.sessions.actor}/goals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '2' },
        body: JSON.stringify({ commandId: 'streamed-limit', title: 'x'.repeat(600) }),
      });
      expect(streamed.status).toBe(413);
      expect(await streamed.json()).toMatchObject({ error: { code: 'request_too_large' } });

      const cursorResponse = await fixture.request(
        'creator-key',
        `/product/sessions/${fixture.sessions.actor}/feed?after=${encodeURIComponent('global-commit:stale-generation:0')}`,
      );
      expect(cursorResponse.status).toBe(200);
      expect(await readFirstSseJson(cursorResponse)).toMatchObject({
        type: 'reset-required',
        reason: 'cursor-expired',
        currentCursor: expect.stringMatching(/^global-commit:/),
      });

      const sessionResponse = await fixture.request('creator-key', '/sessions', { method: 'POST' });
      const session = (await sessionResponse.json()) as { sessionId: string };
      const staleIncarnation = await fixture.json('creator-key', `/sessions/${session.sessionId}/abort`, {
        commandId: 'stale-incarnation',
        expectedRuntimeIncarnation: 'runtime:stale',
      });
      expect(staleIncarnation.status).toBe(409);
      expect(await staleIncarnation.json()).toMatchObject({
        error: { kind: 'error', protocolVersion: 1, code: 'conflict', retryable: true },
      });
    } finally {
      await fixture.close();
    }
  });
});

function endpointEvidenceKey(policy: { method: string; path: string }): string {
  if (policy.path === 'https://<previewId>.<browser-preview-origin>/*') {
    return `server:${policy.method}:/<path>@<previewId>.<browser-preview-origin>`;
  }
  return `server:${policy.method}:${policy.path}`;
}

function mountedRouteEvidenceKeys(route: { method: string; path: string }): string[] {
  if (route.method === 'ALL') return [];
  if (route.path === '/*' && (route.method === 'GET' || route.method === 'HEAD')) {
    return [`server:${route.method}:/<path>@<previewId>.<browser-preview-origin>`];
  }
  return [`server:${route.method}:${route.path}`];
}

function protocolClassForPolicy(policy: { method: string; path: string }): U13ProtocolClass {
  if (policy.path.includes('/feed') || policy.path.endsWith('/events')) {
    return 'stream';
  }
  return policy.method === 'GET' || policy.method === 'HEAD' ? 'query' : 'mutation';
}

async function hasExecutableEvidence(paths: readonly string[]): Promise<boolean> {
  for (const path of paths) {
    if (path.startsWith('planned:')) continue;
    try {
      await access(resolve(repositoryRoot, path));
      return true;
    } catch {
      // Continue until one executable receipt resolves.
    }
  }
  return false;
}

async function allPathsExist(paths: readonly string[]): Promise<boolean> {
  for (const path of new Set(paths)) {
    try {
      await access(resolve(repositoryRoot, path));
    } catch {
      return false;
    }
  }
  return true;
}

interface ConformanceFixture {
  root: string;
  projectId: string;
  sessions: { actor: string; ui: string; agent: string; automation: string; denial: string };
  handle: ServerRuntimeHandle;
  orchestration: OrchestrationService;
  request(key: string, path: string, init?: RequestInit): Promise<Response>;
  json(key: string, path: string, body: Record<string, unknown>): Promise<Response>;
  transport(key: string): HttpProductTransport;
  close(): Promise<void>;
}

async function createConformanceFixture(): Promise<ConformanceFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-u13-conformance-')));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const projectDomain = new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `u13:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('u13-conformance'),
    }),
  });
  await projectDomain.start();
  const products = new ProductDomainService(new MemoryProductDomainRepository(), {
    allowedWorkspaceRoots: [root],
    createId: sequenceByKind(),
    now: monotonicClock(),
  });
  const creator = createActor({
    actorId: 'human-creator',
    kind: 'human',
    principalId: 'principal-a',
    authenticated: true,
    capabilities: ['workspace.read', 'workspace.write'],
  });
  const project = await products.createProject({
    actor: creator,
    commandId: 'seed-project',
    profileId: 'profile-1',
    runtimeDomainId: projectDomain.runtimeDomainId,
    workspacePath: workspace,
    title: 'U13 conformance',
  });
  const sessionIds: string[] = [];
  for (const title of ['Actor matrix', 'UI adapter', 'Agent adapter', 'Automation adapter', 'Denial parity']) {
    const sessionId = `session-${sessionIds.length + 1}`;
    const session = await products.registerSession({
      actor: creator,
      commandId: `seed-session:${title}`,
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: {
        sessionId,
        ownerPrincipalId: creator.principalId,
        profileId: project.profileId,
        workingDirectory: workspace,
      },
      title,
    });
    sessionIds.push(session.sessionId);
  }
  const orchestration = new OrchestrationService({
    repository: new MemoryOrchestrationRepository(),
    products,
    sessions: {
      ensure: async ({ sessionId, creatorPrincipalId, workingDirectory }) => ({
        sessionId,
        ownerPrincipalId: creatorPrincipalId,
        profileId: 'profile-1',
        workingDirectory,
      }),
    },
    profileId: 'profile-1',
    createId: sequence('orchestration'),
    now: monotonicClock(),
  });
  const config: ServerConfig = {
    apiKey: 'root-key',
    apiKeys: U13_ACTOR_CONFORMANCE_CASES.map((entry) => ({
      id: entry.principalId,
      key: entry.key,
      admin: entry.admin,
      actorId: entry.actorId,
      actorKind: entry.kind,
      delegationChain: entry.delegationChain ? structuredClone(entry.delegationChain) : undefined,
      actionCapabilities: ['workspace.read', 'workspace.write'],
      allowedWorkspaceRoots: [root],
    })),
    serverProfileId: 'profile-1',
    serverCanonicalOrigin: 'https://cortx.test',
    projectDomain,
    productDomainService: products,
    orchestrationService: orchestration,
    workbenchDomainService: noopService() as never,
    changesDomainService: noopService() as never,
    processDomainService: noopService() as never,
    browserPreviewDomainService: noopService() as never,
    browserPreviewOrigin: 'https://preview.cortx.test',
    language: { stream: async function* () {} } as never,
    model: 'test',
    models: ['test'],
    defaultWorkingDirectory: root,
    allowedWorkspaceRoots: [root],
    toolMode: 'none',
    workspaceProviderRequired: false,
    automationSchedulerIntervalMs: false,
    protocol: { maxRequestBodyBytes: 512 },
  };
  const handle = createServerRuntime(config);
  for (const sessionId of sessionIds) {
    await handle.runtime.createSession({
      id: sessionId,
      creatorPrincipalId: creator.principalId,
      workingDirectory: workspace,
      model: 'test',
      metadata: { serverProfileId: project.profileId, projectId: project.projectId },
    });
  }
  const request = (key: string, path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${key}`);
    return handle.app.request(path, { ...init, headers }, { remoteAddress: '127.0.0.1' });
  };
  const fixture: ConformanceFixture = {
    root,
    projectId: project.projectId,
    sessions: {
      actor: sessionIds[0]!,
      ui: sessionIds[1]!,
      agent: sessionIds[2]!,
      automation: sessionIds[3]!,
      denial: sessionIds[4]!,
    },
    handle,
    orchestration,
    request,
    json: (key, path, body) =>
      request(key, path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    transport: (key) =>
      new HttpProductTransport({
        apiKey: key,
        baseUrl: 'https://cortx.test',
        request: (path, init = {}) => request(key, path, init),
      }),
    close: async () => {
      await handle.close();
      await projectDomain.close();
      await rm(root, { recursive: true, force: true });
    },
  };
  return fixture;
}

async function executeAndReplayAdapterGoal(
  fixture: ConformanceFixture,
  actorClass: 'delegated-agent' | 'automation',
  source: 'agent-tool' | 'automation',
  sessionId: string,
  commandId: string,
): Promise<PortableGoal> {
  const actorCase = U13_ACTOR_CONFORMANCE_CASES.find((entry) => entry.actorClass === actorClass)!;
  const actor = actorFromAuthPrincipal({
    id: actorCase.principalId,
    isAdmin: false,
    pluginGrants: [],
    actorId: actorCase.actorId,
    actorKind: actorCase.kind,
    delegationChain: actorCase.delegationChain ? structuredClone(actorCase.delegationChain) : undefined,
    actionCapabilities: ['workspace.read', 'workspace.write'],
  });
  const envelope = commandEnvelope(
    'uc.goal.put',
    actor,
    commandId,
    [resource('project', fixture.projectId), resource('session', sessionId)],
    { kind: 'runtime-incarnation', value: fixture.handle.runtime.runtimeIncarnation },
    {
      sessionId,
      title: 'Adapter parity',
      description: 'Same shared use case',
    },
  );
  const created = await fixture.orchestration.executeCommand<PortableGoal>(envelope, actor, source);
  const replay = await fixture.orchestration.executeCommand<PortableGoal>(envelope, actor, source);
  expect(replay).toEqual(created);
  return created;
}

function normalizeGoalFact(goal: PortableGoal) {
  return {
    schemaVersion: goal.schemaVersion,
    ownerPrincipalId: goal.ownerPrincipalId,
    title: goal.title,
    description: goal.description,
    state: goal.state,
    revision: goal.revision,
    historyAction: goal.history.at(-1)?.action,
  };
}

function normalizeCommitFact(record: ReturnType<ServerRuntimeHandle['runtime']['commitLog']['records']>[number]) {
  return {
    aggregateType: record.aggregateType,
    aggregateRevision: record.aggregateRevision,
    factType: record.factType,
    principalId: record.principalId,
  };
}

async function readFirstSseJson(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Expected an SSE response body');
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE response ended before the first frame');
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      const separator = buffer.indexOf('\n\n');
      if (separator < 0) continue;
      const data = buffer
        .slice(0, separator)
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      return JSON.parse(data) as Record<string, unknown>;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function noopService() {
  return {
    executeQuery: async () => ({}),
    executeCommand: async () => ({}),
    approveProposal: async () => ({}),
    readOperation: async () => ({}),
    close: async () => {},
  };
}

function sequenceByKind() {
  let project = 0;
  return () => `project-${++project}`;
}

function sequence(prefix: string) {
  let value = 0;
  return () => `${prefix}-${++value}`;
}

function monotonicClock() {
  let value = 1_700_000_000_000;
  return () => ++value;
}

async function discoverExportedPolicyNames(): Promise<string[]> {
  const roots = [
    join(repositoryRoot, 'packages/server/src'),
    join(repositoryRoot, 'packages/server/src/routes'),
    join(repositoryRoot, 'packages/server/src/middleware'),
  ];
  const names = new Set<string>();
  for (const root of roots) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      const source = await readFile(join(root, entry.name), 'utf8');
      for (const match of source.matchAll(/export const ([A-Z][A-Z0-9_]*_ENDPOINT_POLICIES)\s*=/g)) {
        names.add(match[1]!);
      }
    }
  }
  return [...names].sort();
}
