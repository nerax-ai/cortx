import type {
  WorkspaceCapabilityProvider,
  WorkspaceProviderBoundary,
  WorkspaceTerminalRequest,
} from '@cortx-ai/sdk';
import type { CortxHostScope } from '../host-scope.js';

export interface RestrictedWorkspaceWorkerPort {
  readonly available: boolean;
  readonly isolation: string;
  run(request: WorkspaceTerminalRequest): ReturnType<WorkspaceCapabilityProvider['runTerminal']>;
  close(reason?: unknown): void | Promise<void>;
}

export interface WorkspacePreviewProxyPort {
  describe(url: string, boundary: WorkspaceProviderBoundary, signal?: AbortSignal): ReturnType<WorkspaceCapabilityProvider['describePreview']>;
  close(reason?: unknown): void | Promise<void>;
}

export interface WorkspaceCapabilityProviderPort {
  open(boundary: WorkspaceProviderBoundary, scope: CortxHostScope): WorkspaceCapabilityProvider | Promise<WorkspaceCapabilityProvider>;
}
