import {
  AGENT_LIFECYCLE,
  AGENT_TOOL,
  RUNTIME_TOOL_PROFILE,
  RUNTIME_COMMAND,
  defineContributionBinding,
  defineCortxPlugin,
  defineLifecycle,
  defineLifecycleFactory,
  defineTool,
  defineToolFactory,
  parseCortxContributionReference,
  type CortxPluginContext,
  type ProjectContributionMap,
  type ProjectContributionType,
} from '../src/index';
import type { ManifestContributionDescriptor } from '@nerax-ai/plugin';
// @ts-expect-error descriptor wrappers are removed, not retained as compatibility aliases.
import { defineCortxContributionDescriptor } from '../src/index';
void defineCortxContributionDescriptor;

const toolFactory = defineToolFactory((_options, host) => {
  host.defer(() => undefined, 'typed-tool');
  return defineTool({
    name: 'typed_tool',
    inputSchema: {},
    execute: async () => ({ success: true }),
  });
});

const policyFactory = defineLifecycleFactory(() =>
  defineLifecycle({
    beforeToolCall() {
      return { action: 'allow' };
    },
  }),
);

const toolBinding = defineContributionBinding(AGENT_TOOL, 'typed-tool', toolFactory);
const policyBinding = defineContributionBinding(AGENT_LIFECYCLE, 'typed-policy', policyFactory);

declare const ctx: CortxPluginContext;
ctx.bind(toolBinding);
ctx.bind(policyBinding);

const descriptor = {
  id: 'typed-tool',
  displayName: 'Typed tool',
  executable: true,
  schema: { fields: [{ name: 'label', type: 'string' }] },
} satisfies ManifestContributionDescriptor;

const profile = {
  id: 'read-only',
  displayName: 'Read only',
  executable: false,
  tools: ['@cortx-ai/workspace-tools/read'],
} satisfies ManifestContributionDescriptor;
void descriptor;
void profile;

const commandBinding = defineContributionBinding(RUNTIME_COMMAND, 'inspect', (_options, host) => ({
  name: '/inspect', description: 'Inspect',
  handler(args, invocation) {
    const text: string = args;
    const signal: AbortSignal | undefined = invocation.signal;
    host.defer(() => undefined);
    void text; void signal;
    // @ts-expect-error callback input is inferred as string, not any.
    const number: number = args;
    void number;
  },
}));
ctx.bind(commandBinding);
// @ts-expect-error commands are not tools.
ctx.bind({ ...commandBinding, type: AGENT_TOOL });
// @ts-expect-error removed TUI-only commands are not a Cortx contribution.
defineContributionBinding('tui.command', 'old', () => ({ name: '/old', description: '', handler() {} }));
// @ts-expect-error command factory must produce a handler, not a tool.
defineContributionBinding(RUNTIME_COMMAND, 'wrong', toolFactory);

parseCortxContributionReference('@cortx-ai/workspace-tools/read');

type ProjectProvider = ProjectContributionMap['provider'];
type ProjectTool = ProjectContributionMap[typeof AGENT_TOOL];
const projectTypes: ProjectContributionType[] = [AGENT_TOOL, RUNTIME_TOOL_PROFILE, 'provider'];
void (null as unknown as ProjectProvider);
void (null as unknown as ProjectTool);
void projectTypes;

// @ts-expect-error policy factories cannot be bound as agent.tool contributions.
defineContributionBinding(AGENT_TOOL, 'wrong-policy', policyFactory);

defineCortxPlugin({
  manifest: {
    manifestVersion: 1,
    id: '@test/typed-context',
    name: 'Typed context',
    version: '1.0.0',
    runtime: { main: 'dist/index.js' },
    contributes: {
      [AGENT_TOOL]: [{ id: 'wrong-policy', executable: true }],
    },
  },
  setup(ctx) {
    const exactContext: CortxPluginContext = ctx;
    void exactContext;
    // @ts-expect-error setup ctx rejects a session-policy factory bound as agent.tool.
    ctx.bind({ type: AGENT_TOOL, id: 'wrong-policy', factory: policyFactory });
  },
});
