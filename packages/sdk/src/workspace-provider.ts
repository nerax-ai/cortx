import type { PortableActorEnvelope } from './envelopes/index.js';
import type { BrowserPreviewEndpoint } from './browser.js';
import type { PortableProcessOutputChunk } from './operations.js';

export const WORKSPACE_CAPABILITY_PROTOCOL_VERSION = 2 as const;
export const WORKSPACE_CAPABILITY_MIN_PROTOCOL_VERSION = 1 as const;
export const WORKSPACE_PROVIDER_CONTRIBUTION = 'runtime.workspaceProvider' as const;

export const WORKSPACE_CAPABILITY_IDS = [
  'files',
  'git',
  'terminal',
  'browser-preview',
  'artifact',
] as const;

export const WORKSPACE_BASE_CAPABILITY_IDS = [
  'files',
  'browser-preview',
  'artifact',
] as const satisfies readonly WorkspaceCapabilityId[];

export type WorkspaceCapabilityId = (typeof WORKSPACE_CAPABILITY_IDS)[number];
export type WorkspaceIsolationKind = 'seatbelt' | 'bubblewrap-seccomp' | 'windows-app-container' | 'unavailable';
export type WorkspacePlatform = 'darwin' | 'linux' | 'win32' | 'unknown';

export interface WorkspaceCapabilityDescriptor {
  id: WorkspaceCapabilityId;
  version: number;
  available?: boolean;
  isolation?: WorkspaceIsolationKind;
  reason?: string;
  repair?: WorkspaceProviderRepairAction;
}

export interface WorkspaceProviderPlatformSupport {
  platform: WorkspacePlatform;
  architecture: string;
  isolation: WorkspaceIsolationKind;
  available: boolean;
  reason?: string;
}

export interface WorkspaceProviderHealth {
  state: 'healthy' | 'degraded' | 'failed';
  diagnostic?: string;
}

export interface WorkspaceProviderAdvertisement {
  providerId: string;
  providerVersion: string;
  protocolVersion: number;
  compatibleSince: number;
  capabilities: WorkspaceCapabilityDescriptor[];
  platform: WorkspaceProviderPlatformSupport;
  health: WorkspaceProviderHealth;
}

export interface WorkspaceProviderHandshakeRequest {
  hostProtocolVersion: number;
  minimumProtocolVersion: number;
  requiredCapabilities: WorkspaceCapabilityId[];
}

export type WorkspaceProviderHandshakeState =
  | 'missing'
  | 'older-incompatible'
  | 'older-compatible'
  | 'newer-incompatible'
  | 'capability-mismatch'
  | 'unavailable'
  | 'unhealthy'
  | 'healthy';

export type WorkspaceProviderRepairAction =
  | 'none'
  | 'install-provider'
  | 'update-provider'
  | 'update-host'
  | 'repair-platform'
  | 'restart-provider';

export interface WorkspaceProviderHandshakeDiagnostic {
  state: WorkspaceProviderHandshakeState;
  ready: boolean;
  compatible: boolean;
  advertisement?: WorkspaceProviderAdvertisement;
  missingCapabilities: WorkspaceCapabilityId[];
  unavailableCapabilities: WorkspaceCapabilityId[];
  repair: { action: WorkspaceProviderRepairAction; message: string };
}

