import { mkdir, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectDomain } from '@cortx-ai/runtime';
import type { RuntimeCommand } from '@cortx-ai/sdk';
import { authorizeWebExtensionAssets } from '../src/web-extension-host';

/** Test-owned author using the original trusted asset and Registry admission. */
export async function createExtensionBrowserFixture(project: ProjectDomain, root: string, deferred = false) {
  const assets = join(root, 'ui-assets');
  await mkdir(assets);
  const built = await Bun.build({
    entrypoints: [fileURLToPath(new URL('../../web/e2e/fixtures/ui-extension.ts', import.meta.url))],
    outdir: assets, naming: 'extension.js', target: 'browser', format: 'esm', minify: true,
  });
  if (!built.success) throw new Error(`Extension fixture build failed: ${built.logs.join('\n')}`);
  await copyFile(fileURLToPath(new URL('../../web/e2e/fixtures/ui-extension.css', import.meta.url)), join(assets, 'theme.css'));
  const state = { calls: 0, abortedCalls: 0, activations: 0, cleanups: 0, configuration: {} as Record<string, unknown>, holdCommands: false };
  await project.register({
    manifest: { manifestVersion: 1, id: 'ui-fixture', name: 'UI fixture', version: '1.0.0', runtime: { main: 'inline' },
      config: { fields: [{ name: 'enabled', type: 'boolean', default: false }] },
      contributes: { 'web.extension': [{ id: 'web', executable: true }], 'runtime.command': [{ id: 'command', executable: true }] } },
    setup(ctx) {
      state.activations++;
      state.configuration = structuredClone(ctx.configuration);
      ctx.effect(() => () => { state.cleanups++; }, 'fixture-cleanup');
      ctx.bind({ type: 'web.extension', id: 'web', factory: () => ({ entry: 'main', items: [
        { id: 'panel', title: 'External panel', kind: 'panel', scope: 'application' },
        { id: 'message', title: 'External message', kind: 'message', match: 'assistant', scope: 'session' },
        { id: 'tool', title: 'External tool', kind: 'tool', match: 'fixture', scope: 'session' },
        { id: 'settings', title: 'External settings', kind: 'settings', scope: 'application' },
      ] }) });
      ctx.bind({ type: 'runtime.command', id: 'command', factory: (): RuntimeCommand => ({ name: '/fixture', description: 'Owned read-only command',
        async handler(_args, call) {
          state.calls++;
          if (!state.holdCommands) return;
          const signal = call.signal!;
          signal.throwIfAborted();
          await new Promise<void>(resolve => {
            signal.addEventListener('abort', () => { state.abortedCalls++; resolve(); }, { once: true });
          });
        },
      }) });
    },
  });
  const grant = await authorizeWebExtensionAssets(project, 'ui-fixture/web', { root: assets, files: [
    { id: 'main', file: 'extension.js', mediaType: 'text/javascript' },
    { id: 'theme', file: 'theme.css', mediaType: 'text/css' },
  ] });
  if (deferred) {
    const mutation = await project.registry.disable('ui-fixture');
    if (!mutation.accepted || (await mutation.operation.wait()).status !== 'succeeded') throw new Error('Could not defer fixture activation');
  }
  return { grant, state };
}
