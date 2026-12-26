import { describe, expect, test } from 'bun:test';
import type { PortableTransport, PortableTransportResult } from '@cortx-ai/client';
import type { PortableCommandEnvelope, PortableQueryEnvelope } from '@cortx-ai/sdk';
import { WorkbenchController } from '../src/index';

describe('@cortx-ai/client WorkbenchController', () => {
  for (const fail of [false, true]) test(`late file reads cannot replace the selected workspace or its error (${fail ? 'failure' : 'success'})`, async () => {
    const transport = new MemoryWorkbenchTransport();
    const query = transport.query.bind(transport);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    transport.query = async envelope => {
      if (envelope.scopes.some(scope => scope.id === 'old')) { await gate; if (fail) throw new Error('old failure'); }
      return query(envelope);
    };
    const controller = new WorkbenchController({ transport, actor: { principalId: 'a', delegationChain: [] }, runtimeIncarnation: 'r' });
    const old = controller.listFiles({ projectId: 'p', sessionId: 'old' }).catch(() => undefined);
    await controller.listFiles({ projectId: 'p', sessionId: 'new' });
    const before = controller.getSnapshot();
    release(); await old;
    expect(controller.getSnapshot()).toBe(before);
    controller.close();
  });

  test('the last selected preview wins and closing its workspace rejects late publication', async () => {
    const transport = new MemoryWorkbenchTransport();
    const query = transport.query.bind(transport);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    transport.query = async envelope => { if (envelope.input.path === 'old') await gate; return query(envelope); };
    const controller = new WorkbenchController({ transport, actor: { principalId: 'a', delegationChain: [] }, runtimeIncarnation: 'r' });
    const scope = { projectId: 'p', sessionId: 's' };
    const old = controller.previewFile({ ...scope, path: 'old' });
    await controller.previewFile({ ...scope, path: 'new' });
    const before = controller.getSnapshot();
    release(); await old;
    expect(controller.getSnapshot()).toBe(before);
    controller.selectWorkspace(null);
    expect(controller.getSnapshot().preview).toBeNull();
    controller.close();
  });
  test('background attachment operations never replace the visible file projection or its error', async () => {
    const transport = new MemoryWorkbenchTransport();
    const controller = new WorkbenchController({ transport,
      actor: { principalId: 'principal-a', delegationChain: [] }, runtimeIncarnation: 'runtime-1' });
    await controller.listFiles({ projectId: 'project-1', sessionId: 'session-1', path: 'src' });
    const visible = controller.getSnapshot();
    const scope = { projectId: 'project-1', sessionId: 'session-2', path: '.cortx-attachments' };
    await controller.listFiles(scope, { publish: false });
    await controller.createFile({ ...scope, kind: 'directory' }, { publish: false });
    await controller.uploadFile({ ...scope, path: `${scope.path}/file.txt`, mediaType: 'text/plain', contentBase64: 'YQ==' }, { publish: false });
    expect(controller.getSnapshot()).toBe(visible);
    transport.fail = true;
    await expect(controller.listFiles(scope, { publish: false })).rejects.toMatchObject({ code: 'revision_conflict' });
    await expect(controller.createFile({ ...scope, kind: 'directory' }, { publish: false })).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(controller.getSnapshot()).toBe(visible);
    controller.close();
    await expect(controller.listFiles(scope, { publish: false })).rejects.toThrow('closed');
  });

  test('owns immutable Files, Artifacts, Knowledge and Search projections over typed canonical use cases', async () => {
    const transport = new MemoryWorkbenchTransport();
    const controller = new WorkbenchController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'runtime-1',
      createCommandId: sequence('command'),
      createQueryId: sequence('query'),
    });
    const snapshots: unknown[] = [];
    controller.subscribe(() => snapshots.push(controller.getSnapshot()));

    const first = await controller.listFiles({ projectId: 'project-1', sessionId: 'session-1', path: 'src', limit: 2 });
    const old = controller.getSnapshot();
    await controller.listFiles({ projectId: 'project-1', sessionId: 'session-1', path: 'src', cursor: first.nextCursor, limit: 2, append: true });
    expect(old.files?.entries).toHaveLength(2);
    expect(controller.getSnapshot().files?.entries).toHaveLength(3);
    expect(Object.isFrozen(controller.getSnapshot())).toBe(true);

    await controller.previewFile({ projectId: 'project-1', sessionId: 'session-1', path: 'src/a.ts' });
    const created = await controller.createFile({ projectId: 'project-1', sessionId: 'session-1', path: 'src/new.ts', kind: 'file', content: 'new' });
    await controller.renameFile({ projectId: 'project-1', sessionId: 'session-1', path: created.entry!.path, name: 'next.ts', expectedRevision: created.entry!.revision });
    await controller.moveFile({ projectId: 'project-1', sessionId: 'session-1', path: 'src/next.ts', destination: 'lib/next.ts', expectedRevision: '2' });
    await controller.uploadFile({ projectId: 'project-1', sessionId: 'session-1', path: 'assets/x.bin', mediaType: 'application/octet-stream', contentBase64: 'AAEC' });
    await controller.downloadFile({ projectId: 'project-1', sessionId: 'session-1', path: 'assets/x.bin' });
    await controller.trashFile({ projectId: 'project-1', sessionId: 'session-1', path: 'lib/next.ts', expectedRevision: '3' });
    await controller.listArtifacts({ sessionId: 'session-1' });
    await controller.createArtifact({ projectId: 'project-1', sessionId: 'session-1', name: 'report.md', mediaType: 'text/markdown', contentBase64: 'IyBSZXBvcnQ=', source: { projectId: 'project-1', sessionId: 'session-1' } });
    await controller.previewArtifact('artifact-1');
    await controller.readKnowledge({ projectId: 'project-1', sessionId: 'session-1' });
    await controller.search({ query: 'needle', projectId: 'project-1', scopes: ['messages', 'files'], limit: 20 });

    expect(transport.envelopes.map((envelope) => envelope.useCaseId)).toEqual([
      'uc.workspace.list', 'uc.workspace.list', 'uc.workspace.preview',
      'uc.workspace.create', 'uc.workspace.rename', 'uc.workspace.move', 'uc.workspace.upload',
      'uc.workspace.download', 'uc.workspace.trash', 'uc.artifact.list', 'uc.artifact.create',
      'uc.artifact.preview', 'uc.knowledge.read', 'uc.search.scoped',
    ]);
    for (const envelope of transport.envelopes.filter((candidate): candidate is PortableCommandEnvelope => candidate.kind === 'command')) {
      expect(envelope.expected).toEqual({ kind: 'runtime-incarnation', value: 'runtime-1' });
    }
    expect(transport.envelopes.find((envelope) => envelope.useCaseId === 'uc.workspace.rename')).toMatchObject({
      expected: { kind: 'runtime-incarnation', value: 'runtime-1' },
      input: { expectedRevision: created.entry!.revision },
    });
    expect(controller.getSnapshot()).toMatchObject({
      phase: 'ready',
      preview: { path: 'src/a.ts', renderer: { kind: 'text' } },
      artifacts: [{ artifactId: 'artifact-1' }],
      artifactPreview: { artifact: { artifactId: 'artifact-1' } },
      knowledge: { projectId: 'project-1' },
      search: { query: 'needle', results: [{ kind: 'message' }] },
      error: null,
    });
    expect(snapshots.length).toBeGreaterThan(10);
  });

  test('preserves the last safe projection and exposes retryable typed errors', async () => {
    const transport = new MemoryWorkbenchTransport();
    const controller = new WorkbenchController({
      transport,
      actor: { principalId: 'principal-a', delegationChain: [] },
      runtimeIncarnation: 'runtime-1',
    });
    await controller.listFiles({ projectId: 'project-1', sessionId: 'session-1', path: '' });
    const safe = controller.getSnapshot().files;
    transport.fail = true;
    await expect(controller.trashFile({ projectId: 'project-1', sessionId: 'session-1', path: 'a.txt', expectedRevision: 'old' }))
      .rejects.toMatchObject({ code: 'revision_conflict', retryable: true });
    expect(controller.getSnapshot()).toMatchObject({ phase: 'failed', files: safe, error: { code: 'revision_conflict', retryable: true } });
  });
});

