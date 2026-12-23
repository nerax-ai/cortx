import { expect, test } from 'bun:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { generateWebOpenApi } from './generate-web-openapi';

// Builds three TypeScript programs and compiles every published schema; this
// is a bounded contract integration test, not a five-second unit benchmark.
test('Web publication includes resources, lifecycle and UI without replacing shared authority', () => {
  const api = generateWebOpenApi();
  const operations = Object.values(api.paths).flatMap(methods => Object.values(methods));
  expect(operations).toHaveLength(123);
  expect(new Set(operations.map(operation => operation.operationId)).size).toBe(123);
  expect(api.paths['/sessions/{id}/fork-at'].post.operationId).toBe('forkRuntimeAt');
  expect(api.paths['/sessions/{id}/follow-up/{inputId}/steer'].post.operationId).toBe('promoteFollowUp');
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const schemaId = 'https://cortx.test/web-publication';
  ajv.addSchema({ $id: schemaId, components: api.components });
  for (const name of Object.keys(api.components.schemas)) {
    expect(() => ajv.getSchema(`${schemaId}#/components/schemas/${name}`), name).not.toThrow();
  }
  for (const path of ['/product/feed', '/sessions/feed', '/sessions/{id}/events', '/projects/{id}/ui/events']) {
    expect(api.paths[path].get.responses['200'].content).toHaveProperty('text/event-stream.x-sse-json-packet.$ref');
  }
  const action = api.paths['/api/plugins/actions'].post;
  expect(action.operationId).toBe('manageExtension');
  const scoped = action['x-cortx-ui-contribution-contract'];
  expect(scoped?.operationId).toBe('configureUiExtension');
  expect(scoped?.parameters.filter(parameter => parameter.required).map(parameter => parameter.name)).toEqual(['X-Cortx-UI-Contribution', 'X-Cortx-UI-Generation']);
  expect(api.paths['/sessions/{id}/answer'].post.operationId).toBe('answerSession');
  const answer = api.paths['/sessions/{id}/answer'].post.requestBody!.content['application/json'].schema.$ref;
  const validate = ajv.getSchema(`${schemaId}${answer}`)!;
  expect(validate({ requestId: 'question', answer: { status: 'answered', value: true }, toolCallId: 'other' })).toBe(false);
  expect(api.paths['/'].get).toHaveProperty('x-cortx-preview-proxy');
}, 30_000);
