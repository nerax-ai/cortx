import type { LanguageClient } from '@synax-ai/core';
import type {
  AgentDurableRunStore,
  ContextUsageSource,
  CortxContributionConfig,
  Logger,
} from '@cortx-ai/sdk';
import type {
  CortxRuntime,
  ChildAgentDomainService,
  ChangesDomainService,
  BrowserPreviewDomainService,
  ProcessDomainService,
  AggregateCommitLog,
  AdminDomainService,
  KeyCustodian,
  PluginAdminSubscriptionLimits,
  PluginExecutionHost,
  AdminSecretStore,
  ProjectDomain,
  ProductDomainService,
  OrchestrationService,
  WorkbenchDomainService,
  RuntimeApprovalMode,
  RuntimeDefaultCapabilities,
  AdminProviderAdapter,
  WorkspaceToolMode,
} from '@cortx-ai/runtime';
import type { ServerAuthKey } from './auth.js';

export interface ServerConfig {
  pluginHost?: PluginExecutionHost;
  /** Host binding only, never read from a Plugin declaration. Secret-store owner includes the exact destination. */
  pluginMcpCredential?(input: { installId: string; resourceId: string; sessionId?: string; destination: string }):
    { secretId: string; header: string; prefix?: string } | undefined;
  apiKey: string;
  apiKeys?: ServerAuthKey[];
  port?: number;
  host?: string;
  corsOrigin?: string;
  security?: {
    allowedOrigins?: string[];
    trustedProxy?: {
      addresses: string[];
      forwardedProtoHeader?: string;
    };
  };
  pluginSubscriptions?: Partial<PluginAdminSubscriptionLimits>;
  pluginRuntimePolicy?: {
    auditedInProcessPlugins?: Record<string, string[]>;
  };
  sessionFeeds?: {
    maxConnectionsGlobal?: number;
    maxConnectionsPerPrincipal?: number;
    maxConnectionsPerSession?: number;
    maxBufferedFramesPerConnection?: number;
  };
  projectionFeeds?: {
    maxConnectionsGlobal?: number;
    maxConnectionsPerPrincipal?: number;
    maxConnectionsPerSession?: number;
    maxBufferedFramesPerConnection?: number;
  };
  protocol?: {
    maxRequestBodyBytes?: number;
  };
  /** Maximum sessions allowed to run concurrently. Idle loaded sessions do not count toward this limit. */
  maxSessions?: number;
  maxEventsPerSession?: number;
  idleTimeoutMs?: number;
  language: LanguageClient;
  model: string;
  models?: unknown[];
  modelCatalog?: unknown[];
  /** Current host-authoritative callable model catalog; overrides startup snapshots. */
  getModelCatalog?: () => unknown[];
  system?: string;
  maxIterations?: number;
  turnTimeoutMs?: number;
  modelRequestTimeoutMs?: number;
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  projectDomain: ProjectDomain;
  /** Trusted code only; declarative Agent Plugin trust cannot grant executable assets. */
  webExtensionAssets?: readonly import('./web-extension-host.js').TrustedWebExtensionAssets[] | import('./web-extension-host.js').WebExtensionAssetResolver;
  /** Product Server defaults to requiring the version-locked first-party workspace provider. */
  workspaceProviderRequired?: boolean;
  /** Immutable identity of this authenticated Server connection profile. */
  serverProfileId?: string;
  /** Canonical origin bound to this immutable Server profile. */
  serverCanonicalOrigin?: string;
  /** Injectable canonical U12 capability administration service. */
  adminDomainService?: AdminDomainService;
  /** Production secret protection. Supplying this opts into the OS-custodian startup gate. */
  adminSecrets?: {
    store?: AdminSecretStore;
    root?: string;
    allowEphemeralLoopback?: boolean;
    custodian?: KeyCustodian;
  };
  /** Real Synax-compatible Provider validation and activation adapter. */
  providerAdapter?: AdminProviderAdapter;
  /** Injectable for tests or custom durable composition. */
  productDomainService?: ProductDomainService;
  /** Injectable canonical parent-child Session and bounded Agent context service. */
  childAgentDomainService?: ChildAgentDomainService;
  /** Injectable canonical Goal, Plan, Template, Workflow and Automation application service. */
  orchestrationService?: OrchestrationService;
  /** Scheduler polling interval; false disables the host timer while keeping manual ticks available. */
  automationSchedulerIntervalMs?: number | false;
  /** Injectable canonical Files, Artifacts, Knowledge and Search application service. */
  workbenchDomainService?: WorkbenchDomainService;
  /** Injectable canonical Git, Changes and Review application service. */
  changesDomainService?: ChangesDomainService;
  /** Injectable canonical terminal/jobs application service. */
  processDomainService?: ProcessDomainService;
  /** Injectable authenticated sandbox preview service. */
  browserPreviewDomainService?: BrowserPreviewDomainService;
  /** Dedicated sandbox origin, for example https://preview.cortx.example. */
  browserPreviewOrigin?: string;
  /** Injectable only for host adapters/tests; defaults to the platform WebSocket client. */
  browserPreviewWebSocketFactory?: (url: string) => WebSocket;
  contributions?: CortxContributionConfig[];
  runtime?: { value: CortxRuntime; ownership: 'owned' | 'borrowed' };
  defaultWorkingDirectory?: string;
  /** Activated versioned product root selected by the durable migration marker. */
  productStorageRoot?: string;
  allowedWorkspaceRoots?: string[];
  toolMode?: WorkspaceToolMode;
  approvalMode?: RuntimeApprovalMode;
  capabilities?: RuntimeDefaultCapabilities;
  logger?: Logger;
  durableStore?: AgentDurableRunStore;
  /** Shared durable cursor/outbox for Project and Session projection recovery. */
  commitLog?: AggregateCommitLog;
  pluginRegistryPath?: string;
}

export interface SessionInfo {
  id: string;
  creatorPrincipalId?: string;
  createdAt: number;
  lastActivityAt: number;
  workingDirectory: string;
  model: string;
  maxIterations?: number;
  contextWindowTokens?: number;
  contextWindowSource?: ContextUsageSource;
  toolMode: WorkspaceToolMode;
  approvalMode: RuntimeApprovalMode;
  plugins?: string[];
  agent?: string;
  isRunning: boolean;
  eventCount: number;
  metadata?: Record<string, unknown>;
}
