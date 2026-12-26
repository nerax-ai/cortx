import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import {
  MemoryProductDomainRepository,
  ProductDomainService,
  ProjectDomain,
  WorkbenchDomainError,
  createActor,
  type ChangesDomainService,
  type WorkbenchDomainService,
} from '@cortx-ai/runtime';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServerRuntime, type ServerRuntimeHandle } from '../src/server';
import type { ServerConfig } from '../src/types';

describe('U7 Workbench routes', () => {
  let root: string;
  let workspace: string;
  let projectDomain: ProjectDomain;
  let products: ProductDomainService;
  let handle: ServerRuntimeHandle;
  let canonical: RecordingWorkbenchService;
  let changes: RecordingChangesService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cortx-workbench-routes-'));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    projectDomain = new ProjectDomain({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId: `workbench-routes:${crypto.randomUUID()}`,
        root,
        secretsBackend: new MemoryPluginSecretsBackend('workbench-routes-test'),
      }),
    });
    await projectDomain.start();
    products = new ProductDomainService(new MemoryProductDomainRepository(), {
      allowedWorkspaceRoots: [root],
      createId: () => 'project-1',
    });
    const owner = createActor({
      actorId: 'test-owner', kind: 'human', principalId: 'principal-a', authenticated: true, capabilities: [],
    });
    const project = await products.createProject({
      actor: owner,
      commandId: 'seed-project',
      profileId: 'profile-1',
      runtimeDomainId: projectDomain.runtimeDomainId,
      workspacePath: workspace,
      title: 'Cortx',
    });
    await products.registerSession({
      actor: owner,
      commandId: 'seed-session',
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: { sessionId: 'session-1', ownerPrincipalId: owner.principalId, profileId: project.profileId, workingDirectory: workspace },
      title: 'U7',
    });
    canonical = new RecordingWorkbenchService();
    changes = new RecordingChangesService();
    handle = createServerRuntime(config());
  });

  afterEach(async () => {
    await handle.close();
    await projectDomain.close();
    await rm(root, { recursive: true, force: true });
  });

  test('maps workspace, Artifact, Knowledge and scoped search HTTP paths onto typed canonical envelopes', async () => {
    const calls: Array<[string, string, RequestInit?]> = [
      ['GET', '/sessions/session-1/workspace?path=src&cursor=20&limit=50'],
      ['GET', '/sessions/session-1/workspace/preview?path=README.md'],
      ['GET', '/sessions/session-1/workspace/download?path=README.md'],
      ['POST', '/sessions/session-1/workspace/create', json({ commandId: 'create-1', projectId: 'project-1', path: 'a.txt', kind: 'file', content: 'a' })],
      ['POST', '/sessions/session-1/workspace/rename', json({ commandId: 'rename-1', projectId: 'project-1', path: 'a.txt', name: 'b.txt', expectedRevision: '1' })],
      ['POST', '/sessions/session-1/workspace/move', json({ commandId: 'move-1', projectId: 'project-1', path: 'b.txt', destination: 'src/b.txt', expectedRevision: '2' })],
      ['POST', '/sessions/session-1/workspace/upload', json({ commandId: 'upload-1', projectId: 'project-1', path: 'image.png', mediaType: 'image/png', contentBase64: 'AAEC' })],
      ['POST', '/sessions/session-1/workspace/trash', json({ commandId: 'trash-1', projectId: 'project-1', path: 'src/b.txt', expectedRevision: '3' })],
      ['GET', '/sessions/session-1/artifacts'],
      ['POST', '/sessions/session-1/artifacts', json({ commandId: 'artifact-1', projectId: 'project-1', name: 'report.md', mediaType: 'text/markdown', contentBase64: 'IyBSZXBvcnQ=', source: { projectId: 'project-1', sessionId: 'session-1' } })],
      ['GET', '/artifacts/artifact-1/preview'],
      ['GET', '/artifacts/artifact-1/download'],
      ['GET', '/projects/project-1/knowledge?sessionId=session-1'],
      ['GET', '/search?q=needle&projectId=project-1&sessionId=session-1&scope=messages,files,artifacts&limit=25'],
    ];
    for (const [, path, init] of calls) {
      const response = await request(path, init);
      expect(response.status).toBe(200);
    }

    expect(canonical.calls.map((call) => call.useCaseId)).toEqual([
      'uc.workspace.list', 'uc.workspace.preview', 'uc.workspace.download',
      'uc.workspace.create', 'uc.workspace.rename', 'uc.workspace.move', 'uc.workspace.upload', 'uc.workspace.trash',
      'uc.artifact.list', 'uc.artifact.create', 'uc.artifact.preview', 'uc.artifact.download',
      'uc.knowledge.read', 'uc.search.scoped',
    ]);
    expect(canonical.calls[0]).toMatchObject({
      actor: { principalId: 'principal-a', capabilities: ['workspace.read', 'workspace.write'] },
      scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1' }],
      input: { path: 'src', cursor: '20', limit: 50 },
    });
    expect(canonical.calls.at(-1)).toMatchObject({
      input: { query: 'needle', projectId: 'project-1', sessionId: 'session-1', scopes: ['messages', 'files', 'artifacts'], limit: 25 },
    });
    expect(canonical.calls.find((call) => call.useCaseId === 'uc.workspace.rename')).toMatchObject({
      expected: { kind: 'runtime-incarnation', value: 'workbench-domain' },
      input: { path: 'a.txt', name: 'b.txt', expectedRevision: '1' },
    });
    for (const call of canonical.calls.filter((candidate) => candidate.kind === 'command')) {
      expect(call.expected).toEqual({ kind: 'runtime-incarnation', value: 'workbench-domain' });
    }
  });

  test('preserves typed recoverable errors and strict Artifact preview security headers', async () => {
    canonical.failNext = new WorkbenchDomainError('revision_conflict', 'refresh selection', { retryable: true });
    const stale = await request('/sessions/session-1/workspace/trash', json({
      commandId: 'trash-stale', projectId: 'project-1', path: 'a.txt', expectedRevision: 'old',
    }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: { kind: 'error', protocolVersion: 1, code: 'revision_conflict', message: 'refresh selection', retryable: true },
    });

    const preview = await request('/artifacts/artifact-1/preview');
    expect(preview.headers.get('content-security-policy')).toBe("default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; sandbox");
    expect(preview.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(preview.headers.get('cache-control')).toBe('private, no-store');
  });

  test('routes revisioned text saves and preserves committed-but-unconfirmed facts', async () => {
    const input = { commandId: 'save-1', path: 'example.txt', content: '', expectedRevision: 'original' };
    expect((await request('/sessions/session-1/workspace/save', json(input))).status).toBe(200);
    expect(canonical.calls.at(-1)).toMatchObject({ useCaseId: 'uc.workspace.save', input: { path: 'example.txt', content: '', expectedRevision: 'original' } });
    canonical.failNext = new WorkbenchDomainError('workspace_save_committed_unconfirmed', 'Read the file before retrying.', { retryable: false, details: { committed: true } });
    const response = await request('/sessions/session-1/workspace/save', json({ ...input, commandId: 'save-2' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'workspace_save_committed_unconfirmed', retryable: false, details: { committed: true } } });
    canonical.failNext = new WorkbenchDomainError('workspace_provider_error', 'Save outcome could not be confirmed.', { cause: new Error('private provider failure') });
    const unknown = await request('/sessions/session-1/workspace/save', json({ ...input, commandId: 'save-3' }));
    expect(unknown.status).toBe(502);
    expect(await unknown.text()).not.toContain('private provider');
  });

  test('preserves typed admission decisions at the HTTP boundary', async () => {
    canonical.failNext = new WorkbenchDomainError('action_proposal_required', 'human review required');
    const proposal = await request('/sessions/session-1/workspace/create', json({
      commandId: 'agent-proposal', projectId: 'project-1', path: 'agent.txt', kind: 'file', content: 'agent',
    }));
    expect(proposal.status).toBe(409);
    expect(await proposal.json()).toMatchObject({
      error: { code: 'action_proposal_required', message: 'human review required', retryable: false },
    });

    canonical.failNext = new WorkbenchDomainError('action_admission_denied', 'capability missing', {
      details: { decision: 'denied', admissionCode: 'capability_missing' },
    });
    const denied = await request('/sessions/session-1/workspace/create', json({
      commandId: 'agent-denied', projectId: 'project-1', path: 'denied.txt', kind: 'file', content: 'denied',
    }));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({
      error: {
        code: 'action_admission_denied',
        retryable: false,
        details: { decision: 'denied', admissionCode: 'capability_missing' },
      },
    });
  });

  test('maps Git, scoped Changes, Review, mutations and one-time approval onto the canonical Changes service', async () => {
    const calls: Array<[string, RequestInit?]> = [
      ['/sessions/session-1/git/status'],
      ['/sessions/session-1/git/branches'],
      ['/sessions/session-1/git/log?limit=20'],
      ['/sessions/session-1/changes?scope=turn&turnId=7&sessionId=session-1&path=src%2Fa.ts'],
      ['/sessions/session-1/review?scope=session'],
      ['/sessions/session-1/git/stage', json({ commandId: 'stage-1', expectedRevision: 'diff-1', paths: ['src/a.ts'] })],
      ['/sessions/session-1/git/commit', json({ commandId: 'commit-1', expectedRevision: 'diff-2', message: 'feat: U8' })],
      ['/sessions/session-1/git/publish', json({ commandId: 'publish-1', expectedRevision: 'diff-3' })],
      ['/sessions/session-1/git/discard', json({ commandId: 'discard-1', expectedRevision: 'diff-4', paths: ['src/a.ts'] })],
      ['/sessions/session-1/git/reset', json({ commandId: 'reset-1', expectedRevision: 'diff-5', target: 'HEAD~1' })],
      ['/action-proposals/proposal-1/approve', json({ expectedActionHash: 'sha256:approved' })],
    ];
    for (const [path, init] of calls) expect((await request(path, init)).status).toBe(200);

    expect(changes.calls.map((call) => call.useCaseId ?? call.kind)).toEqual([
      'uc.git.status', 'uc.git.branches', 'uc.git.log', 'uc.changes.diff', 'uc.review.summary',
      'uc.git.stage', 'uc.git.commit', 'uc.git.publish', 'uc.git.discard', 'uc.git.reset', 'approval',
    ]);
    expect(changes.calls[3]).toMatchObject({
      scopes: [{ type: 'project', id: 'project-1' }, { type: 'session', id: 'session-1' }],
      input: { scope: { kind: 'turn', turnId: '7', sessionId: 'session-1' }, path: 'src/a.ts' },
    });
    expect(changes.calls[5]).toMatchObject({
      expected: { kind: 'runtime-incarnation', value: 'changes-domain' },
      input: { expectedRevision: 'diff-1', paths: ['src/a.ts'] },
    });
    expect(changes.calls.at(-1)).toMatchObject({ kind: 'approval', proposalId: 'proposal-1', expectedActionHash: 'sha256:approved' });
  });

  function config(): ServerConfig {
    return {
      apiKey: 'root-key',
      apiKeys: [{
        id: 'principal-a',
        key: 'key-a',
        allowedWorkspaceRoots: [root],
        actionCapabilities: ['workspace.read', 'workspace.write'],
      }],
      serverProfileId: 'profile-1',
      projectDomain,
      productDomainService: products,
      workbenchDomainService: canonical as unknown as WorkbenchDomainService,
      changesDomainService: changes as unknown as ChangesDomainService,
      language: { stream: async function* () {} } as never,
      model: 'test-model',
      defaultWorkingDirectory: root,
      allowedWorkspaceRoots: [root],
      toolMode: 'none',
      workspaceProviderRequired: false,
    };
  }

  function request(path: string, init: RequestInit = {}) {
    return handle.app.request(
      path,
      { ...init, headers: { Authorization: 'Bearer key-a', ...Object.fromEntries(new Headers(init.headers)) } },
      { remoteAddress: '127.0.0.1' },
    );
  }
});