class MemoryWorkbenchTransport implements PortableTransport {
  readonly envelopes: Array<PortableQueryEnvelope | PortableCommandEnvelope> = [];
  fail = false;

  async query<TOutput>(envelope: PortableQueryEnvelope): Promise<PortableTransportResult<TOutput>> {
    this.envelopes.push(structuredClone(envelope));
    if (this.fail) return failure() as PortableTransportResult<TOutput>;
    const output = envelope.useCaseId === 'uc.workspace.list'
      ? { schemaVersion: 1, path: 'src', entries: envelope.input.cursor ? [entry('src/c.ts', '3')] : [entry('src/a.ts', '1'), entry('src/b.ts', '2')], ...(envelope.input.cursor ? {} : { nextCursor: '2' }) }
      : envelope.useCaseId === 'uc.workspace.preview'
        ? { schemaVersion: 1, path: envelope.input.path, mediaType: 'text/plain', size: 3, renderer: { kind: 'text', trust: 'untrusted', lineNavigation: true }, content: 'abc', lineCount: 1, truncated: false, source: { projectId: 'project-1', sessionId: 'session-1' } }
        : envelope.useCaseId === 'uc.workspace.download'
          ? { path: envelope.input.path, mediaType: 'application/octet-stream', contentBase64: 'AAEC', size: 3, trust: 'untrusted' }
          : envelope.useCaseId === 'uc.artifact.list'
            ? { artifacts: [artifact()] }
            : envelope.useCaseId === 'uc.artifact.preview'
              ? { artifact: artifact(), csp: "default-src 'none'", sandbox: { credentialless: true, allowScripts: false, allowSameOrigin: false } }
              : envelope.useCaseId === 'uc.knowledge.read'
                ? { schemaVersion: 1, projectId: 'project-1', generatedAt: 1, sections: [] }
                : { schemaVersion: 1, query: 'needle', results: [{ schemaVersion: 1, id: 'message-1', kind: 'message', title: 'Session', snippet: 'needle', anchor: { kind: 'session-activity', projectId: 'project-1', sessionId: 'session-1', sequence: 1, archived: true }, trust: 'untrusted' }] };
    return { ok: true, value: output as TOutput };
  }

