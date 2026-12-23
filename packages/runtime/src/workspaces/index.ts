export { authorizeWorkspaceProviderPath, createWorkspaceBoundary } from './boundary.js';
export type { CreateWorkspaceBoundaryOptions } from './boundary.js';
export { WorkspaceCapabilityRuntime } from './runtime.js';
export type { WorkspaceCapabilityResource, WorkspaceCapabilityRuntimeOptions } from './runtime.js';
export {
  WORKSPACE_PROVIDER_REFERENCE,
  inspectProjectWorkspaceProvider,
  openProjectWorkspaceProvider,
} from './project-provider.js';
export type {
  RestrictedWorkspaceWorkerPort,
  WorkspaceCapabilityProviderPort,
  WorkspacePreviewProxyPort,
} from './ports.js';
