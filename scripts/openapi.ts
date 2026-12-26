import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { buildGenerator, getProgramFromFiles, type Definition } from 'typescript-json-schema';

export const OPENAPI_GENERATOR_VERSION = 'cortx-http/2 + typescript-json-schema/0.68.0';

export interface HttpOperation {
  method: string;
  path: string;
  operationId: string;
  response: string;
  status?: number;
  request?: string;
  bodyRequired?: boolean;
  commandHeaders?: boolean;
  parameters?: HttpParameter[];
  streamPacket?: string;
  responseMediaTypes?: readonly string[];
  errorStatuses?: readonly number[];
  /** Existing route-specific error envelope; unspecified statuses stay portable. */
  errorSchemas?: Readonly<Record<number, string>>;
}

export interface HttpParameter {
  name: string;
  in: 'path' | 'header' | 'query';
  required: boolean;
  description?: string;
  schema: { type: 'string' | 'integer' | 'boolean'; enum?: Array<string | boolean>; minimum?: number; pattern?: string };
}

interface JsonContent {
  'application/json': { schema: { $ref: string } };
}
interface StreamContent {
  'text/event-stream': { schema: { type: 'string' }; 'x-sse-json-packet': { $ref: string } };
}
interface BinaryContent { [mediaType: string]: { schema: { type: 'string'; format: 'binary' } }; }
export interface OpenApiOperation {
  operationId: string;
  summary: string;
  parameters: HttpParameter[];
  requestBody?: { required: boolean; content: JsonContent };
  responses: Record<string, { description: string; content: JsonContent | StreamContent | BinaryContent }>;
}