  async command<TOutput>(envelope: PortableCommandEnvelope): Promise<PortableTransportResult<TOutput>> {
    this.envelopes.push(structuredClone(envelope));
    if (this.fail) return failure() as PortableTransportResult<TOutput>;
    const output = envelope.useCaseId === 'uc.artifact.create'
      ? { artifact: artifact(), resource: { type: 'artifact', id: 'artifact-1' } }
      : { schemaVersion: 1, action: action(envelope.useCaseId), entry: entry(String(envelope.input.destination ?? envelope.input.path ?? 'src/new.ts'), String(this.envelopes.length)), resource: { type: 'workspace-file', id: String(envelope.input.path ?? 'src/new.ts') } };
    return { ok: true, value: output as TOutput };
  }

  subscribe() { return { close() {}, done: Promise.resolve() }; }
}

function entry(path: string, revision: string) {
  return { schemaVersion: 1, name: path.split('/').at(-1)!, path, kind: 'file', size: 3, revision, mediaType: 'text/plain', source: { projectId: 'project-1', sessionId: 'session-1' }, trust: 'untrusted' };
}

function artifact() {
  return { schemaVersion: 1, artifactId: 'artifact-1', projectId: 'project-1', sessionId: 'session-1', name: 'report.md', mediaType: 'text/markdown', size: 8, revision: 1, state: 'available', createdAt: 1, updatedAt: 1, source: { projectId: 'project-1', sessionId: 'session-1' }, renderer: { kind: 'markdown', trust: 'untrusted', sanitized: true, lineNavigation: true }, trust: 'untrusted' };
}

function action(useCaseId: string) {
  return ({ 'uc.workspace.create': 'created', 'uc.workspace.rename': 'renamed', 'uc.workspace.move': 'moved', 'uc.workspace.upload': 'uploaded', 'uc.workspace.trash': 'trashed' } as Record<string, string>)[useCaseId];
}

function failure() {
  return { ok: false as const, error: { kind: 'error' as const, protocolVersion: 1 as const, code: 'revision_conflict', message: 'refresh selection', retryable: true } };
}

function sequence(prefix: string) {
  let value = 0;
  return () => `${prefix}-${++value}`;
}
