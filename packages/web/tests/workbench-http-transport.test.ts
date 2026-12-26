import { describe, expect, test } from 'bun:test';
import { ChangesController, OperationsController, WorkbenchController } from '@cortx-ai/client';
import { HttpProductTransport } from '@cortx-ai/client';

describe('Workbench HTTP conformance', () => {
  test('forwards an explicit revision and exact text bytes for editor saves', async () => {
    let sent: unknown;
    const controller = new WorkbenchController({
      transport: new HttpProductTransport({ apiKey: 'fixture', baseUrl: 'https://cortx.test', request: async (path, init) => {
        sent = { path, input: JSON.parse(String(init?.body)) };
        return json({ schemaVersion: 1, action: 'saved', resource: { type: 'workspace-file', id: 'a.json' } });
      } }),
      actor: { principalId: 'principal', delegationChain: [] }, runtimeIncarnation: 'fixture',
    });
    await controller.saveFile({ projectId: 'project', sessionId: 'session', path: 'a.json', expectedRevision: 'v1', content: '{  "a":1 }\r\n' }, { publish: false });
    expect(sent).toMatchObject({ path: '/sessions/session/workspace/save', input: { path: 'a.json', expectedRevision: 'v1', content: '{  "a":1 }\r\n' } });
  });

  test('projects the client controller onto the canonical workspace, Artifact, Knowledge and search routes', async () => {
    const calls: Array<{ path: string; init: RequestInit; body?: Record<string, unknown> }> = [];
    const request = async (path: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ path, init, body });
      if (path.startsWith('/sessions/session-1/workspace?')) return json({ schemaVersion: 1, path: 'src', entries: [] });
      if (path.startsWith('/sessions/session-1/workspace/preview?')) return json({ schemaVersion: 1, path: 'src/a.ts', mediaType: 'text/plain', size: 1, renderer: { kind: 'text', trust: 'untrusted', lineNavigation: true }, content: 'a', truncated: false, source: { projectId: 'project-1', sessionId: 'session-1' } });
      if (path.startsWith('/sessions/session-1/workspace/download?')) return json({ path: 'src/a.ts', mediaType: 'text/plain', contentBase64: 'YQ==', size: 1, trust: 'untrusted' });
      if (path === '/sessions/session-1/artifacts' && !init.method) return json({ artifacts: [] });
      if (path === '/artifacts/artifact-1/preview') return json({ artifact: artifact(), csp: "default-src 'none'", sandbox: { credentialless: true, allowScripts: false, allowSameOrigin: false } });
      if (path === '/projects/project-1/knowledge?sessionId=session-1') return json({ schemaVersion: 1, projectId: 'project-1', generatedAt: 1, sections: [] });
      if (path.startsWith('/search?')) return json({ schemaVersion: 1, query: 'needle', results: [] });
      if (path === '/sessions/session-1/artifacts' && init.method === 'POST') return json({ artifact: artifact(), resource: { type: 'artifact', id: 'artifact-1' } });
      if (path.includes('/workspace/') && init.method === 'POST') return json({ schemaVersion: 1, action: 'created', resource: { type: 'workspace-file', id: String(body?.path) } });
      throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${path}`);
    };
    const controller = new WorkbenchController({
      transport: new HttpProductTransport({ apiKey: 'key', baseUrl: 'https://cortx.test', request }),
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'runtime-1',
      createCommandId: sequence(),
    });

    await controller.listFiles({ projectId: 'project-1', sessionId: 'session-1', path: 'src', cursor: '10', limit: 20, selectedPath: 'src/a.ts' });
    await controller.previewFile({ projectId: 'project-1', sessionId: 'session-1', path: 'src/a.ts' });
    await controller.downloadFile({ projectId: 'project-1', sessionId: 'session-1', path: 'src/a.ts' });
    await controller.createFile({ projectId: 'project-1', sessionId: 'session-1', path: 'new.txt', kind: 'file', content: 'new' });
    await controller.listArtifacts({ sessionId: 'session-1' });
    await controller.createArtifact({ projectId: 'project-1', sessionId: 'session-1', name: 'report.md', mediaType: 'text/markdown', contentBase64: 'IyBSZXBvcnQ=', source: { projectId: 'project-1', sessionId: 'session-1' } });
    await controller.previewArtifact('artifact-1');
    await controller.readKnowledge({ projectId: 'project-1', sessionId: 'session-1' });
    await controller.search({ query: 'needle', projectId: 'project-1', sessionId: 'session-1', scopes: ['messages', 'files'], limit: 20 });

    expect(calls.map((call) => `${call.init.method ?? 'GET'} ${call.path}`)).toEqual([
      'GET /sessions/session-1/workspace?path=src&cursor=10&limit=20&selectedPath=src%2Fa.ts',
      'GET /sessions/session-1/workspace/preview?path=src%2Fa.ts',
      'GET /sessions/session-1/workspace/download?path=src%2Fa.ts',
      'POST /sessions/session-1/workspace/create',
      'GET /sessions/session-1/artifacts',
      'POST /sessions/session-1/artifacts',
      'GET /artifacts/artifact-1/preview',
      'GET /projects/project-1/knowledge?sessionId=session-1',
      'GET /search?projectId=project-1&sessionId=session-1&limit=20&q=needle&scope=messages%2Cfiles',
    ]);
    expect(calls[3]?.body).toMatchObject({ commandId: 'command-1', path: 'new.txt', kind: 'file', content: 'new' });
    expect(calls[5]?.body).toMatchObject({ commandId: 'command-2', name: 'report.md', source: { projectId: 'project-1', sessionId: 'session-1' } });
  });

  test('projects ChangesController scopes, Git mutations and proposal approval onto U8 routes', async () => {
    const calls: Array<{ path: string; init: RequestInit; body?: Record<string, unknown> }> = [];
    const request = async (path: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ path, init, body });
      if (path.startsWith('/sessions/session-1/changes?')) return json(changes());
      if (path.startsWith('/sessions/session-1/review?')) return json({ ...changes(), tests: [], warnings: [], approvals: [], artifacts: [], completion: { state: 'complete', summary: 'done' }, evidence: [] });
      if (path === '/sessions/session-1/git/stage') return json({ schemaVersion: 1, action: 'stage', revision: 'revision-2', resources: [], audit: { commandId: body?.commandId, actorId: 'human', principalId: 'principal-a', source: 'http', executedAt: 1 }, provenance: { projectId: 'project-1', sessionId: 'session-1' } });
      if (path === '/action-proposals/proposal-1/approve') return json({ receiptId: 'receipt-1', proposalId: 'proposal-1', actionHash: 'sha256:one', executedAt: 1, result: { data: {}, resources: [] } });
      throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${path}`);
    };
    const controller = new ChangesController({
      transport: new HttpProductTransport({ apiKey: 'key', baseUrl: 'https://cortx.test', request }),
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'runtime-u8',
      createCommandId: sequence(),
    });

    await controller.loadChanges({ projectId: 'project-1', sessionId: 'session-1', scope: 'turn', turnId: '7', path: 'src/a.ts' });
    await controller.loadReview({ projectId: 'project-1', sessionId: 'session-1', scope: 'session' });
    await controller.stage({ projectId: 'project-1', sessionId: 'session-1', expectedRevision: 'revision-1', paths: ['src/a.ts'] });
    await controller.approveProposal({ projectId: 'project-1', sessionId: 'session-1', proposalId: 'proposal-1', expectedActionHash: 'sha256:one' });

    expect(calls.map((call) => `${call.init.method ?? 'GET'} ${call.path}`)).toEqual([
      'GET /sessions/session-1/changes?path=src%2Fa.ts&scope=turn&turnId=7&sessionId=session-1',
      'GET /sessions/session-1/review?scope=session',
      'POST /sessions/session-1/git/stage',
      'POST /action-proposals/proposal-1/approve',
    ]);
    expect(calls[2]?.body).toMatchObject({ commandId: 'command-1', expectedRevision: 'revision-1', paths: ['src/a.ts'] });
    expect(calls[3]?.body).toEqual({ commandId: 'command-2', expectedActionHash: 'sha256:one' });
  });

  test('projects OperationsController onto U9 process and browser routes', async () => {
    const calls: Array<{ path: string; init: RequestInit; body?: Record<string, unknown> }> = [];
    const request = async (path: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ path, init, body });
      if (path.endsWith('/operations?limit=20')) return json({ operations: [], generation: 1 });
      if (path.includes('/operations/operation-1?')) return json(processOperation());
      if (path.endsWith('/browser-previews')) return json(browserPreview());
      return json(processOperation());
    };
    const controller = new OperationsController({
      transport: new HttpProductTransport({ apiKey: 'key', baseUrl: 'https://cortx.test', request }),
      actor: { principalId: 'principal-a', delegationChain: [] }, runtimeIncarnation: 'runtime-u9', createCommandId: sequence(),
    });
    await controller.startProcess({ projectId: 'project-1', sessionId: 'session-1', command: 'dev', mode: 'foreground' });
    await controller.listOperations({ projectId: 'project-1', sessionId: 'session-1', limit: 20 });
    await controller.readOperation({ projectId: 'project-1', sessionId: 'session-1', operationId: 'operation-1', after: 5, generation: 1 });
    await controller.sendInput({ projectId: 'project-1', sessionId: 'session-1', operationId: 'operation-1', expectedRevision: 2, input: 'q' });
    await controller.cancel({ projectId: 'project-1', sessionId: 'session-1', operationId: 'operation-1', expectedRevision: 3 });
    await controller.createBrowserPreview({ projectId: 'project-1', sessionId: 'session-1', operationId: 'operation-1', url: 'http://localhost:4173/' });
    expect(calls.map((call) => `${call.init.method ?? 'GET'} ${call.path}`)).toEqual([
      'POST /sessions/session-1/processes',
      'GET /sessions/session-1/operations?limit=20',
      'GET /sessions/session-1/operations/operation-1?after=5&generation=1',
      'POST /sessions/session-1/operations/operation-1/input',
      'POST /sessions/session-1/operations/operation-1/cancel',
      'POST /sessions/session-1/browser-previews',
    ]);
    expect(calls[0]?.body).toMatchObject({ commandId: 'command-1', command: 'dev', mode: 'foreground' });
    expect(calls[3]?.body).toMatchObject({ commandId: 'command-2', expectedRevision: 2, input: 'q' });
  });
});