export function negotiateWorkspaceProviderHandshake(
  advertisement: WorkspaceProviderAdvertisement | undefined,
  request: WorkspaceProviderHandshakeRequest = {
    hostProtocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
    minimumProtocolVersion: WORKSPACE_CAPABILITY_MIN_PROTOCOL_VERSION,
    requiredCapabilities: [...WORKSPACE_CAPABILITY_IDS],
  },
): WorkspaceProviderHandshakeDiagnostic {
  if (!advertisement) {
    return diagnostic('missing', false, false, undefined, request.requiredCapabilities, [], 'install-provider', 'Install the version-locked workspace provider.');
  }
  if (advertisement.protocolVersion > request.hostProtocolVersion) {
    return diagnostic('newer-incompatible', false, false, advertisement, [], [], 'update-host', 'Update Cortx before loading this workspace provider.');
  }
  if (
    advertisement.protocolVersion < request.minimumProtocolVersion ||
    advertisement.compatibleSince > request.hostProtocolVersion
  ) {
    return diagnostic('older-incompatible', false, false, advertisement, [], [], 'update-provider', 'Update the workspace provider to a supported protocol.');
  }

  const capabilityVersions = new Map(advertisement.capabilities.map((capability) => [capability.id, capability.version]));
  const missingCapabilities = request.requiredCapabilities.filter((id) => (capabilityVersions.get(id) ?? 0) < 1);
  if (missingCapabilities.length > 0) {
    return diagnostic('capability-mismatch', false, true, advertisement, missingCapabilities, [], 'update-provider', 'Update or repair the workspace provider capabilities.');
  }
  const unavailableCapabilities = request.requiredCapabilities.filter(
    (id) => advertisement.capabilities.find((capability) => capability.id === id)?.available === false,
  );
  if (unavailableCapabilities.length > 0) {
    const unavailable = advertisement.capabilities.find((capability) => capability.id === unavailableCapabilities[0]);
    return diagnostic(
      'unavailable',
      false,
      true,
      advertisement,
      [],
      unavailableCapabilities,
      unavailable?.repair ?? 'repair-platform',
      unavailable?.reason ?? `Repair unavailable workspace capabilities: ${unavailableCapabilities.join(', ')}.`,
    );
  }
  if (!advertisement.platform.available) {
    return diagnostic('unavailable', false, true, advertisement, [], [], 'repair-platform', advertisement.platform.reason ?? 'Install the required platform substrate.');
  }
  if (advertisement.health.state !== 'healthy') {
    return diagnostic('unhealthy', false, true, advertisement, [], [], 'restart-provider', advertisement.health.diagnostic ?? 'Restart or repair the workspace provider.');
  }
  if (advertisement.protocolVersion < request.hostProtocolVersion) {
    return diagnostic('older-compatible', true, true, advertisement, [], [], 'update-provider', 'The provider is compatible for rollout, but should be updated.');
  }
  return diagnostic('healthy', true, true, advertisement, [], [], 'none', 'No repair is required.');
}

function diagnostic(
  state: WorkspaceProviderHandshakeState,
  ready: boolean,
  compatible: boolean,
  advertisement: WorkspaceProviderAdvertisement | undefined,
  missingCapabilities: WorkspaceCapabilityId[],
  unavailableCapabilities: WorkspaceCapabilityId[],
  action: WorkspaceProviderRepairAction,
  message: string,
): WorkspaceProviderHandshakeDiagnostic {
  return {
    state,
    ready,
    compatible,
    advertisement,
    missingCapabilities: [...missingCapabilities],
    unavailableCapabilities: [...unavailableCapabilities],
    repair: { action, message },
  };
}

export class WorkspaceCapabilityError extends Error {
  readonly code = 'capability_unavailable' as const;
  readonly capability: WorkspaceCapabilityId;
  readonly repair: { action: WorkspaceProviderRepairAction; message: string };

  constructor(
    capability: WorkspaceCapabilityId,
    message: string,
    action: WorkspaceProviderRepairAction = 'repair-platform',
  ) {
    super(message);
    this.name = 'WorkspaceCapabilityError';
    this.capability = capability;
    this.repair = { action, message };
  }
}

export interface WorkspaceNetworkPolicy {
  mode: 'deny' | 'destination-bound';
  destinations?: Array<{ host: string; port?: number; protocol: 'http' | 'https' | 'tcp' }>;
}

export interface WorkspaceEnvironmentPolicy {
  allow: string[];
  values?: Record<string, string>;
}

export interface WorkspaceProviderBoundary {
  root: string;
  realRoot: string;
  deniedPaths: string[];
  network: WorkspaceNetworkPolicy;
  environment: WorkspaceEnvironmentPolicy;
}

export interface WorkspaceContentProvenance {
  source: 'workspace-file' | 'git' | 'terminal' | 'browser' | 'artifact';
  trust: 'untrusted';
  path?: string;
  url?: string;
  commandId?: string;
}

export interface WorkspaceRequestContext {
  commandId: string;
  actor: PortableActorEnvelope;
  boundary: WorkspaceProviderBoundary;
  provenance: { source: 'web' | 'http' | 'agent-tool' | 'automation'; trust: 'untrusted' };
  signal?: AbortSignal;
}

