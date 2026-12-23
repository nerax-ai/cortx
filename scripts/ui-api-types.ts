import type { UiDirectory } from '../packages/sdk/src/ui.js';
import type { UiCommandInput, UiRegistryChange } from '../packages/server/src/routes/ui-routes.js';
import type { PluginAdminHttpOptions } from '../packages/server/src/plugin-admin-http.js';
import type { ResourceHttpSchemas } from './resource-api-types.js';

/** Route wrappers around source types, never a separately maintained payload schema. */
export interface UiHttpSchemas {
  Directory: UiDirectory;
  RegistryChange: UiRegistryChange;
  CommandInput: UiCommandInput;
  CommandResult: { ok: true };
  ConfigureInput: Extract<Parameters<NonNullable<PluginAdminHttpOptions['authorizeAction']>>[1], { type: 'plugin.configure' }>;
  ConfigureResult: Awaited<ReturnType<PluginAdminHttpOptions['service']['execute']>>;
  ConfigureError: Extract<UiHttpSchemas['ConfigureResult'], { ok: false }>;
  /** Invalid Content-Length is rejected by the existing portable middleware. */
  ConfigureRequestError: UiHttpSchemas['ConfigureError'] | ResourceHttpSchemas['Error'];
  AnswerInput: ResourceHttpSchemas['AnswerInput'];
  SessionCommand: ResourceHttpSchemas['SessionCommand'];
  Error: ResourceHttpSchemas['Error'];
}
