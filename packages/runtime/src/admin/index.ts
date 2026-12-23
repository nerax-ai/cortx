export { AdminDomainError } from './errors.js';
export type { AdminDomainErrorCode } from './errors.js';
export { isSensitiveAdminFieldName } from './sensitive-fields.js';
export { FileAdminRepository, MemoryAdminRepository } from './repository.js';
export type { AdminRepository, AdminRepositoryState, AdminSettingRecord } from './repository.js';
export {
  EncryptedSecretStore,
  EphemeralKeyCustodian,
  UnsupportedKeyCustodian,
  canonicalDestination,
  createProductionSecretStore,
} from './secret-store.js';
export type { AdminSecretStore, KeyCustodian, SecretMetadata, SecretOwner } from './secret-store.js';
export { RestrictedPluginExecutionBoundary, createRestrictedPluginCandidateLoader } from './plugin-worker.js';
export type {
  RestrictedPluginCandidateLoaderOptions,
  RestrictedPluginGrantReview,
  RestrictedPluginWorkerActivation,
  RestrictedPluginWorkerActivationRequest,
  RestrictedPluginWorkerPort,
} from './plugin-worker.js';
export { AdminDomainService } from './service.js';
export type {
  AdminDomainServiceOptions,
  AdminCatalogProjection,
  AdminPluginAdapter,
  AdminProviderAdapter,
  PreparedAdminProvider,
  ProviderValidationResult,
  SynaxProviderConfiguration,
} from './service.js';
