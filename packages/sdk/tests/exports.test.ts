import { afterEach, describe, expect, test } from 'bun:test';
import {
  AGENT_RUN_CHECKPOINT_SCHEMA_VERSION,
  AGENT_EXTENSION_BUCKETS,
  AGENT_EVENT_OBSERVER,
  AGENT_LIFECYCLE,
  AGENT_TOOL,
  PROJECT_CONTRIBUTION_TYPES,
  RUNTIME_TOOL_PROFILE,
  appendAgentRuntimeExtension,
  createEmptyAgentRuntimeExtensions,
  definePlugin,
  defineContributionBinding,
  defineContributionFactory,
  defineEventObserver,
  defineEventObserverFactory,
  defineLifecycle,
  defineLifecycleFactory,
  defineTool,
  defineToolFactory,
  parseCortxContributionReference,
  type AgentModelRequestDecision,
  type AgentToolDecision,
  type CortxContributionHostContext,
  type Tool,
} from '../src/index';

import { EffectScope, definePlugin as defineNeraxPlugin } from '@nerax-ai/plugin';

const scopes: EffectScope[] = [];
afterEach(async () => { await Promise.all(scopes.splice(0).map((scope) => scope.close())); });

function testLogger() {
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    scope: () => logger,
    withContext: () => logger,
  };
  return logger;
}

function testHostContext<T>(): CortxContributionHostContext<T> {
  const scope = new EffectScope('sdk-test');
  scopes.push(scope);
  return {
    instanceId: 'test-instance',
    scopeKind: 'session',
    sessionId: 's',
    signal: scope.signal,
    logger: testLogger(),
    abort: (reason) => scope.abort(reason),
    dispose: (_value, reason) => scope.close(reason),
    defer: scope.defer.bind(scope),
    acquire: scope.acquire.bind(scope),
  };
}

describe('sdk exports', () => {
  test('re-exports the single Nerax plugin author entry without a wrapper', () => {
    expect(definePlugin).toBe(defineNeraxPlugin);
  });

  test('extension buckets provide a typed runtime append path', () => {
    const extensions = createEmptyAgentRuntimeExtensions();
    const tool: Tool = {
      name: 'echo',
      inputSchema: {},
      execute: async () => ({ success: true, output: 'ok' }),
    };

    appendAgentRuntimeExtension(extensions, AGENT_TOOL, tool);

    expect(AGENT_EXTENSION_BUCKETS[AGENT_TOOL]).toBe('tools');
    expect(extensions.tools).toEqual([tool]);
  });

  test('policy decisions remain hook-specific exported types', () => {
    const modelDecision: AgentModelRequestDecision = { action: 'rewriteTools', tools: [] };
    const toolDecision: AgentToolDecision = { action: 'shortCircuit', result: 'cached' };

    expect(AGENT_EXTENSION_BUCKETS[AGENT_LIFECYCLE]).toBe('lifecycle');
    expect(modelDecision.action).toBe('rewriteTools');
    expect(toolDecision.action).toBe('shortCircuit');
  });

  test('declarative descriptors and executable bindings do not redeclare metadata', async () => {
    const descriptor = ({
      id: 'factory-echo',
      displayName: 'Factory echo',
      executable: true,
      schema: { fields: [{ name: 'prefix', type: 'string', default: '>' }] },
    });
    const toolFactory = defineToolFactory((_options, host) => {
      host.defer(() => undefined, 'echo');
      return defineTool({
        name: 'factoryEcho',
        inputSchema: {},
        execute: async () => ({ success: true, output: 'factory' }),
      });
    });
    const binding = defineContributionBinding(AGENT_TOOL, descriptor.id, toolFactory);
    const genericFactory = defineContributionFactory(AGENT_TOOL, toolFactory);

    expect(Object.keys(binding).sort()).toEqual(['factory', 'id', 'type']);
    expect((await genericFactory({}, testHostContext())).name).toBe('factoryEcho');
  });

  test('project types include Cortx, metadata-only profile, and Synax contributions', () => {
    expect(PROJECT_CONTRIBUTION_TYPES).toContain(AGENT_TOOL);
    expect(PROJECT_CONTRIBUTION_TYPES).toContain(RUNTIME_TOOL_PROFILE);
    expect(PROJECT_CONTRIBUTION_TYPES).toContain('provider');
    expect(PROJECT_CONTRIBUTION_TYPES).toContain('dispatcher');
    expect(PROJECT_CONTRIBUTION_TYPES).toContain('endpoint');
    expect(PROJECT_CONTRIBUTION_TYPES).toContain('api');
  });

  test('canonical references reject short and malformed names', () => {
    expect(parseCortxContributionReference('@cortx-ai/workspace-tools/read')).toEqual({
      pluginId: '@cortx-ai/workspace-tools',
      contributionId: 'read',
      canonicalId: '@cortx-ai/workspace-tools/read',
    });
    expect(() => parseCortxContributionReference('read')).toThrow('must be canonical');
    expect(() => parseCortxContributionReference('../workspace-tools/read')).toThrow('must be canonical');
  });

  test('factory helpers preserve narrowed host contexts and value types', async () => {
    const policyFactory = defineLifecycleFactory(() =>
      defineLifecycle({
        beforeModelRequest() {
          return { action: 'rewriteTools', tools: [] };
        },
      }),
    );
    const observerFactory = defineEventObserverFactory(() =>
      defineEventObserver({
        onAgentEvent() {},
      }),
    );

    expect(
      await (await policyFactory({}, testHostContext())).beforeModelRequest?.({
        sessionId: 's',
        iteration: 1,
        messages: [],
        tools: [],
      }),
    ).toMatchObject({ action: 'rewriteTools', tools: [] });
    expect(typeof (await observerFactory({}, testHostContext())).onAgentEvent).toBe('function');
    expect(AGENT_EVENT_OBSERVER).toBe('agent.eventObserver');
    expect(AGENT_RUN_CHECKPOINT_SCHEMA_VERSION).toBe(1);
  });
});
