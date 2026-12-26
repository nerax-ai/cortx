import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CortxHostScope, ProjectDomain } from '@cortx-ai/runtime';
import { RUNTIME_COMMAND, AGENT_TOOL, defineContributionBinding, defineCortxPlugin } from '@cortx-ai/sdk';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { inspectCommand } from './extension-command.js';

const root = mkdtempSync(join(tmpdir(), 'published-command-'));
const domain = new ProjectDomain({
  domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: 'packed-commands',
    root,
    secretsBackend: new MemoryPluginSecretsBackend('packed-commands'),
  }),
});
const owner = new CortxHostScope('packed-commands', 'application');
let calls = 0,
  disposed = 0;
const binding = defineContributionBinding(RUNTIME_COMMAND, 'inspect', (_options, host) => ({
  name: '/inspect',
  description: 'Inspect',
  handler(args, context) {
    const typed: string = args;
    assert.equal(typed, 'packed');
    context.signal?.throwIfAborted();
    calls++;
    void host;
  },
}));
// @ts-expect-error command values cannot be registered as tools.
const wrong: import('@cortx-ai/sdk').CortxContributionBinding<typeof AGENT_TOOL> = binding;
void wrong;

try {
  await domain.register(
    defineCortxPlugin({
      ...inspectCommand,
      setup(ctx) {
        ctx.bind({
          ...binding,
          factory(options, host) {
            host.defer(() => {
              disposed++;
            });
            return binding.factory(options, host);
          },
        });
      },
    }),
  );
  const descriptors = await domain.listContributionDescriptors(RUNTIME_COMMAND);
  assert.equal(descriptors[0]?.canonicalId, '@example/inspect/inspect');
  const [command] = await domain.createCommands(
    descriptors.map((item) => ({ use: item.canonicalId })),
    owner,
    { instanceId: 'packed' },
  );
  await command!.handler('packed', { abort() {} });
  assert.equal(calls, 1);
  const disabled = await domain.registry.disable('@example/inspect');
  assert(disabled.accepted);
  assert.equal((await disabled.operation.wait()).status, 'succeeded');
  await assert.rejects(async () => command!.handler('stale', { abort() {} }));
  assert.equal(calls, 1);
  assert.equal(disposed, 1);
  console.log('published-extension-command-ok: typed author, discovery, execute, revoke, cleanup');
} finally {
  await owner.close();
  await domain.close();
  rmSync(root, { recursive: true, force: true });
}
