import { RUNTIME_COMMAND, defineContributionBinding, defineCortxPlugin } from '@cortx-ai/sdk';

/** The same Extension can be selected by a headless ProjectDomain or a TUI host. */
export const inspectCommand = defineCortxPlugin({
  manifest: {
    manifestVersion: 1,
    id: '@example/inspect',
    name: 'Inspect',
    version: '1.0.0',
    runtime: { main: 'dist/index.js' },
    contributes: { [RUNTIME_COMMAND]: [{ id: 'inspect', executable: true }] },
  },
  setup(ctx) {
    ctx.bind(
      defineContributionBinding(RUNTIME_COMMAND, 'inspect', (_options, host) => ({
        name: '/inspect',
        description: 'Log the selected workspace',
        handler(_args, invocation) {
          invocation.signal?.throwIfAborted();
          host.logger.info(host.workingDirectory ?? 'No workspace selected');
        },
      })),
    );
  },
});
