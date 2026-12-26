import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMemoryPluginRuntimeDomain,
  createServiceToken,
  MemoryPluginSecretsBackend,
  type ManagerMutationResult,
} from '@nerax-ai/plugin';
import * as sdk from '@cortx-ai/sdk';
import { CortxHostScope } from '../src/host-scope.js';
import { ProjectDomain } from '../src/project-domain.js';

const owners: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of owners.splice(0).reverse()) await close();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cortx-commands-'));
  const project = new ProjectDomain({
    managerOptions: { authorizeService: (request) => request.tokenId === 'commands.source' },
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: crypto.randomUUID(),
      root,
      secretsBackend: new MemoryPluginSecretsBackend('commands'),
    }),
  });
  owners.push(async () => {
    await project.close();
    rmSync(root, { recursive: true, force: true });
  });
  const scope = new CortxHostScope('commands', 'application');
  owners.push(() => scope.close());
  return { project, scope };
}
const context = { instanceId: 'headless' };
const invocation = { abort() {} };
async function settle(mutation: ManagerMutationResult) {
  if (!mutation.accepted) throw new Error('Unexpected revision conflict');
  expect((await mutation.operation.wait()).status).toBe('succeeded');
}
function command(id: string, name: string, calls: string[], cleanup: string[] = []) {
  return sdk.defineCortxPlugin({
    manifest: {
      manifestVersion: 1,
      id,
      name: id,
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: { 'runtime.command': [{ id: 'command', executable: true }] },
    },
    setup(ctx) {
      ctx.bind(
        sdk.defineContributionBinding('runtime.command', 'command', (_options, host) => {
          host.defer(() => {
            cleanup.push(id);
          });
          return {
            name,
            description: id,
            handler(args, call) {
              expect(call.signal?.aborted).toBe(false);
              calls.push(`${id}:${args}`);
            },
          };
        }),
      );
    },
  });
}

test('headless discovers and invokes the same command contribution without a UI registry', async () => {
  expect(sdk.RUNTIME_COMMAND).toBe('runtime.command');
  const { project, scope } = fixture();
  const calls: string[] = [];
  await project.register(command('second', '/second', calls));
  await project.register(command('first', '/first', calls));
  const descriptors = await project.listContributionDescriptors('runtime.command');
  expect(descriptors.map((item) => item.canonicalId)).toEqual(['first/command', 'second/command']);
  const commands = await project.createCommands(
    descriptors.map((item) => ({ use: item.canonicalId })),
    scope,
    context,
  );
  await commands[0]!.handler('value', invocation);
  expect(calls).toEqual(['first:value']);
});

test('command snapshot preserves selection order and rejects conflicting names with sources', async () => {
  const { project, scope } = fixture();
  await project.register(command('a', '/same', []));
  await project.register(command('b', '/same', []));
  await expect(project.createCommands([{ use: 'a/command' }, { use: 'b/command' }], scope, context)).rejects.toThrow(
    'Duplicate command /same: a/command, b/command',
  );
  expect(scope.ownedEffectCount).toBe(0);
  await project.register(command('c', '/other', []));
  expect(
    (await project.createCommands([{ use: 'c/command' }, { use: 'a/command' }], scope, context)).map((c) => c.name),
  ).toEqual(['/other', '/same']);
});

test('disable revokes retained command handlers and cleanup; enable requires a fresh value', async () => {
  const { project, scope } = fixture();
  const calls: string[] = [],
    cleanup: string[] = [];
  await project.register(command('reload', '/reload', calls, cleanup));
  const [old] = await project.createCommands([{ use: 'reload/command' }], scope, context);
  await old!.handler('one', invocation);
  await settle(await project.registry.disable('reload'));
  await expect(Promise.resolve().then(() => old!.handler('stale', invocation))).rejects.toThrow();
  expect(cleanup).toEqual(['reload']);
  await settle(await project.registry.enable('reload'));
  const [fresh] = await project.createCommands([{ use: 'reload/command' }], scope, context);
  await fresh!.handler('two', invocation);
  expect(calls).toEqual(['reload:one', 'reload:two']);
  await scope.close();
  await expect(Promise.resolve().then(() => fresh!.handler('closed', invocation))).rejects.toThrow();
});

