import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  PortableActorEnvelope,
  PortableCommandEnvelope,
  PortableQueryEnvelope,
  RuntimeAgentEventEnvelope,
  WorkspaceCapabilityProvider,
  WorkspaceProviderAdvertisement,
} from '@cortx-ai/sdk';
import {
  ACTION_CAPABILITIES,
  CortxHostScope,
  MemoryArtifactRepository,
  MemoryProductDomainRepository,
  ProductDomainService,
  WORKBENCH_COMMAND_DESCRIPTORS,
  WorkbenchAgentAdapter,
  WorkbenchDomainService,
  WorkspaceCapabilityRuntime,
  createActor,
  createWorkspaceBoundary,
} from '../src/index';

const MAX_WORKSPACE_PREVIEW_BYTES = 256 * 1024;
const MAX_WORKSPACE_TRANSFER_BYTES = 16 * 1024 * 1024;

const owner = createActor({
  actorId: 'human-owner',
  kind: 'human',
  principalId: 'principal-owner',
  authenticated: true,
  capabilities: ['workspace.read', 'workspace.write'],
});
const stranger = createActor({
  actorId: 'human-stranger',
  kind: 'human',
  principalId: 'principal-stranger',
  authenticated: true,
  capabilities: ['workspace.read', 'workspace.write'],
});
const standardAgent = createActor({
  actorId: 'agent-standard',
  kind: 'agent',
  principalId: 'principal-owner',
  authenticated: true,
  capabilities: [ACTION_CAPABILITIES.workspaceRead, ACTION_CAPABILITIES.workspaceWrite],
});
const fullAccessAgent = createActor({
  actorId: 'agent-full-access',
  kind: 'agent',
  principalId: 'principal-owner',
  authenticated: true,
  capabilities: [ACTION_CAPABILITIES.workspaceRead, ACTION_CAPABILITIES.workspaceWrite],
  executionProfile: 'full-access',
});
const readlessOwner = createActor({
  actorId: 'human-readless',
  kind: 'human',
  principalId: 'principal-owner',
  authenticated: true,
  capabilities: [ACTION_CAPABILITIES.workspaceWrite],
});
const writelessOwner = createActor({
  actorId: 'human-writeless',
  kind: 'human',
  principalId: 'principal-owner',
  authenticated: true,
  capabilities: [ACTION_CAPABILITIES.workspaceRead],
});

