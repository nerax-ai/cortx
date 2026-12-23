import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { UI_ENDPOINT_POLICIES } from '../packages/server/src/routes/ui-routes.js';
import { PLUGIN_ADMIN_ENDPOINT_POLICIES } from '../packages/server/src/plugin-admin-http.js';
import { SESSION_ENDPOINT_POLICIES } from '../packages/server/src/routes/session-routes.js';
import { constrainAnswerInput, generateOpenApi, type HttpOperation } from './openapi.js';

export const UI_HTTP_OPERATIONS: HttpOperation[] = [
  { method: 'GET', path: '/projects/:id/ui', operationId: 'getUiDirectory', response: 'Directory' },
  { method: 'GET', path: '/projects/:id/ui/events', operationId: 'observeUiDirectory', response: 'RegistryChange', streamPacket: 'RegistryChange' },
  { method: 'GET', path: '/projects/:id/ui/assets/:owner/:contribution/:generation/:asset/:digest', operationId: 'getUiAsset', response: 'BinaryAsset', responseMediaTypes: ['text/javascript', 'text/css', 'image/png', 'image/jpeg', 'image/webp', 'font/woff2'], errorStatuses: [400, 401, 403, 404, 410, 500] },
  { method: 'POST', path: '/projects/:id/ui/commands', operationId: 'executeUiCommand', request: 'CommandInput', bodyRequired: true, response: 'CommandResult' },
  { method: 'POST', path: '/api/plugins/actions', operationId: 'configureUiExtension', request: 'ConfigureInput', bodyRequired: true, response: 'ConfigureResult',
    errorStatuses: [400, 401, 403, 404, 409, 413, 429, 500, 504],
    errorSchemas: { 400: 'ConfigureRequestError', 401: 'ConfigureError', 403: 'ConfigureError', 404: 'ConfigureError', 409: 'ConfigureError', 429: 'ConfigureError', 500: 'ConfigureError', 504: 'ConfigureError' },
    parameters: [
    { name: 'X-Cortx-UI-Contribution', in: 'header', required: true, schema: { type: 'string' }, description: 'Current web.extension canonical contribution identity.' },
    { name: 'X-Cortx-UI-Generation', in: 'header', required: true, schema: { type: 'integer', minimum: 1 }, description: 'Existing lease generation; the Server applies original configure revision CAS.' },
  ] },
  { method: 'POST', path: '/sessions/:id/answer', operationId: 'answerUiInteraction', request: 'AnswerInput', bodyRequired: true, response: 'SessionCommand', commandHeaders: true },
];
export function generateUiOpenApi() {
  const policies = [...UI_ENDPOINT_POLICIES, ...PLUGIN_ADMIN_ENDPOINT_POLICIES, ...SESSION_ENDPOINT_POLICIES];
  for (const operation of UI_HTTP_OPERATIONS) if (!policies.some(route => route.method === operation.method && route.path === operation.path)) throw new Error(`Unregistered UI route: ${operation.path}`);
  const api = generateOpenApi({ typeFile: resolve(import.meta.dir, 'ui-api-types.ts'), typeName: 'UiHttpSchemas', title: 'Cortx trusted UI host and finite interaction API', operations: UI_HTTP_OPERATIONS });
  constrainAnswerInput(api);
  return api;
}
if (import.meta.main) {
  if (!process.argv[2]) throw new Error('Usage: bun scripts/generate-ui-openapi.ts <output.json>');
  await writeFile(resolve(process.argv[2]), `${JSON.stringify(generateUiOpenApi(), null, 2)}\n`);
}