function artifact() {
  return { schemaVersion: 1, artifactId: 'artifact-1', projectId: 'project-1', sessionId: 'session-1', name: 'report.md', mediaType: 'text/markdown', size: 8, revision: 1, state: 'available', createdAt: 1, updatedAt: 1, source: { projectId: 'project-1', sessionId: 'session-1' }, renderer: { kind: 'markdown', trust: 'untrusted', sanitized: true, lineNavigation: true }, trust: 'untrusted' };
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

function sequence() { let value = 0; return () => `command-${++value}`; }

function changes() {
  return {
    schemaVersion: 1, scope: { kind: 'turn', projectId: 'project-1', sessionId: 'session-1', turnId: '7' },
    revision: 'revision-1', generatedAt: 1,
    branch: { head: 'main', ahead: 0, behind: 0, detached: false }, branches: [], commits: [], files: [],
    stats: { files: 0, additions: 0, deletions: 0, staged: 0, unstaged: 0 },
    workspace: { effectiveWorkspace: '/workspace', deniedPaths: ['.cortx'], permissionBoundary: 'workspace-only', gitIsolation: 'restricted-worker' }, trust: 'untrusted',
  };
}

function processOperation() {
  return { schemaVersion: 1, operation: { schemaVersion: 1, operationId: 'operation-1', kind: 'process', revision: 1, state: 'running', owner: { type: 'session', id: 'session-1' }, createdAt: 1, updatedAt: 1, resultArtifacts: [] }, projectId: 'project-1', sessionId: 'session-1', command: { text: 'dev', trust: 'untrusted' }, mode: 'foreground', attempt: 1, target: { kind: 'terminal', label: 'dev' }, workspace: { effectiveWorkspace: '/workspace', deniedPaths: [], permissionBoundary: 'workspace-only', isolation: 'seatbelt' }, output: { generation: 1, earliestSequence: 1, nextSequence: 1, chunks: [], trust: 'untrusted' }, audit: { commandId: 'c', actorId: 'a', principalId: 'principal-a', source: 'http', effects: ['process.spawn'], startedAt: 1 }, controls: { input: true, background: true, cancel: true, retry: false }, notifications: [] };
}
function browserPreview() {
  return { schemaVersion: 1, previewId: 'preview-1', sessionId: 'session-1', operationId: 'operation-1', generation: 1, sourceUrl: 'http://127.0.0.1:4173/', proxyUrl: 'https://preview-1.preview.test/', websocketProxyUrl: 'wss://preview-1.preview.test/', sandbox: { credentialless: true, allowSameOrigin: false, allowTopNavigation: false, allowDownloads: false, trust: 'untrusted' }, createdAt: 1, expiresAt: 2, status: 'ready', frameable: true, externalOpenRequired: false, provenance: { source: 'browser', trust: 'untrusted', url: 'http://127.0.0.1:4173/' } };
}