describe('U7 Workbench canonical use cases', () => {
  let root: string;
  let workspace: string;
  let scope: CortxHostScope;
  let products: ProductDomainService;
  let provider: MemoryWorkspaceProvider;
  let service: WorkbenchDomainService;
  let projectId: string;
  let sessionId: string;
  let workspaceResolutions: number;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cortx-workbench-domain-'));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    products = new ProductDomainService(new MemoryProductDomainRepository(), {
      allowedWorkspaceRoots: [root],
      createId: sequenceIds(),
      now: sequenceClock(),
    });
    const project = await products.createProject({
      actor: owner,
      commandId: 'create-project',
      profileId: 'profile-1',
      runtimeDomainId: 'runtime-domain-1',
      workspacePath: workspace,
      title: 'Cortx',
    });
    const session = await products.registerSession({
      actor: owner,
      commandId: 'create-session',
      projectId: project.projectId,
      expectedProjectRevision: project.revision,
      session: {
        sessionId: 'session-1',
        ownerPrincipalId: owner.principalId,
        profileId: project.profileId,
        workingDirectory: workspace,
      },
      title: 'Archived needle session',
    });
    await products.archiveSession({
      actor: owner,
      commandId: 'archive-session',
      sessionId: session.sessionId,
      expectedRevision: session.revision,
    });
    projectId = project.projectId;
    sessionId = session.sessionId;

    provider = new MemoryWorkspaceProvider({
      'README.md': '# Cortx\nRepository summary phrase.',
      'AGENTS.md': 'Follow project instructions.',
      '.env.example': 'CORTX_PORT=3000',
      'package.json': JSON.stringify({ scripts: { test: 'bun test', lint: 'bun run lint' } }),
      'docs/wiki.md': '# Wiki\nGenerated wiki phrase.',
      'src/a.ts': 'export const alpha = 1;\nfile needle phrase\n',
      'data/config.json': '{"enabled":true}',
      'assets/pixel.png': 'iVBORw0KGgo=',
      'bin/data.bin': 'AAEC',
    });
    scope = new CortxHostScope('workbench-test', 'application');
    const runtime = new WorkspaceCapabilityRuntime({ openProvider: async () => provider });
    const boundary = await createWorkspaceBoundary({ root: workspace });
    await runtime.open(boundary, scope);
    const events: RuntimeAgentEventEnvelope[] = [
      envelope(1, { type: 'user_message', message: 'message needle' }),
      envelope(2, { type: 'tool_result', toolCallId: 'tool-1', result: 'tool needle', isError: false }),
    ];
    workspaceResolutions = 0;
    service = new WorkbenchDomainService({
      products,
      artifacts: new MemoryArtifactRepository(),
      now: sequenceClock(),
      createId: sequenceArtifactIds(),
      resolveWorkspace: async ({ project, actor, commandId, source }) => {
        workspaceResolutions += 1;
        return {
          capabilities: runtime,
          context: {
            commandId,
            actor,
            boundary,
            provenance: { source, trust: 'untrusted' },
          },
        };
      },
      readSessionEvents: async (session) => session.sessionId === sessionId ? events : [],
    });
  });

  afterEach(async () => {
    await service.close();
    await scope.close();
    await rm(root, { recursive: true, force: true });
  });

  test('loads a large directory incrementally and preserves a stable selected entry revision through refresh', async () => {
    for (let index = 0; index < 205; index++) provider.set(`large/file-${String(index).padStart(3, '0')}.txt`, `value ${index}`);

    const first = await service.executeQuery(query('uc.workspace.list', owner, [projectScope(), sessionScope()], {
      path: 'large', limit: 50,
    }), owner);
    expect(first.entries).toHaveLength(50);
    expect(first.nextCursor).toBe('50');
    const selected = first.entries[12]!;

    const second = await service.executeQuery(query('uc.workspace.list', owner, [projectScope(), sessionScope()], {
      path: 'large', cursor: first.nextCursor, limit: 50,
    }), owner);
    expect(second.entries).toHaveLength(50);
    expect(provider.listRequests).toEqual([
      { path: 'large', cursor: undefined, limit: 50 },
      { path: 'large', cursor: '50', limit: 50 },
    ]);

    const refreshed = await service.executeQuery(query('uc.workspace.list', owner, [projectScope(), sessionScope()], {
      path: 'large', limit: 50, selectedPath: selected.path,
    }), owner);
    expect(refreshed.selection).toEqual({ path: selected.path, revision: selected.revision, state: 'preserved' });
  });

  test('returns safe renderer descriptors for text, Markdown, structured, image and binary previews', async () => {
    const text = await preview('src/a.ts');
    const markdown = await preview('README.md');
    const structured = await preview('data/config.json');
    const image = await preview('assets/pixel.png');
    const binary = await preview('bin/data.bin');

    expect(text).toMatchObject({ renderer: { kind: 'text', trust: 'untrusted' }, lineCount: 3 });
    expect(markdown).toMatchObject({ renderer: { kind: 'markdown', sanitized: true, trust: 'untrusted' } });
    expect(structured).toMatchObject({ renderer: { kind: 'structured', sanitized: true }, content: { enabled: true } });
    expect(image).toMatchObject({ renderer: { kind: 'image', sandbox: 'credentialless' }, mediaType: 'image/png' });
    expect(binary).toMatchObject({ renderer: { kind: 'binary' }, size: 3 });
    expect('content' in binary).toBe(false);
    expect(JSON.stringify([text, markdown, structured, image, binary])).not.toContain('principal-owner');
  });

  test('bounds text and media previews by bytes and propagates provider truncation', async () => {
    provider.set('large.txt', 'x'.repeat(MAX_WORKSPACE_PREVIEW_BYTES + 17));
    provider.set(
      'assets/large.png',
      Buffer.alloc(MAX_WORKSPACE_PREVIEW_BYTES + 1, 1).toString('base64'),
      'image/png',
    );

    const text = await preview('large.txt');
    expect(Buffer.byteLength(text.content)).toBe(MAX_WORKSPACE_PREVIEW_BYTES);
    expect(text).toMatchObject({ size: MAX_WORKSPACE_PREVIEW_BYTES + 17, truncated: true });
    expect(provider.readTextRequests.at(-1)).toEqual({ path: 'large.txt', maxBytes: MAX_WORKSPACE_PREVIEW_BYTES });

    const image = await preview('assets/large.png');
    expect(image).toMatchObject({ size: MAX_WORKSPACE_PREVIEW_BYTES + 1, truncated: true });
    expect(image.contentBase64).toBeUndefined();
    expect(provider.readArtifactRequests.at(-1)).toEqual({
      path: 'assets/large.png',
      maxBytes: MAX_WORKSPACE_PREVIEW_BYTES,
    });
  });

  test('shares revisioned create, rename, move, upload, download and trash behavior across Web and Agent adapters', async () => {
    const webCreate = await service.executeCommand(command('uc.workspace.create', owner, [projectScope(), sessionScope()], {
      path: 'notes/todo.md', kind: 'file', content: '# Todo',
    }, 'create-file'), owner);
    const agent = new WorkbenchAgentAdapter(service, fullAccessAgent);
    const agentCreate = await agent.executeCommand(command('uc.workspace.create', fullAccessAgent, [projectScope(), sessionScope()], {
      path: 'notes/from-agent.txt', kind: 'file', content: 'agent',
    }, 'agent-create'));
    expect(agentCreate.action).toBe(webCreate.action);
    expect(agentCreate.resource.type).toBe('workspace-file');

    const renamed = await service.executeCommand(command('uc.workspace.rename', owner, [projectScope(), sessionScope()], {
      path: 'notes/todo.md', name: 'done.md', expectedRevision: webCreate.entry.revision,
    }, 'rename-file'), owner);
    const moved = await service.executeCommand(command('uc.workspace.move', owner, [projectScope(), sessionScope()], {
      path: renamed.entry.path, destination: 'archive/done.md', expectedRevision: renamed.entry.revision,
    }, 'move-file'), owner);
    const uploaded = await service.executeCommand(command('uc.workspace.upload', owner, [projectScope(), sessionScope()], {
      path: 'assets/new.bin', mediaType: 'application/octet-stream', contentBase64: 'AAEC',
    }, 'upload-file'), owner);
    const downloaded = await service.executeQuery(query('uc.workspace.download', owner, [projectScope(), sessionScope()], {
      path: uploaded.entry.path,
    }), owner);
    expect(downloaded).toMatchObject({ mediaType: 'application/octet-stream', contentBase64: 'AAEC' });

    await expect(service.executeCommand(command('uc.workspace.trash', owner, [projectScope(), sessionScope()], {
      path: moved.entry.path, expectedRevision: 'stale',
    }, 'trash-stale'), owner)).rejects.toMatchObject({ code: 'revision_conflict', retryable: true });
    const trashed = await service.executeCommand(command('uc.workspace.trash', owner, [projectScope(), sessionScope()], {
      path: moved.entry.path, expectedRevision: moved.entry.revision,
    }, 'trash-file'), owner);
    expect(trashed).toMatchObject({ action: 'trashed', recovery: { action: 'restore-from-trash' } });
  });

  test('classifies every Workbench write as a Session-scoped proposal with a Runtime fence', () => {
    expect(Object.keys(WORKBENCH_COMMAND_DESCRIPTORS).sort()).toEqual([
      'uc.artifact.create',
      'uc.workspace.create',
      'uc.workspace.move',
      'uc.workspace.rename',
      'uc.workspace.save',
      'uc.workspace.trash',
      'uc.workspace.upload',
    ]);
    for (const descriptor of Object.values(WORKBENCH_COMMAND_DESCRIPTORS)) {
      expect(descriptor).toMatchObject({
        applicableScopes: [
          { kind: 'project', presence: 'required', revision: 'none' },
          { kind: 'session', presence: 'required', revision: 'none' },
        ],
        versionFence: { kind: 'runtime-incarnation' },
        agentClass: 'proposal',
        effects: [{ kind: 'workspace.write' }],
        approvalPolicy: 'authenticated-human',
        unattendedEligibility: 'attention-required',
        requiredCapabilities: [ACTION_CAPABILITIES.workspaceWrite],
      });
    }
    for (const useCaseId of [
      'uc.workspace.create', 'uc.workspace.rename', 'uc.workspace.move', 'uc.workspace.trash', 'uc.workspace.upload',
    ] as const) {
      expect(WORKBENCH_COMMAND_DESCRIPTORS[useCaseId].egress).toEqual({
        destinations: [{ kind: 'workspace', value: 'session-workspace' }],
        dataClasses: ['workspace.content'],
      });
    }
    expect(WORKBENCH_COMMAND_DESCRIPTORS['uc.workspace.create'].commandClass).toBe('create');
    expect(WORKBENCH_COMMAND_DESCRIPTORS['uc.artifact.create']).toMatchObject({
      commandClass: 'create',
      egress: { destinations: [], dataClasses: [] },
    });
    for (const useCaseId of [
      'uc.workspace.rename', 'uc.workspace.move', 'uc.workspace.trash', 'uc.workspace.upload',
    ] as const) {
      expect(WORKBENCH_COMMAND_DESCRIPTORS[useCaseId].commandClass).toBe('mutation');
    }
  });

  test('saves complete text bytes with a required revision through the existing artifact writer', async () => {
    const content = '{ "enabled": false }\r\n';
    let written: unknown;
    provider.writeArtifact = async request => {
      written = request;
      return { bytesWritten: Buffer.byteLength(content), revision: 'new', provenance: provenance('artifact') };
    };
    const result = await service.executeCommand(command('uc.workspace.save', owner, [projectScope(), sessionScope()], {
      path: 'data/config.json', expectedRevision: 'old', content,
    }, 'save-json'), owner);
    expect(written).toMatchObject({ path: 'data/config.json', expectedRevision: 'old', mediaType: 'application/json', contentBase64: Buffer.from(content).toString('base64') });
    expect(result).toMatchObject({ action: 'saved', entry: { revision: 'new', size: Buffer.byteLength(content) } });
    expect(provider.writeRequests).toEqual([]);
  });

  test('rejects missing revision, binary text and oversized saves before allocating workspace', async () => {
    for (const input of [
      { path: 'data/config.json', content: 'x' },
      { path: 'data/config.json', expectedRevision: '1', content: 'a\u0000b' },
      { path: 'data/config.json', expectedRevision: '1', content: 'x'.repeat(MAX_WORKSPACE_TRANSFER_BYTES + 1) },
    ]) {
      await expect(service.executeCommand(command('uc.workspace.save', owner, [projectScope(), sessionScope()], input, crypto.randomUUID()), owner))
        .rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect(workspaceResolutions).toBe(0);
  });

  test('maps only validated save failures and never exposes arbitrary provider details', async () => {
    const save = () => service.executeCommand(command('uc.workspace.save', owner, [projectScope(), sessionScope()], {
      path: 'data/config.json', expectedRevision: 'old', content: 'new',
    }, crypto.randomUUID()), owner);
    provider.writeArtifact = async () => { throw Object.assign(new Error('private provider message'), {
      code: 'revision_conflict', details: { path: 'data/config.json', expectedRevision: 'old', currentRevision: 'new', secret: 'not-public' },
    }); };
    await expect(save()).rejects.toMatchObject({ code: 'revision_conflict', details: { path: 'data/config.json', expectedRevision: 'old', currentRevision: 'new' } });
    try { await save(); } catch (error: any) { expect(JSON.stringify(error)).not.toContain('not-public'); expect(error.message).not.toContain('private provider'); }
    provider.writeArtifact = async () => { throw Object.assign(new Error('private'), { code: 'workspace_save_committed_unconfirmed', details: { committed: true, secret: 'hidden' } }); };
    await expect(save()).rejects.toMatchObject({ code: 'workspace_save_committed_unconfirmed', retryable: false, details: { committed: true } });
    const unknown = Object.assign(new Error('unknown'), { code: 'revision_conflict', details: { secret: 'hidden' } });
    provider.writeArtifact = async () => { throw unknown; };
    await expect(save()).rejects.toMatchObject({ code: 'workspace_provider_error', retryable: false });
    try { await save(); } catch (error: any) { expect(error.message).not.toContain('unknown'); expect(JSON.stringify(error)).not.toContain('hidden'); }
    provider.readArtifact = async () => { throw new Error('private read failure'); };
    await expect(save()).rejects.toMatchObject({ code: 'workspace_provider_error', message: 'Workspace text could not be read for editing.' });
    await expect(service.executeQuery(query('uc.workspace.download', owner, [projectScope(), sessionScope()], { path: 'data/config.json' }), owner))
      .rejects.toMatchObject({ code: 'workspace_provider_error', message: 'Workspace file could not be read.' });
  });

  test('requires read capability and rejects standard Agent or ungranted writes before workspace allocation', async () => {
    await expect(service.executeQuery(query('uc.workspace.list', readlessOwner, [projectScope(), sessionScope()], {
      path: '',
    }), readlessOwner)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(workspaceResolutions).toBe(0);
    expect(provider.listRequests).toEqual([]);

    const agent = new WorkbenchAgentAdapter(service, standardAgent);
    await expect(agent.executeCommand(command('uc.workspace.create', standardAgent, [projectScope(), sessionScope()], {
      path: 'denied-agent.txt', kind: 'file', content: 'denied',
    }, 'agent-proposal'))).rejects.toMatchObject({ code: 'action_proposal_required' });
    expect(workspaceResolutions).toBe(0);
    expect(provider.writeRequests).toEqual([]);
    expect(provider.files.has('denied-agent.txt')).toBe(false);

    await expect(service.executeCommand(command('uc.workspace.create', writelessOwner, [projectScope(), sessionScope()], {
      path: 'denied-human.txt', kind: 'file', content: 'denied',
    }, 'missing-write'), writelessOwner)).rejects.toMatchObject({
      code: 'action_admission_denied',
      details: { decision: 'denied', admissionCode: 'capability_missing' },
    });
    expect(workspaceResolutions).toBe(0);
    expect(provider.writeRequests).toEqual([]);
    expect(provider.files.has('denied-human.txt')).toBe(false);
  });

  test('rejects malformed workspace upload base64 before workspace or provider allocation', async () => {
    await expect(service.executeCommand(command('uc.workspace.upload', owner, [projectScope(), sessionScope()], {
      path: 'malformed.txt', mediaType: 'text/plain', contentBase64: 'YWJj=',
    }, 'malformed-upload'), owner)).rejects.toMatchObject({ code: 'invalid_request' });

    expect(workspaceResolutions).toBe(0);
    expect(provider.writeRequests).toEqual([]);
    expect(provider.artifactWriteRequests).toEqual([]);
    expect(provider.files.has('malformed.txt')).toBe(false);
  });

  test('rejects oversized workspace uploads before workspace or provider allocation', async () => {
    const oversizedBase64 = 'AAAA'.repeat(Math.floor(MAX_WORKSPACE_TRANSFER_BYTES / 3) + 1);
    await expect(service.executeCommand(command('uc.workspace.upload', owner, [projectScope(), sessionScope()], {
      path: 'oversized.bin', mediaType: 'application/octet-stream', contentBase64: oversizedBase64,
    }, 'oversized-upload'), owner)).rejects.toMatchObject({ code: 'invalid_request' });

    expect(workspaceResolutions).toBe(0);
    expect(provider.writeRequests).toEqual([]);
    expect(provider.artifactWriteRequests).toEqual([]);
    expect(provider.files.has('oversized.bin')).toBe(false);
  });

  test('bounds workspace downloads and rejects oversized files without reading their content', async () => {
    const downloaded = await service.executeQuery(query('uc.workspace.download', owner, [projectScope(), sessionScope()], {
      path: 'bin/data.bin',
    }), owner);
    expect(downloaded.contentBase64).toBe('AAEC');
    expect(provider.readArtifactRequests.at(-1)).toEqual({
      path: 'bin/data.bin',
      maxBytes: MAX_WORKSPACE_TRANSFER_BYTES,
    });

    provider.set(
      'oversized-download.bin',
      Buffer.alloc(MAX_WORKSPACE_TRANSFER_BYTES + 1, 1).toString('base64'),
      'application/octet-stream',
    );
    const callsBeforeOversized = provider.readArtifactRequests.length;
    await expect(service.executeQuery(query('uc.workspace.download', owner, [projectScope(), sessionScope()], {
      path: 'oversized-download.bin',
    }), owner)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(provider.readArtifactRequests).toHaveLength(callsBeforeOversized);
  });

  test('catalogs bounded Artifacts with source provenance and credentialless strict-CSP previews', async () => {
    const created = await service.executeCommand(command('uc.artifact.create', owner, [projectScope(), sessionScope()], {
      name: 'report.html',
      mediaType: 'text/html',
      contentBase64: btoa('<script>bad()</script><h1>Report</h1>'),
      source: { projectId, sessionId, turnId: 'turn-3', producingActionId: 'tool-7' },
    }, 'artifact-create'), owner);
    expect(created.artifact).toMatchObject({
      sessionId,
      source: { turnId: 'turn-3', producingActionId: 'tool-7' },
      renderer: { kind: 'active', sandbox: 'credentialless', sanitized: true },
    });

    const preview = await service.executeQuery(query('uc.artifact.preview', owner, [artifactScope(created.artifact.artifactId)], {}), owner);
    expect(preview).toMatchObject({
      csp: "default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; sandbox",
      sandbox: { credentialless: true, allowScripts: false, allowSameOrigin: false },
    });
    expect(preview.content).not.toContain('<script>');
    const catalog = await service.executeQuery(query('uc.artifact.list', owner, [sessionScope()], {}), owner);
    expect(catalog.artifacts).toEqual([created.artifact]);

    const large = await service.captureLargeOutput({
      actor: owner,
      commandId: 'large-output',
      projectId,
      sessionId,
      name: 'tool-output.txt',
      content: 'x'.repeat(80_000),
      source: { projectId, sessionId, producingActionId: 'tool-large' },
    });
    expect(large.inline).toBeUndefined();
    expect(large.artifactRef).toMatchObject({ type: 'artifact' });
    expect(large.truncated).toBe(false);
  });

  test('builds searchable Project Knowledge without reading secret-bearing environment files', async () => {
    provider.set('.env', 'SECRET=do-not-read');
    const knowledge = await service.executeQuery(query('uc.knowledge.read', owner, [projectScope(), sessionScope()], {}), owner);
    expect(knowledge.sections.map((section: { kind: string }) => section.kind)).toEqual([
      'instructions', 'repository-summary', 'environment', 'common-commands', 'wiki',
    ]);
    expect(JSON.stringify(knowledge)).toContain('Follow project instructions');
    expect(JSON.stringify(knowledge)).toContain('bun test');
    expect(JSON.stringify(knowledge)).toContain('Generated wiki phrase');
    expect(JSON.stringify(knowledge)).not.toContain('do-not-read');
    expect(provider.readRequests).not.toContain('.env');
  });

  test('opens archived Session message, tool, file, Artifact and knowledge anchors without principal/profile leakage', async () => {
    const artifact = await service.executeCommand(command('uc.artifact.create', owner, [projectScope(), sessionScope()], {
      name: 'needle.txt', mediaType: 'text/plain', contentBase64: btoa('artifact needle'),
      source: { projectId, sessionId, producingActionId: 'tool-artifact' },
    }, 'search-artifact'), owner);
    const result = await service.executeQuery(query('uc.search.scoped', owner, [], {
      query: 'needle', scopes: ['sessions', 'messages', 'tool-results', 'files', 'artifacts', 'knowledge'], limit: 50,
    }), owner);
    const kinds = new Set(result.results.map((item: { kind: string }) => item.kind));
    expect(kinds).toEqual(new Set(['session', 'message', 'tool-result', 'file', 'artifact']));
    expect(result.results.find((item: { kind: string }) => item.kind === 'message')).toMatchObject({
      anchor: { kind: 'session-activity', sessionId, sequence: 1, archived: true },
    });
    expect(result.results.find((item: { kind: string }) => item.kind === 'artifact')).toMatchObject({
      anchor: { kind: 'artifact', artifactId: artifact.artifact.artifactId, sessionId },
    });
    expect(JSON.stringify(result)).not.toContain('principal-owner');
    expect(JSON.stringify(result)).not.toContain('profile-1');

    const denied = await service.executeQuery(query('uc.search.scoped', stranger, [], { query: 'needle', limit: 50 }), stranger);
    expect(denied.results).toEqual([]);
  });

  function projectScope() { return { type: 'project', id: projectId }; }
  function sessionScope() { return { type: 'session', id: sessionId }; }
  function artifactScope(artifactId: string) { return { type: 'artifact', id: artifactId }; }
  function preview(path: string) {
    return service.executeQuery(query('uc.workspace.preview', owner, [projectScope(), sessionScope()], { path }), owner);
  }
});

class MemoryWorkspaceProvider implements WorkspaceCapabilityProvider {
  readonly files = new Map<string, { content: string; mediaType: string; revision: number }>();
  readonly listRequests: Array<{ path: string; cursor?: string; limit?: number }> = [];
  readonly readRequests: string[] = [];
  readonly readTextRequests: Array<{ path: string; maxBytes?: number }> = [];
  readonly readArtifactRequests: Array<{ path: string; maxBytes?: number }> = [];
  readonly writeRequests: string[] = [];
  readonly artifactWriteRequests: string[] = [];

  constructor(files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) this.set(path, content);
  }

  set(path: string, content: string, mediaType = mediaTypeFor(path)) {
    const current = this.files.get(path);
    this.files.set(path, { content, mediaType, revision: (current?.revision ?? 0) + 1 });
  }

  async handshake(): Promise<WorkspaceProviderAdvertisement> {
    return {
      providerId: 'memory-workspace', providerVersion: '1.0.0', protocolVersion: 2, compatibleSince: 1,
      capabilities: ['files', 'browser-preview', 'artifact'].map((id) => ({ id: id as never, version: 1 })),
      platform: { platform: 'darwin', architecture: 'arm64', isolation: 'seatbelt', available: true },
      health: { state: 'healthy' },
    };
  }

  async listDirectory(request: Parameters<WorkspaceCapabilityProvider['listDirectory']>[0]) {
    this.listRequests.push({ path: request.path, cursor: request.cursor, limit: request.limit });
    const prefix = request.path ? `${request.path.replace(/\/$/, '')}/` : '';
    const byName = new Map<string, { name: string; path: string; kind: 'file' | 'directory'; size?: number; revision?: string; mediaType?: string }>();
    for (const [path, file] of this.files) {
      if (!path.startsWith(prefix)) continue;
      const relative = path.slice(prefix.length);
      const [name, ...rest] = relative.split('/');
      if (!name) continue;
      const entryPath = `${prefix}${name}`;
      byName.set(name, rest.length
        ? { name, path: entryPath, kind: 'directory', revision: directoryRevision(entryPath, this.files) }
        : { name, path: entryPath, kind: 'file', size: decode(file).byteLength, revision: String(file.revision), mediaType: file.mediaType });
    }
    const entries = [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
    const offset = Number(request.cursor ?? 0);
    const limit = request.limit ?? 100;
    return {
      entries: entries.slice(offset, offset + limit),
      ...(offset + limit < entries.length ? { nextCursor: String(offset + limit) } : {}),
      provenance: provenance('workspace-file'),
    };
  }

  async readText(request: Parameters<WorkspaceCapabilityProvider['readText']>[0]) {
    this.readRequests.push(request.path);
    const maxBytes = request.maxBytes;
    this.readTextRequests.push({ path: request.path, maxBytes });
    const file = requiredFile(this.files, request.path);
    const bytes = decode(file);
    const content = bytes.subarray(0, maxBytes ?? bytes.byteLength).toString('utf8');
    return {
      content,
      size: bytes.byteLength,
      truncated: maxBytes !== undefined && bytes.byteLength > maxBytes,
      revision: String(file.revision),
      mediaType: file.mediaType,
      provenance: provenance('workspace-file'),
    };
  }

  async writeText(request: Parameters<WorkspaceCapabilityProvider['writeText']>[0]) {
    this.writeRequests.push(request.path);
    this.set(request.path, request.content, mediaTypeFor(request.path));
    const file = requiredFile(this.files, request.path);
    return { bytesWritten: Buffer.byteLength(request.content), revision: String(file.revision), provenance: provenance('workspace-file') };
  }

  async replaceText() { return { replacements: 1, provenance: provenance('workspace-file') }; }

  async search(request: Parameters<WorkspaceCapabilityProvider['search']>[0]) {
    const matches = [...this.files.entries()].flatMap(([path, file]) => {
      if (request.path && !path.startsWith(request.path)) return [];
      const lines = file.content.split('\n');
      return lines.flatMap((text, index) => text.toLowerCase().includes(request.pattern.toLowerCase())
        ? [{ path, line: index + 1, text }]
        : []);
    }).slice(0, request.limit ?? 100);
    return { matches, provenance: provenance('workspace-file') };
  }

  async gitStatus() { return { entries: [], provenance: provenance('git') }; }
  async runTerminal() { return { success: true, provenance: provenance('terminal') }; }
  async describePreview(request: Parameters<WorkspaceCapabilityProvider['describePreview']>[0]) {
    return { url: request.url, provenance: provenance('browser') };
  }
  async readArtifact(request: Parameters<WorkspaceCapabilityProvider['readArtifact']>[0]) {
    const file = requiredFile(this.files, request.path);
    const maxBytes = request.maxBytes;
    this.readArtifactRequests.push({ path: request.path, maxBytes });
    const bytes = decode(file);
    const content = bytes.subarray(0, maxBytes ?? bytes.byteLength);
    return {
      content: content.toString('base64'),
      encoding: 'base64' as const,
      mediaType: file.mediaType,
      size: bytes.byteLength,
      truncated: maxBytes !== undefined && bytes.byteLength > maxBytes,
      revision: String(file.revision),
      provenance: provenance('artifact'),
    };
  }
  async inspectPath(request: { path: string }) {
    const file = requiredFile(this.files, request.path);
    return { path: request.path, kind: 'file' as const, size: decode(file).byteLength, revision: String(file.revision), mediaType: file.mediaType, provenance: provenance('workspace-file') };
  }
  async createDirectory() { return { revision: '1', provenance: provenance('workspace-file') }; }
  async movePath(request: { path: string; destination: string }) {
    const file = requiredFile(this.files, request.path);
    this.files.delete(request.path);
    this.files.set(request.destination, { ...file, revision: file.revision + 1 });
    return { path: request.destination, revision: String(file.revision + 1), provenance: provenance('workspace-file') };
  }
  async trashPath(request: { path: string }) {
    const file = requiredFile(this.files, request.path);
    this.files.delete(request.path);
    return { trashId: `trash:${request.path}:${file.revision}`, provenance: provenance('workspace-file') };
  }
  async writeArtifact(request: { path: string; contentBase64: string; mediaType: string }) {
    this.artifactWriteRequests.push(request.path);
    this.set(request.path, request.contentBase64, request.mediaType);
    const file = requiredFile(this.files, request.path);
    return { bytesWritten: decode(file).byteLength, revision: String(file.revision), provenance: provenance('artifact') };
  }
}

function query(useCaseId: string, actor: PortableActorEnvelope, scopes: PortableQueryEnvelope['scopes'], input: Record<string, unknown>): PortableQueryEnvelope {
  return { kind: 'query', protocolVersion: 1, queryId: crypto.randomUUID(), useCaseId, actor: actorRef(actor), scopes, input: input as never };
}

function command(useCaseId: string, actor: PortableActorEnvelope, scopes: PortableCommandEnvelope['scopes'], input: Record<string, unknown>, commandId: string): PortableCommandEnvelope {
  return { kind: 'command', protocolVersion: 1, commandId, useCaseId, actor: actorRef(actor), scopes, expected: { kind: 'runtime-incarnation', value: 'workbench-1' }, input: input as never };
}

function actorRef(actor: PortableActorEnvelope) {
  return { principalId: actor.principalId, delegationChain: actor.delegationChain.map((hop) => hop.actorId) };
}

function envelope(sequence: number, event: RuntimeAgentEventEnvelope['event']): RuntimeAgentEventEnvelope {
  return { sequence, timestamp: sequence, sessionId: 'session-1', runId: 1, event };
}

function provenance(source: 'workspace-file' | 'git' | 'terminal' | 'browser' | 'artifact') {
  return { source, trust: 'untrusted' as const };
}

function requiredFile(files: MemoryWorkspaceProvider['files'], path: string) {
  const file = files.get(path);
  if (!file) throw new Error(`not found: ${path}`);
  return file;
}

function decode(file: { content: string; mediaType: string }) {
  return isTextMedia(file.mediaType) ? Buffer.from(file.content) : Buffer.from(file.content, 'base64');
}

function isTextMedia(mediaType: string) {
  return mediaType.startsWith('text/') || mediaType === 'application/json' || mediaType.endsWith('+json');
}

function mediaTypeFor(path: string): string {
  if (path.endsWith('.md')) return 'text/markdown';
  if (path.endsWith('.json')) return 'application/json';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.bin')) return 'application/octet-stream';
  return 'text/plain';
}

function directoryRevision(path: string, files: MemoryWorkspaceProvider['files']) {
  return String([...files.keys()].filter((candidate) => candidate.startsWith(`${path}/`)).length);
}

function sequenceIds() {
  let project = 0;
  return (_kind: 'project') => `project-${++project}`;
}

function sequenceArtifactIds() {
  let artifact = 0;
  return () => `artifact-${++artifact}`;
}

function sequenceClock() {
  let now = 100;
  return () => ++now;
}
