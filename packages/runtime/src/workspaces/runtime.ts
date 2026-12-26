import {
  WorkspaceCapabilityError,
  WORKSPACE_BASE_CAPABILITY_IDS,
  WORKSPACE_CAPABILITY_MIN_PROTOCOL_VERSION,
  WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
  negotiateWorkspaceProviderHandshake,
  type WorkspaceCapabilityProvider,
  type WorkspaceCapabilityId,
  type WorkspaceProviderRepairAction,
  type WorkspaceListRequest,
  type WorkspaceGitDiffRequest,
  type WorkspaceGitLogRequest,
  type WorkspaceGitMutationRequest,
  type WorkspaceMoveRequest,
  type WorkspacePreviewRequest,
  type WorkspaceProviderAdvertisement,
  type WorkspaceProviderBoundary,
  type WorkspaceProviderHandshakeDiagnostic,
  type WorkspaceReadRequest,
  type WorkspaceReplaceRequest,
  type WorkspaceRequestContext,
  type WorkspaceSearchRequest,
  type WorkspaceTerminalRequest,
  type WorkspaceStartProcessRequest,
  type WorkspaceReadProcessRequest,
  type WorkspaceProcessInputRequest,
  type WorkspaceProcessCancelRequest,
  type WorkspaceTrashRequest,
  type WorkspaceWriteArtifactRequest,
  type WorkspaceWriteRequest,
} from '@cortx-ai/sdk';
import type { CortxHostScope } from '../host-scope.js';
import { RuntimeError } from '../errors.js';
import { authorizeWorkspaceProviderPath } from './boundary.js';

// Packed providers can load a distinct copy of the SDK. Rebuild only the
// protocol-defined error; never forward arbitrary provider fields as details.
const repairActions = new Set<WorkspaceProviderRepairAction>([
  'none', 'install-provider', 'update-provider', 'update-host', 'repair-platform', 'restart-provider',
]);
function asCapabilityError(error: unknown, capability: WorkspaceCapabilityId): WorkspaceCapabilityError | undefined {
  if (error instanceof WorkspaceCapabilityError) return error;
  if (!(error instanceof Error) || error.name !== 'WorkspaceCapabilityError') return;
  const candidate = error as Partial<WorkspaceCapabilityError>;
  if (candidate.code !== 'capability_unavailable' || candidate.capability !== capability ||
      !candidate.repair || !repairActions.has(candidate.repair.action) || candidate.repair.message !== error.message) return;
  return new WorkspaceCapabilityError(capability, error.message, candidate.repair.action);
}

export interface WorkspaceCapabilityRuntimeOptions {
  openProvider(boundary: WorkspaceProviderBoundary, scope: CortxHostScope): WorkspaceCapabilityProvider | Promise<WorkspaceCapabilityProvider>;
}

interface OpenWorkspaceProvider {
  boundary: WorkspaceProviderBoundary;
  provider: WorkspaceCapabilityProvider;
  scope: CortxHostScope;
  closed: boolean;
}

export interface WorkspaceCapabilityResource {
  readonly boundary: WorkspaceProviderBoundary;
  readonly capabilities: WorkspaceCapabilityRuntime;
  readonly handshake: WorkspaceProviderHandshakeDiagnostic;
}

export class WorkspaceCapabilityRuntime {
  readonly #openProvider: WorkspaceCapabilityRuntimeOptions['openProvider'];
  readonly #providers = new Map<string, OpenWorkspaceProvider>();
  #ownerScope?: CortxHostScope;

  constructor(options: WorkspaceCapabilityRuntimeOptions) {
    this.#openProvider = options.openProvider;
  }

