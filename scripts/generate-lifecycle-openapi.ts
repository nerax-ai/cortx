import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { EVENT_ENDPOINT_POLICIES } from '../packages/server/src/routes/event-routes.js';
import { SESSION_ENDPOINT_POLICIES } from '../packages/server/src/routes/session-routes.js';
import { RESOURCE_HTTP_OPERATIONS } from './generate-resource-openapi.js';
import { constrainAnswerInput, generateOpenApi, type HttpOperation } from './openapi.js';

export const LIFECYCLE_HTTP_OPERATIONS: HttpOperation[] = [
  // Reuse the same operation and source DTO definitions as the resource contract.
  ...RESOURCE_HTTP_OPERATIONS.filter(operation =>
    ['getSession', 'promptSession', 'resumeSession', 'steerSession', 'followUpSession', 'promoteFollowUp', 'cancelFollowUp', 'abortSession', 'answerSession'].includes(operation.operationId)),
  { method: 'GET', path: '/sessions/feed/baseline', operationId: 'getSessionBaseline', response: 'SessionBaseline' },
  {
    method: 'GET', path: '/sessions/feed', operationId: 'streamSessionFeed', response: 'FeedPacket', streamPacket: 'FeedPacket',
    parameters: [{ name: 'after', in: 'query', required: false, schema: { type: 'string' }, description: 'Opaque runtime-incarnation-bound summary cursor; an expired cursor produces reset-required.' }],
  },
  {
    method: 'GET',
    path: '/sessions/:id/events/history',
    operationId: 'getEventHistory',
    response: 'History',
    parameters: [
      { name: 'format', in: 'query', required: true, schema: { type: 'string', enum: ['envelope'] } },
      ...['after', 'before', 'limit'].map((name) => ({
        name,
        in: 'query' as const,
        required: false,
        schema: { type: 'integer' as const, minimum: name === 'limit' ? 1 : 0 },
      })),
    ],
  },
  {
    method: 'GET',
    path: '/sessions/:id/events',
    operationId: 'streamSessionEvents',
    response: 'StreamPacket',
    streamPacket: 'StreamPacket',
    parameters: [
      { name: 'format', in: 'query', required: true, schema: { type: 'string', enum: ['envelope'] } },
      { name: 'protocol', in: 'query', required: true, schema: { type: 'string', enum: ['frames'] } },
      {
        name: 'after',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 0 },
        description:
          'Durable sequence cursor. In envelope mode this enables replay even with replay=false; transient offsets are not durable cursors.',
      },
      { name: 'replay', in: 'query', required: false, schema: { type: 'boolean' } },
      { name: 'interaction', in: 'query', required: false, schema: { type: 'string', enum: ['finite-v1'] }, description: 'Explicit finite interaction host; ordinary stream subscribers do not provide UI.' },
    ],
  },
];

export function generateLifecycleOpenApi() {
  for (const operation of LIFECYCLE_HTTP_OPERATIONS) {
    if (![...EVENT_ENDPOINT_POLICIES, ...SESSION_ENDPOINT_POLICIES].some((route) => route.method === operation.method && route.path === operation.path)) {
      throw new Error(`Lifecycle contract refers to an unregistered route: ${operation.path}`);
    }
  }
  const api = generateOpenApi({
    typeFile: resolve(import.meta.dir, 'lifecycle-api-types.ts'),
    typeName: 'LifecycleHttpSchemas',
    title: 'Cortx session lifecycle API (envelope transport)',
    operations: LIFECYCLE_HTTP_OPERATIONS,
  });
  constrainAnswerInput(api);
  return api;
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error('Usage: bun scripts/generate-lifecycle-openapi.ts <output.json>');
  await writeFile(resolve(process.argv[2]), `${JSON.stringify(generateLifecycleOpenApi(), null, 2)}\n`);
}
