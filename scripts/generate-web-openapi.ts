import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { generateResourceOpenApi } from './generate-resource-openapi';
import { generateLifecycleOpenApi } from './generate-lifecycle-openapi';
import { generateUiOpenApi } from './generate-ui-openapi';
import type { OpenApiOperation } from './openapi';

type WebOperation = OpenApiOperation & { 'x-cortx-ui-contribution-contract'?: OpenApiOperation };

/** A publication bundle of the three existing contracts, not another wire protocol. */
export function generateWebOpenApi() {
  const resources = generateResourceOpenApi();
  const api = { ...resources, info: { ...resources.info, title: 'Cortx Web consumption API' },
    paths: resources.paths as Record<string, Record<string, WebOperation>> };
  for (const [namespace, source] of [['Lifecycle', generateLifecycleOpenApi()], ['Ui', generateUiOpenApi()]] as const) {
    // Each compiler invocation can use the same local component name for a
    // different type. Keep its reference graph intact instead of merging names.
    const copy = JSON.parse(JSON.stringify(source, (key, value) =>
      key === '$ref' && typeof value === 'string' && value.startsWith('#/components/schemas/')
        ? value.replace('#/components/schemas/', `#/components/schemas/${namespace}.`) : value,
    )) as typeof source;
    for (const [name, schema] of Object.entries(copy.components.schemas)) api.components.schemas[`${namespace}.${name}`] = schema;
    for (const [path, methods] of Object.entries(copy.paths)) {
      api.paths[path] ??= {};
      for (const [method, operation] of Object.entries(methods)) {
        const existing = api.paths[path][method];
        if (!existing) { api.paths[path][method] = operation; continue; }
        // Lifecycle reuses RESOURCE_HTTP_OPERATIONS and the same source DTOs.
        if (namespace === 'Lifecycle' && existing.operationId === operation.operationId) continue;
        // The ordinary answer contract already carries both finite and legacy modes.
        if (namespace === 'Ui' && path === '/sessions/{id}/answer' && method === 'post') continue;
        if (namespace === 'Ui' && path === '/api/plugins/actions' && method === 'post') {
          existing['x-cortx-ui-contribution-contract'] = operation;
          continue;
        }
        throw new Error(`Unreviewed shared Web contract: ${method} ${path}`);
      }
    }
  }
  const ids = Object.values(api.paths).flatMap(methods => Object.values(methods).map(operation => operation.operationId));
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate Web operation identity');
  return api;
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error('Usage: bun scripts/generate-web-openapi.ts <output.json>');
  await writeFile(resolve(process.argv[2]), `${JSON.stringify(generateWebOpenApi(), null, 2)}\n`);
}