class RecordingWorkbenchService {
  readonly calls: any[] = [];
  failNext?: Error;

  async executeQuery(envelope: any, actor: any) {
    this.calls.push({ ...structuredClone(envelope), actor: structuredClone(actor) });
    if (this.failNext) { const error = this.failNext; this.failNext = undefined; throw error; }
    if (envelope.useCaseId === 'uc.artifact.preview') {
      return { artifact: { artifactId: 'artifact-1' }, csp: "default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; sandbox", sandbox: { credentialless: true } };
    }
    return { ok: true };
  }

  async executeCommand(envelope: any, actor: any) {
    return this.executeQuery(envelope, actor);
  }

  close() { return Promise.resolve(); }
}

class RecordingChangesService {
  readonly calls: any[] = [];
  async executeQuery(envelope: any, actor: any) {
    this.calls.push({ ...structuredClone(envelope), actor: structuredClone(actor) });
    return { ok: true };
  }
  async executeCommand(envelope: any, actor: any) {
    return this.executeQuery(envelope, actor);
  }
  async approveProposal(proposalId: string, expectedActionHash: string, actor: any) {
    this.calls.push({ kind: 'approval', proposalId, expectedActionHash, actor: structuredClone(actor) });
    return { receiptId: 'receipt-1' };
  }
  close() { return Promise.resolve(); }
}

function json(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}