export interface WorkspacePathRequest extends WorkspaceRequestContext { path: string }
export interface WorkspaceListRequest extends WorkspacePathRequest { cursor?: string; limit?: number }
export interface WorkspaceReadRequest extends WorkspacePathRequest { offset?: number; limit?: number; maxBytes?: number }
export interface WorkspaceWriteRequest extends WorkspacePathRequest { content: string }
export interface WorkspaceReplaceRequest extends WorkspacePathRequest { oldText: string; newText: string }
export interface WorkspaceSearchRequest extends WorkspaceRequestContext { path?: string; pattern: string; glob?: string; limit?: number }
export interface WorkspaceTerminalRequest extends WorkspaceRequestContext { command: string; timeoutMs?: number; network?: WorkspaceNetworkPolicy }
export interface WorkspacePreviewRequest extends WorkspaceRequestContext { url: string; providerProcessId: string }
export interface WorkspaceStartProcessRequest extends WorkspaceTerminalRequest {
  operationId: string;
  sessionId: string;
  processId: string;
  columns?: number;
  rows?: number;
}
export interface WorkspaceReadProcessRequest extends WorkspaceRequestContext {
  processId: string;
  after?: number;
  limit?: number;
  generation?: number;
}
export interface WorkspaceProcessInputRequest extends WorkspaceRequestContext { processId: string; input: string }
export interface WorkspaceProcessCancelRequest extends WorkspaceRequestContext { processId: string }
export type WorkspaceProcessState = 'starting' | 'running' | 'exited' | 'failed' | 'cancelled';
export interface WorkspaceProcessSnapshot {
  processId: string;
  generation: number;
  revision: number;
  state: WorkspaceProcessState;
  startedAt: number;
  completedAt?: number;
  exitCode?: number;
  earliestSequence: number;
  nextSequence: number;
  chunks: PortableProcessOutputChunk[];
  gap?: { after: number; earliestAvailable: number };
  archivePage?: {
    chunks: PortableProcessOutputChunk[];
    nextAfter?: number;
    complete: boolean;
  };
  provenance: WorkspaceContentProvenance;
}
export interface WorkspacePreviewDescription {
  url: string;
  endpoint: BrowserPreviewEndpoint;
  provenance: WorkspaceContentProvenance;
}
export interface WorkspaceGitDiffRequest extends WorkspaceRequestContext {
  path?: string;
  base?: string;
  staged?: boolean;
  contextLines?: number;
}
export interface WorkspaceGitLogRequest extends WorkspaceRequestContext { limit?: number }
export type WorkspaceGitMutationAction = 'stage' | 'commit' | 'publish' | 'discard' | 'reset';
export interface WorkspaceGitMutationRequest extends WorkspaceRequestContext {
  action: WorkspaceGitMutationAction;
  expectedRevision: string;
  paths?: string[];
  message?: string;
  target?: string;
  remote?: string;
  refspec?: string;
  force?: boolean;
}
export interface WorkspaceInspectRequest extends WorkspacePathRequest {}
export interface WorkspaceCreateDirectoryRequest extends WorkspacePathRequest {}
export interface WorkspaceMoveRequest extends WorkspacePathRequest { destination: string; expectedRevision?: string }
export interface WorkspaceTrashRequest extends WorkspacePathRequest { expectedRevision?: string }
export interface WorkspaceWriteArtifactRequest extends WorkspacePathRequest {
  contentBase64: string;
  mediaType: string;
  expectedRevision?: string;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size?: number;
  revision?: string;
  mediaType?: string;
  modifiedAt?: number;
}
export interface WorkspaceSearchMatch { path: string; line?: number; text?: string }
export interface WorkspaceGitEntry {
  path: string;
  oldPath?: string;
  index: string;
  workingTree: string;
  conflicted?: boolean;
}
export interface WorkspaceGitBranchState {
  head?: string;
  oid?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  detached: boolean;
}
export interface WorkspaceGitBranch {
  name: string;
  current: boolean;
  upstream?: string;
}
export interface WorkspaceGitCommit {
  oid: string;
  shortOid: string;
  author: string;
  authoredAt: string;
  subject: string;
}
export interface WorkspaceGitDiffLine {
  kind: 'context' | 'add' | 'remove';
  oldLine?: number;
  newLine?: number;
  text: string;
}
export interface WorkspaceGitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: WorkspaceGitDiffLine[];
}
export interface WorkspaceGitDiffFile {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
  hunks: WorkspaceGitDiffHunk[];
}
export interface WorkspacePathMetadata {
  path: string;
  kind: WorkspaceFileEntry['kind'];
  size?: number;
  revision?: string;
  mediaType?: string;
  modifiedAt?: number;
  provenance: WorkspaceContentProvenance;
}