test('required dependency loss invalidates old handlers; optional access remains live without duplicate state', async () => {
  const { project, scope } = fixture();
  const token = createServiceToken<{ value: string }>('commands.source');
  const seen: string[] = [];
  const consumer = (id: string, required: boolean) =>
    sdk.defineCortxPlugin({
      manifest: {
        manifestVersion: 1,
        id,
        name: id,
        version: '1.0.0',
        runtime: { main: 'inline' },
        services: required ? { required: [token.id] } : { optional: [token.id] },
        contributes: { 'runtime.command': [{ id: 'read', executable: true }] },
      },
      setup(ctx) {
        ctx.bind(
          sdk.defineContributionBinding('runtime.command', 'read', () => ({
            name: id,
            description: id,
            handler() {
              seen.push((required ? ctx.resolve(token) : ctx.optional(token))?.value ?? 'missing');
            },
          })),
        );
      },
    });
  await project.register(consumer('optional', false));
  const [optional] = await project.createCommands([{ use: 'optional/read' }], scope, context);
  await optional!.handler('', invocation);
  await project.register(
    sdk.defineCortxPlugin({
      manifest: {
        manifestVersion: 1,
        id: 'source',
        name: 'source',
        version: '1.0.0',
        runtime: { main: 'inline' },
        services: { provided: [token.id] },
      },
      setup(ctx) {
        ctx.provide(token, { value: 'available' });
      },
    }),
  );
  await project.register(consumer('required', true));
  const [required] = await project.createCommands([{ use: 'required/read' }], scope, context);
  await optional!.handler('', invocation);
  await required!.handler('', invocation);
  await settle(await project.registry.disable('source'));
  await expect(Promise.resolve().then(() => required!.handler('', invocation))).rejects.toThrow();
  await optional!.handler('', invocation);
  await settle(await project.registry.enable('source'));
  const [restored] = await project.createCommands([{ use: 'required/read' }], scope, context);
  await restored!.handler('', invocation);
  expect(seen).toEqual(['missing', 'available', 'available', 'missing', 'available']);
});

test('partial assembly failure cleans resources and caller cancellation does not execute a handler', async () => {
  const { project, scope } = fixture();
  const calls: string[] = [],
    cleanup: string[] = [];
  await project.register(command('first', '/first', calls, cleanup));
  await expect(
    project.createCommands([{ use: 'first/command' }, { use: 'missing/command' }], scope, context),
  ).rejects.toThrow();
  expect(cleanup).toEqual(['first']);
  const [ready] = await project.createCommands([{ use: 'first/command' }], scope, context);
  await expect(
    Promise.resolve().then(() =>
      ready!.handler('', { ...invocation, signal: AbortSignal.abort(new Error('cancelled')) }),
    ),
  ).rejects.toThrow('cancelled');
  expect(calls).toEqual([]);
});

test('failed assembly retains cleanup failures on the caller scope until retry succeeds', async () => {
  const { project, scope } = fixture();
  let attempts = 0;
  await project.register(
    sdk.defineCortxPlugin({
      manifest: {
        manifestVersion: 1,
        id: 'cleanup',
        name: 'cleanup',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: { 'runtime.command': [{ id: 'command', executable: true }] },
      },
      setup(ctx) {
        ctx.bind(
          sdk.defineContributionBinding('runtime.command', 'command', (_options, host) => {
            host.defer(() => {
              if (++attempts === 1) throw new Error('try cleanup again');
            });
            return { name: '/cleanup', description: '', handler() {} };
          }),
        );
      },
    }),
  );
  await expect(
    project.createCommands([{ use: 'cleanup/command' }, { use: 'missing/command' }], scope, context),
  ).rejects.toThrow('Command assembly and cleanup failed');
  expect(scope.ownedEffectCount).toBe(1);
  await scope.close();
  expect(attempts).toBe(2);
  expect(scope.ownedEffectCount).toBe(0);
});
