import { beforeAll, expect, test } from 'bun:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { generateResourceOpenApi } from '../../../scripts/generate-resource-openapi';

let api: ReturnType<typeof generateResourceOpenApi>;
beforeAll(() => {
  // Compile the full resource type graph separately from the contract checks.
  api = generateResourceOpenApi();
}, 30_000);

test('Browser contract describes command identity and root plus explicit wildcard proxy semantics', () => {
  const validator = new Ajv2020({ strict: false, allErrors: true });
  const schemaId = 'https://cortx.test/browser-preview-contract';
  validator.addSchema({ $id: schemaId, components: api.components });
  const create = api.paths['/sessions/{id}/browser-previews']?.post;
  expect(create).toBeDefined();
  expect(create.parameters.map(parameter => parameter.name)).toEqual(['id', 'Idempotency-Key']);
  expect(create.responses['200'].content).toEqual({ 'application/json': { schema: { $ref: '#/components/schemas/BrowserPreviewBinding' } } });
  const input = validator.getSchema(`${schemaId}#/components/schemas/BrowserPreviewInput`)!;
  expect(input({ operationId: 'process-1', url: 'http://127.0.0.1:1234' })).toBe(true);
  for (const value of [
    { operationId: ' ', url: 'http://127.0.0.1:1234' },
    { operationId: 'process-1', url: ' ' },
    { operationId: 'process-1', url: 'http://127.0.0.1:1234', commandId: ' ' },
  ]) expect(input(value)).toBe(false);
  expect(api.paths['/{previewPath}']).toBeUndefined();
  for (const method of ['get', 'head']) {
    expect(api.paths['/']?.[method]).toMatchObject({
      security: [], parameters: [],
      'x-cortx-preview-proxy': { pathTemplate: '{+previewPath}', urlSource: 'binding.proxyUrl', preservesQuery: true },
      servers: [{ url: '{scheme}://{previewId}.{previewHost}', variables: {
        scheme: { default: 'http', enum: ['http', 'https'] },
        previewId: { default: 'issued-preview-token' },
        previewHost: { default: 'preview.localhost:3000' },
      } }],
    });
  }
  expect(api.paths['/'].head.responses['200'].content).toEqual({});
  expect(api.paths['/sessions/{id}/processes'].post.parameters.map(parameter => parameter.name)).toEqual(['id', 'Idempotency-Key']);
  expect(api.paths['/sessions/{id}/operations/{operationId}/cancel'].post.parameters.map(parameter => parameter.name)).toEqual(['id', 'operationId', 'Idempotency-Key']);
  const cursor = api.paths['/sessions/{id}/operations'].get.parameters.find(parameter => parameter.name === 'cursor')!.schema;
  expect(validator.validate(cursor, '0')).toBe(true);
  expect(validator.validate(cursor, '-1')).toBe(false);
  expect(validator.validate(cursor, 'not-a-cursor')).toBe(false);
});