export interface WorkspaceCapabilityProvider {
  handshake(request: WorkspaceProviderHandshakeRequest): WorkspaceProviderAdvertisement | Promise<WorkspaceProviderAdvertisement>;
  listDirectory(request: WorkspaceListRequest): Promise<{ entries: WorkspaceFileEntry[]; nextCursor?: string; provenance: WorkspaceContentProvenance }>;
  readText(request: WorkspaceReadRequest): Promise<{
    content: string;
    size?: number;
    truncated?: boolean;
    revision?: string;
    mediaType?: string;
    provenance: WorkspaceContentProvenance;
  }>;
  writeText(request: WorkspaceWriteRequest): Promise<{ bytesWritten: number; revision?: string; provenance: WorkspaceContentProvenance }>;
  replaceText(request: WorkspaceReplaceRequest): Promise<{ replacements: number; provenance: WorkspaceContentProvenance }>;
  search(request: WorkspaceSearchRequest): Promise<{ matches: WorkspaceSearchMatch[]; provenance: WorkspaceContentProvenance }>;
  gitStatus(request: WorkspaceRequestContext): Promise<{
    revision: string;
    branch: WorkspaceGitBranchState;
    entries: WorkspaceGitEntry[];
    provenance: WorkspaceContentProvenance;
  }>;
  gitBranches(request: WorkspaceRequestContext): Promise<{ branches: WorkspaceGitBranch[]; provenance: WorkspaceContentProvenance }>;
  gitLog(request: WorkspaceGitLogRequest): Promise<{ commits: WorkspaceGitCommit[]; provenance: WorkspaceContentProvenance }>;
  gitDiff(request: WorkspaceGitDiffRequest): Promise<{ files: WorkspaceGitDiffFile[]; provenance: WorkspaceContentProvenance }>;
  gitMutate(request: WorkspaceGitMutationRequest): Promise<{
    action: WorkspaceGitMutationAction;
    revision: string;
    head?: string;
    provenance: WorkspaceContentProvenance;
  }>;
  runTerminal(request: WorkspaceTerminalRequest): Promise<{ success: boolean; output?: string; error?: string; exitCode?: number; provenance: WorkspaceContentProvenance }>;
  describePreview(request: WorkspacePreviewRequest): Promise<WorkspacePreviewDescription>;
  /** Required by protocol-v2 built-ins that advertise terminal capability version 2. */
  startProcess?(request: WorkspaceStartProcessRequest): Promise<WorkspaceProcessSnapshot>;
  readProcess?(request: WorkspaceReadProcessRequest): Promise<WorkspaceProcessSnapshot>;
  writeProcessInput?(request: WorkspaceProcessInputRequest): Promise<WorkspaceProcessSnapshot>;
  cancelProcess?(request: WorkspaceProcessCancelRequest): Promise<WorkspaceProcessSnapshot>;
  readArtifact(request: WorkspaceReadRequest): Promise<{
    content: string;
    mediaType: string;
    encoding?: 'utf8' | 'base64';
    size?: number;
    truncated?: boolean;
    revision?: string;
    provenance: WorkspaceContentProvenance;
  }>;
  /** Optional during the cortx-first mixed-version rollout. */
  inspectPath?(request: WorkspaceInspectRequest): Promise<WorkspacePathMetadata>;
  /** Optional during the cortx-first mixed-version rollout. */
  createDirectory?(request: WorkspaceCreateDirectoryRequest): Promise<{ revision?: string; provenance: WorkspaceContentProvenance }>;
  /** Optional during the cortx-first mixed-version rollout. */
  movePath?(request: WorkspaceMoveRequest): Promise<{ path: string; revision?: string; provenance: WorkspaceContentProvenance }>;
  /** Optional during the cortx-first mixed-version rollout. */
  trashPath?(request: WorkspaceTrashRequest): Promise<{ trashId: string; provenance: WorkspaceContentProvenance }>;
  /** Optional during the cortx-first mixed-version rollout. */
  writeArtifact?(request: WorkspaceWriteArtifactRequest): Promise<{ bytesWritten: number; revision?: string; provenance: WorkspaceContentProvenance }>;
  close?(reason?: unknown): void | Promise<void>;
}