  async open(boundary: WorkspaceProviderBoundary, scope: CortxHostScope): Promise<WorkspaceProviderHandshakeDiagnostic> {
    if (this.#ownerScope && this.#ownerScope !== scope) {
      throw new RuntimeError('conflict', 'WorkspaceCapabilityRuntime is HostScope-scoped and cannot be shared across Sessions');
    }
    const existing = this.#providers.get(boundary.realRoot);
    if (existing && !existing.closed && existing.scope.active) {
      return this.#handshake(existing.provider);
    }
    if (!scope.active) throw new RuntimeError('conflict', `Workspace provider scope is closed: ${scope.name}`);
    this.#ownerScope = scope;
    let provider: WorkspaceCapabilityProvider | undefined;
    let entry: OpenWorkspaceProvider | undefined;
    let scopeOwnsProvider = false;
    try {
      provider = await this.#openProvider(boundary, scope);
      const handshake = await this.#handshake(provider);
      if (!handshake.ready) {
        throw new RuntimeError('capability_unavailable', handshake.repair.message, { handshake });
      }
      entry = { boundary, provider, scope, closed: false };
      this.#providers.set(boundary.realRoot, entry);
      scope.defer(async () => {
        if (entry!.closed) return;
        entry!.closed = true;
        this.#providers.delete(boundary.realRoot);
        await provider!.close?.(scope.signal.reason);
        if (this.#providers.size === 0 && this.#ownerScope === scope) this.#ownerScope = undefined;
      }, `workspace-provider:${boundary.realRoot}`);
      scopeOwnsProvider = true;
      return handshake;
    } catch (error) {
      if (entry && this.#providers.get(boundary.realRoot) === entry) this.#providers.delete(boundary.realRoot);
      if (provider && !scopeOwnsProvider) {
        try {
          await provider.close?.(error);
        } catch {
          // Preserve the opening/handshake failure as the actionable diagnostic.
        }
      }
      if (this.#providers.size === 0 && this.#ownerScope === scope) this.#ownerScope = undefined;
      throw error;
    }
  }

  async listDirectory(input: Omit<WorkspaceListRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    return this.#invokeCapability('files', () => provider.listDirectory({ ...input, ...this.#context(context) }));
  }

  async readText(input: Omit<WorkspaceReadRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    return this.#invokeCapability('files', () => provider.readText({ ...input, ...this.#context(context) }));
  }

  async writeText(input: Omit<WorkspaceWriteRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    return this.#invokeCapability('files', () => provider.writeText({ ...input, ...this.#context(context) }));
  }

  async replaceText(input: Omit<WorkspaceReplaceRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    return this.#invokeCapability('files', () => provider.replaceText({ ...input, ...this.#context(context) }));
  }

  async search(input: Omit<WorkspaceSearchRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    if (input.path) await authorizeWorkspaceProviderPath(context.boundary, input.path);
    return this.#invokeCapability('files', () => provider.search({ ...input, ...this.#context(context) }));
  }

  async gitStatus(context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    return this.#invokeCapability('git', () => provider.gitStatus(this.#context(context)));
  }

  async gitBranches(context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    return this.#invokeCapability('git', () => provider.gitBranches(this.#context(context)));
  }

  async gitLog(input: Omit<WorkspaceGitLogRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    return this.#invokeCapability('git', () => provider.gitLog({ ...input, ...this.#context(context) }));
  }

  async gitDiff(input: Omit<WorkspaceGitDiffRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    if (input.path) await authorizeWorkspaceProviderPath(context.boundary, input.path);
    return this.#invokeCapability('git', () => provider.gitDiff({ ...input, ...this.#context(context) }));
  }

  async gitMutate(input: Omit<WorkspaceGitMutationRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    for (const path of input.paths ?? []) await authorizeWorkspaceProviderPath(context.boundary, path);
    return this.#invokeCapability('git', () => provider.gitMutate({ ...input, ...this.#context(context) }));
  }

  async runTerminal(input: Omit<WorkspaceTerminalRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    return this.#invokeCapability('terminal', () => provider.runTerminal({ ...input, ...this.#context(context) }));
  }

  async startProcess(input: Omit<WorkspaceStartProcessRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    if (!provider.startProcess) throw this.#missingProcessCapability();
    return this.#invokeCapability('terminal', () => provider.startProcess!({ ...input, ...this.#context(context) }));
  }

  async readProcess(input: Omit<WorkspaceReadProcessRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    if (!provider.readProcess) throw this.#missingProcessCapability();
    return this.#invokeCapability('terminal', () => provider.readProcess!({ ...input, ...this.#context(context) }));
  }

  async writeProcessInput(input: Omit<WorkspaceProcessInputRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    if (!provider.writeProcessInput) throw this.#missingProcessCapability();
    return this.#invokeCapability('terminal', () => provider.writeProcessInput!({ ...input, ...this.#context(context) }));
  }

  async cancelProcess(input: Omit<WorkspaceProcessCancelRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    if (!provider.cancelProcess) throw this.#missingProcessCapability();
    return this.#invokeCapability('terminal', () => provider.cancelProcess!({ ...input, ...this.#context(context) }));
  }

  async describePreview(input: Omit<WorkspacePreviewRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    return this.#invokeCapability('browser-preview', () => provider.describePreview({ ...input, ...this.#context(context) }));
  }

  async readArtifact(input: Omit<WorkspaceReadRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    return this.#invokeCapability('artifact', () => provider.readArtifact({ ...input, ...this.#context(context) }));
  }

  async inspectPath(input: Omit<WorkspaceReadRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    if (!provider.inspectPath) throw this.#missingFileCapability('inspect path metadata');
    return this.#invokeCapability('files', () => provider.inspectPath!({ ...input, ...this.#context(context) }));
  }

  async createDirectory(input: Omit<WorkspaceReadRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    if (!provider.createDirectory) throw this.#missingFileCapability('create directories');
    return this.#invokeCapability('files', () => provider.createDirectory!({ ...input, ...this.#context(context) }));
  }

  async movePath(input: Omit<WorkspaceMoveRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    await authorizeWorkspaceProviderPath(context.boundary, input.destination);
    if (!provider.movePath) throw this.#missingFileCapability('rename or move paths');
    return this.#invokeCapability('files', () => provider.movePath!({ ...input, ...this.#context(context) }));
  }

  async trashPath(input: Omit<WorkspaceTrashRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    if (!provider.trashPath) throw this.#missingFileCapability('move paths to recoverable trash');
    return this.#invokeCapability('files', () => provider.trashPath!({ ...input, ...this.#context(context) }));
  }

  async writeArtifact(input: Omit<WorkspaceWriteArtifactRequest, keyof WorkspaceRequestContext>, context: WorkspaceRequestContext) {
    const provider = await this.#provider(context);
    await authorizeWorkspaceProviderPath(context.boundary, input.path);
    if (!provider.writeArtifact) throw this.#missingFileCapability('upload binary content');
    return this.#invokeCapability('artifact', () => provider.writeArtifact!({ ...input, ...this.#context(context) }));
  }

  async #handshake(provider: WorkspaceCapabilityProvider): Promise<WorkspaceProviderHandshakeDiagnostic> {
    let advertisement: WorkspaceProviderAdvertisement;
    const request = {
      hostProtocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
      minimumProtocolVersion: WORKSPACE_CAPABILITY_MIN_PROTOCOL_VERSION,
      requiredCapabilities: [...WORKSPACE_BASE_CAPABILITY_IDS],
    };
    try {
      advertisement = await provider.handshake(request);
    } catch (error) {
      throw new RuntimeError('capability_unavailable', 'Workspace provider handshake failed', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    return negotiateWorkspaceProviderHandshake(advertisement, request);
  }

  async #provider(context: WorkspaceRequestContext): Promise<WorkspaceCapabilityProvider> {
    const entry = this.#providers.get(context.boundary.realRoot);
    if (!entry || entry.closed || !entry.scope.active) {
      throw new RuntimeError('capability_unavailable', 'Workspace provider is not open for this workspace', {
        repair: 'open-workspace-provider',
      });
    }
    if (entry.boundary.root !== context.boundary.root) {
      throw new RuntimeError('permission_denied', 'Workspace provider boundary does not match the opened workspace');
    }
    return entry.provider;
  }

  #context(context: WorkspaceRequestContext): WorkspaceRequestContext {
    const entry = this.#providers.get(context.boundary.realRoot);
    if (!entry) return context;
    return { ...context, signal: anySignal([entry.scope.signal, context.signal]) };
  }

  async #invokeCapability<T>(capability: WorkspaceCapabilityId, invoke: () => Promise<T>): Promise<T> {
    try {
      return await invoke();
    } catch (error) {
      const unavailable = asCapabilityError(error, capability);
      if (unavailable) {
        throw new RuntimeError('capability_unavailable', unavailable.message, {
          capability,
          repair: unavailable.repair,
        });
      }
      throw error;
    }
  }

  #missingFileCapability(action: string): RuntimeError {
    return new RuntimeError('capability_unavailable', `The workspace provider cannot ${action}`, {
      capability: 'files',
      repair: { action: 'update-provider', message: 'Update the version-locked workspace provider.' },
    });
  }

  #missingProcessCapability(): RuntimeError {
    return new RuntimeError('capability_unavailable', 'The workspace provider cannot manage persistent process Operations', {
      capability: 'terminal',
      repair: { action: 'update-provider', message: 'Update the version-locked workspace provider.' },
    });
  }
}

function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return new AbortController().signal;
  if (active.length === 1) return active[0]!;
  return AbortSignal.any(active);
}
