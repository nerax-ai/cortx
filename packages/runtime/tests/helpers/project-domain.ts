import {
  MemoryPluginSecretsBackend,
  createMemoryPluginRuntimeDomain,
  definePlugin,
  type JsonObject,
} from '@nerax-ai/plugin';
import {
  AGENT_TOOL,
  RUNTIME_TOOL_PROFILE,
  WORKSPACE_PROVIDER_CONTRIBUTION,
  defineContributionBinding,
  type Tool,
  type WorkspaceCapabilityProvider,
  type WorkspaceProviderAdvertisement,
} from '@cortx-ai/sdk';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ProjectDomain } from '../../src/project-domain.js';

const PLUGIN_ID = '@cortx-ai/workspace-tools';
const TOOL_IDS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] as const;

export async function createWorkspaceToolProjectDomain(
  extraProfiles: Array<{ id: string; tools: Array<string | { use: string; options?: JsonObject }> }> = [],
): Promise<ProjectDomain> {
  const root = mkdtempSync(join(tmpdir(), 'cortx-runtime-project-domain-'));
  const project = new ProjectDomain({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `test:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('cortx-runtime-test'),
    }),
  });
  await project.register(
    definePlugin({
      manifest: {
        manifestVersion: 1,
        id: PLUGIN_ID,
        name: 'Workspace tools test fixture',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: {
          [AGENT_TOOL]: TOOL_IDS.map((id) =>
            ({ id, displayName: id, executable: true }),
          ),
          [WORKSPACE_PROVIDER_CONTRIBUTION]: [
            ({ id: 'provider', displayName: 'Workspace provider', executable: true }),
          ],
          [RUNTIME_TOOL_PROFILE]: [
            profile('none', []),
            profile('read-only', ['read', 'grep', 'find', 'ls']),
            profile('coding', ['read', 'bash', 'edit', 'write']),
            profile('all', [...TOOL_IDS]),
            ...extraProfiles.map((item) =>
              ({
                id: item.id,
                displayName: item.id,
                executable: false,
                defaultOptions: { tools: item.tools },
              }),
            ),
          ],
        },
      },
      setup(ctx) {
        ctx.bind(defineContributionBinding(WORKSPACE_PROVIDER_CONTRIBUTION, 'provider', () => createProvider()));
        for (const id of TOOL_IDS) {
          ctx.bind(defineContributionBinding(AGENT_TOOL, id, (options) => createTool(id, options)));
        }
      },
    }),
  );
  return project;
}

function createProvider(): WorkspaceCapabilityProvider {
  const advertisement: WorkspaceProviderAdvertisement = {
    providerId: PLUGIN_ID,
    providerVersion: '0.2.0',
    protocolVersion: 2,
    compatibleSince: 1,
    capabilities: ['files', 'git', 'terminal', 'browser-preview', 'artifact'].map((id) => ({ id: id as never, version: 1 })),
    platform: { platform: 'darwin', architecture: 'arm64', isolation: 'seatbelt', available: true },
    health: { state: 'healthy' },
  };
  const provenance = (source: 'workspace-file' | 'git' | 'terminal' | 'browser' | 'artifact') => ({
    source,
    trust: 'untrusted' as const,
  });
  return {
    async handshake() { return advertisement; },
    async listDirectory() { return { entries: [], provenance: provenance('workspace-file') }; },
    async readText() { return { content: '', provenance: provenance('workspace-file') }; },
    async writeText() { return { bytesWritten: 0, provenance: provenance('workspace-file') }; },
    async replaceText() { return { replacements: 1, provenance: provenance('workspace-file') }; },
    async search() { return { matches: [], provenance: provenance('workspace-file') }; },
    async gitStatus() { return { entries: [], provenance: provenance('git') }; },
    async runTerminal() { return { success: true, output: '', provenance: provenance('terminal') }; },
    async describePreview() { return { url: 'http://127.0.0.1', provenance: provenance('browser') }; },
    async readArtifact() { return { content: '', mediaType: 'text/plain', provenance: provenance('artifact') }; },
  };
}

function profile(id: string, tools: readonly string[]) {
  return ({
    id,
    displayName: id,
    executable: false,
    defaultOptions: { tools: tools.map((tool) => `${PLUGIN_ID}/${tool}`) },
  });
}

function createTool(name: (typeof TOOL_IDS)[number], options: JsonObject): Tool {
  const workingDirectory = typeof options.workingDirectory === 'string' ? options.workingDirectory : process.cwd();
  return {
    name,
    description: `${name} test tool`,
    sideEffects: name === 'read' || name === 'grep' || name === 'find' || name === 'ls' ? 'read' : 'write',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
    async execute(input) {
      if (name === 'read') {
        const path = withinWorkspace(workingDirectory, String(input.path ?? ''));
        return { success: true, output: readFileSync(path, 'utf8') };
      }
      if (name === 'write') {
        const path = withinWorkspace(workingDirectory, String(input.path ?? ''));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, String(input.content ?? ''), 'utf8');
        return { success: true, output: path };
      }
      return { success: true, output: `${name}:ok` };
    },
  };
}

function withinWorkspace(workingDirectory: string, requested: string): string {
  const root = resolve(workingDirectory);
  const target = resolve(root, requested);
  const child = relative(root, target);
  if (isAbsolute(child) || child === '..' || child.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw new Error(`Path escapes workspace: ${requested}`);
  }
  return target;
}