/** Generate JSON schemas with the compiler, not a second hand-maintained DTO schema. */
export function generateOpenApi(options: {
  typeFile: string;
  typeName: string;
  title: string;
  operations: readonly HttpOperation[];
}) {
  const program = getProgramFromFiles([resolve(options.typeFile)], {
    strict: true,
    skipLibCheck: true,
    esModuleInterop: true,
    module: 'ESNext',
    moduleResolution: 'bundler',
    target: 'ES2022',
    types: ['bun-types'],
    // Runtime imports the SDK by package name; use that same current source
    // symbol graph rather than emitting a second copy from stale build output.
    paths: {
      '@cortx-ai/sdk': [resolve(import.meta.dir, '../packages/sdk/src/index.ts')],
      '@cortx-ai/sdk/*': [resolve(import.meta.dir, '../packages/sdk/src/*.ts'), resolve(import.meta.dir, '../packages/sdk/src/*/index.ts')],
    },
  });
  const generator = buildGenerator(program, { required: true, ref: true, aliasRef: false });
  if (!generator) throw new Error('Cannot generate HTTP schemas from source types');
  const schema = generator.getSchemaForSymbol(options.typeName);
  // Compiler definitions and root aliases must not overwrite one another:
  // an alias named Error can otherwise replace Error with its own $ref.
  const definitions = { ...schema.definitions };
  const rootKeys = new Map<string, string>();
  for (const [name, value] of Object.entries(schema.properties ?? {})) {
    let key = name;
    if (Object.hasOwn(definitions, key)) {
      key = `HttpSchema.${name}`;
      while (Object.hasOwn(definitions, key)) key = `HttpSchema.${key}`;
    }
    definitions[key] = value;
    rootKeys.set(name, key);
  }
  const names = new Map(
    Object.keys(definitions).map((name) => [
      name,
      /^[a-zA-Z0-9._-]+$/.test(name)
        ? name
        : `${name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)}_${createHash('sha256').update(name).digest('hex').slice(0, 12)}`,
    ]),
  );
  if (new Set(names.values()).size !== names.size) throw new Error('Generated component name collision');
  const components: Record<string, Definition> = Object.fromEntries(
    Object.entries(definitions).map(([name, value]) => [
      names.get(name)!,
      JSON.parse(
        JSON.stringify(value, (key, entry) => {
          if (key !== '$ref' || typeof entry !== 'string' || !entry.startsWith('#/definitions/')) return entry;
          const target = decodeURIComponent(entry.slice('#/definitions/'.length))
            .replaceAll('~1', '/')
            .replaceAll('~0', '~');
          const normalized = names.get(target);
          if (!normalized) throw new Error(`Unresolved generated reference: ${entry}`);
          return `#/components/schemas/${normalized}`;
        }),
      ),
    ]),
  );
  const ref = (name: string) => {
    const normalized = names.get(rootKeys.get(name) ?? name);
    if (!normalized || !Object.hasOwn(components, normalized)) throw new Error(`Missing generated schema: ${name}`);
    return { $ref: `#/components/schemas/${normalized}` };
  };
  const json = (name: string) => ({ 'application/json': { schema: ref(name) } });
  const paths: Record<string, Record<string, OpenApiOperation>> = {};
  const ids = new Set<string>();
  for (const operation of options.operations) {
    if (ids.has(operation.operationId)) throw new Error(`Duplicate operation: ${operation.operationId}`);
    ids.add(operation.operationId);
    const path = operation.path.replace(/:([\w]+)/g, '{$1}');
    const method = operation.method.toLowerCase();
    paths[path] ??= {};
    if (paths[path][method]) throw new Error(`Duplicate HTTP operation: ${method} ${path}`);
    paths[path][method] = {
      operationId: operation.operationId,
      summary: operation.operationId,
      parameters: [...path.matchAll(/\{(\w+)\}/g)]
        .map<HttpParameter>(([, name]) => ({
          name,
          in: 'path',
          required: true,
          schema: { type: 'string' },
        }))
        .concat(
          operation.commandHeaders
            ? [
                {
                  name: 'Idempotency-Key',
                  in: 'header',
                  required: false,
                  schema: { type: 'string' },
                  description: 'Command identity; a JSON commandId takes precedence.',
                },
                {
                  name: 'If-Runtime-Incarnation',
                  in: 'header',
                  required: false,
                  schema: { type: 'string' },
                  description:
                    'Reject a command for a different Runtime incarnation; JSON expectedRuntimeIncarnation takes precedence.',
                },
              ]
            : [],
        )
        .concat(operation.parameters ?? []),
      ...(operation.request
        ? { requestBody: { required: operation.bodyRequired ?? false, content: json(operation.request) } }
        : {}),
      responses: {
        [operation.status ?? 200]: {
          description: 'Success',
          content: operation.responseMediaTypes
            ? Object.fromEntries(operation.responseMediaTypes.map(mediaType => [mediaType, { schema: { type: 'string' as const, format: 'binary' as const } }]))
            : operation.streamPacket
            ? { 'text/event-stream': { schema: { type: 'string' }, 'x-sse-json-packet': ref(operation.streamPacket) } }
            : json(operation.response),
        },
        ...Object.fromEntries(
          (operation.errorStatuses ?? [400, 401, 403, 404, 409, 413, 429, 500, 503]).map((status) => [
            status,
            { description: 'Typed Server error', content: json(operation.errorSchemas?.[status] ?? 'Error') },
          ]),
        ),
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: options.title, version: '0.2.0' },
    security: [{ bearerAuth: [] }],
    paths,
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } }, schemas: components },
  };
}

/** TS optional-never is omitted by the generator; preserve the answer route's exclusive modes. */
export function constrainAnswerInput(api: ReturnType<typeof generateOpenApi>): void {
  const input = api.components.schemas.AnswerInput;
  if (!input) throw new Error('AnswerInput schema is required');
  api.components.schemas.AnswerInput = { allOf: [input, {
    not: { anyOf: [
      { required: ['requestId', 'toolCallId'] }, { required: ['requestId', 'response'] },
      { required: ['answer', 'toolCallId'] }, { required: ['answer', 'response'] },
      { required: ['requestId', 'expectedRequest'] }, { required: ['answer', 'expectedRequest'] },
    ] },
  }] };
}
