import { beforeAll, expect, test } from 'bun:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { fileURLToPath } from 'node:url';
import { generateResourceOpenApi, WORKSPACE_HTTP_OPERATIONS } from '../../../scripts/generate-resource-openapi.js';
import { startWorkbenchFixture } from './workbench-browser-fixture.js';

let api: ReturnType<typeof generateResourceOpenApi>;
let schemas: Ajv2020;
beforeAll(() => {
  api = generateResourceOpenApi();
  schemas = new Ajv2020({ strict: false, allErrors: true });
  schemas.addSchema({ $id: 'https://cortx.test/workspace', components: api.components });
}, 30_000);
function validate(name: string, value: unknown) {
  const check = schemas.getSchema(`https://cortx.test/workspace#/components/schemas/${name}`)!;
  expect(check, name).toBeDefined();
  expect(check(value), JSON.stringify(check.errors)).toBe(true);
}

test('workspace source contract requires a revision and preserves empty/raw text', () => {
  expect(WORKSPACE_HTTP_OPERATIONS).toHaveLength(4);
  const operation = api.paths['/sessions/{id}/workspace/save']!.post!;
  expect(operation.parameters.some((item) => item.name === 'If-Runtime-Incarnation')).toBe(false);
  const check = schemas.getSchema('https://cortx.test/workspace#/components/schemas/WorkspaceSaveInput')!;
  expect(check({ path: 'file.txt', content: '', expectedRevision: 'old' })).toBe(true);
  expect(check({ path: 'file.txt', content: '' })).toBe(false);
  expect(check({ path: 'file.txt', content: '', expectedRevision: '' })).toBe(false);
});

test('real workspace HTTP reads, revisioned save and conflict match generated source DTOs', async () => {
  const fixture = await startWorkbenchFixture({
    workspaceProviderModule: fileURLToPath(
      new URL('../../../../cortx-plugins/workspace-tools/dist/index.js', import.meta.url),
    ),
  });
  const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });
  try {
    const { sessionId } = await fixture.request('/sessions', post({ workingDirectory: fixture.workspace }));
    await fixture.request(
      `/projects/${fixture.projectId}/sessions`,
      post({ commandId: crypto.randomUUID(), sessionId, title: 'Workspace contract', expectedProjectRevision: 1 }),
    );
    const base = `/sessions/${sessionId}/workspace`;
    validate('WorkspacePage', await fixture.request(base));
    validate('WorkspacePreview', await fixture.request(`${base}/preview?path=example.txt`));
    const original = await fixture.request(`${base}/download?path=example.txt`);
    validate('WorkspaceDownload', original);
    const input = {
      commandId: crypto.randomUUID(),
      path: 'example.txt',
      content: '{  "x": 1 }\r\n',
      expectedRevision: original.revision,
    };
    validate('WorkspaceSaveInput', input);
    validate('WorkspaceMutation', await fixture.request(`${base}/save`, post(input)));
    const saved = await fixture.request(`${base}/download?path=example.txt`);
    validate('WorkspaceDownload', saved);
    expect(Buffer.from(saved.contentBase64, 'base64').toString()).toBe(input.content);
    const conflict = await fetch(`${fixture.baseURL}${base}/save`, {
      ...post({ ...input, commandId: crypto.randomUUID() }),
      headers: { Authorization: `Bearer ${fixture.apiKey}`, 'Content-Type': 'application/json' },
    });
    expect(conflict.status).toBe(409);
    const error = await conflict.json();
    validate('Error', error);
    expect(error.error.code).toBe('revision_conflict');
  } finally {
    await fixture.close();
  }
});
