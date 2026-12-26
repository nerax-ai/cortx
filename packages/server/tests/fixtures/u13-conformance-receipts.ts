import type { PortableActorKind, PortableDelegationHop } from '@cortx-ai/sdk';

export const U13_REQUIRED_ACTOR_CLASSES = [
  'human-creator',
  'administrator',
  'unrelated-principal',
  'delegated-agent',
  'child-agent',
  'automation',
] as const;

export type U13ActorClass = (typeof U13_REQUIRED_ACTOR_CLASSES)[number];

export const U13_REQUIRED_PROTOCOL_CLASSES = ['query', 'mutation', 'stream'] as const;
export type U13ProtocolClass = (typeof U13_REQUIRED_PROTOCOL_CLASSES)[number];

export const U13_REQUIRED_ADAPTERS = ['ui-client-http', 'agent', 'automation'] as const;
export type U13Adapter = (typeof U13_REQUIRED_ADAPTERS)[number];

export interface U13ActorConformanceCase {
  actorClass: U13ActorClass;
  key: string;
  principalId: string;
  actorId: string;
  kind: PortableActorKind;
  admin?: boolean;
  delegationChain?: PortableDelegationHop[];
  ownerAccess: 'allow' | 'deny';
}

export const U13_ACTOR_CONFORMANCE_CASES: readonly U13ActorConformanceCase[] = [
  {
    actorClass: 'human-creator',
    key: 'creator-key',
    principalId: 'principal-a',
    actorId: 'human-creator',
    kind: 'human',
    ownerAccess: 'allow',
  },
  {
    actorClass: 'administrator',
    key: 'admin-key',
    principalId: 'principal-a',
    actorId: 'human-administrator',
    kind: 'human',
    admin: true,
    ownerAccess: 'allow',
  },
  {
    actorClass: 'unrelated-principal',
    key: 'unrelated-key',
    principalId: 'principal-b',
    actorId: 'human-unrelated',
    kind: 'human',
    ownerAccess: 'deny',
  },
  {
    actorClass: 'delegated-agent',
    key: 'agent-key',
    principalId: 'principal-a',
    actorId: 'delegated-agent',
    kind: 'agent',
    delegationChain: [{ actorId: 'human-creator', kind: 'human', capabilities: ['workspace.read', 'workspace.write'] }],
    ownerAccess: 'allow',
  },
  {
    actorClass: 'child-agent',
    key: 'child-agent-key',
    principalId: 'principal-a',
    actorId: 'child-agent-1',
    kind: 'child-agent',
    delegationChain: [
      { actorId: 'human-creator', kind: 'human', capabilities: ['workspace.read', 'workspace.write'] },
      { actorId: 'delegated-agent', kind: 'agent', capabilities: ['workspace.read', 'workspace.write'] },
    ],
    ownerAccess: 'allow',
  },
  {
    actorClass: 'automation',
    key: 'automation-key',
    principalId: 'principal-a',
    actorId: 'automation-1',
    kind: 'automation',
    delegationChain: [{ actorId: 'human-creator', kind: 'human', capabilities: ['workspace.read', 'workspace.write'] }],
    ownerAccess: 'allow',
  },
] as const;

export const U13_ACTOR_PROTOCOL_CONFORMANCE_RECEIPTS = U13_ACTOR_CONFORMANCE_CASES.flatMap((actor) =>
  U13_REQUIRED_PROTOCOL_CLASSES.map((protocolClass) => ({
    actorClass: actor.actorClass,
    protocolClass,
    test: 'packages/server/tests/u13-protocol-conformance.test.ts',
  })),
);

export interface U13VerticalConformanceReceipt {
  policyGroup: string;
  protocolClasses: U13ProtocolClass[];
  tests: string[];
}

export const U13_VERTICAL_CONFORMANCE_RECEIPTS: readonly U13VerticalConformanceReceipt[] = [
  {
    policyGroup: 'UI_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation', 'stream'],
    tests: ['packages/server/tests/ui-host-http.test.ts', 'packages/server/tests/ui-openapi.test.ts'],
  },
  {
    policyGroup: 'ADMIN_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation'],
    tests: ['packages/server/tests/u12-admin-routes.test.ts', 'packages/client/tests/u12-admin-controller.test.ts'],
  },
  {
    policyGroup: 'CATALOG_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation'],
    tests: ['packages/server/tests/server.test.ts'],
  },
  {
    policyGroup: 'CHANGES_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation'],
    tests: ['packages/server/tests/workbench-routes.test.ts', 'packages/client/tests/changes-controller.test.ts'],
  },
  {
    policyGroup: 'CHILD_AGENT_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation'],
    tests: [
      'packages/server/tests/u11-child-agent-routes.test.ts',
      'packages/runtime/tests/u11-child-agent-domain.test.ts',
    ],
  },
  {
    policyGroup: 'EVENT_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'stream'],
    tests: ['packages/server/tests/event-routes.test.ts', 'packages/server/tests/u8-server.test.ts'],
  },
  {
    policyGroup: 'OPERATION_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation'],
    tests: ['packages/server/tests/u9-server.test.ts', 'packages/runtime/tests/u9-process-domain.test.ts'],
  },
  {
    policyGroup: 'ORCHESTRATION_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation'],
    tests: [
      'packages/server/tests/u10-orchestration-routes.test.ts',
      'packages/runtime/tests/u10-orchestration.test.ts',
    ],
  },
  {
    policyGroup: 'PLUGIN_ADMIN_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation', 'stream'],
    tests: ['packages/server/tests/u8-server.test.ts', 'packages/runtime/tests/plugin-admin.test.ts'],
  },
  {
    policyGroup: 'PRODUCT_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation', 'stream'],
    tests: ['packages/server/tests/product-routes.test.ts', 'packages/client/tests/product-controller.test.ts'],
  },
  {
    policyGroup: 'PROTOCOL_ENDPOINT_POLICIES',
    protocolClasses: ['query'],
    tests: ['packages/server/tests/server.test.ts', 'packages/client/tests/u13-profile-runtime.test.ts'],
  },
  {
    policyGroup: 'SERVER_ENDPOINT_POLICIES',
    protocolClasses: ['query'],
    tests: ['packages/server/tests/server.test.ts'],
  },
  {
    policyGroup: 'SESSION_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation'],
    tests: ['packages/server/tests/server.test.ts'],
  },
  {
    policyGroup: 'WORKBENCH_ENDPOINT_POLICIES',
    protocolClasses: ['query', 'mutation'],
    tests: ['packages/server/tests/workbench-routes.test.ts', 'packages/client/tests/workbench-controller.test.ts'],
  },
] as const;

export const U13_ADAPTER_CONFORMANCE_RECEIPTS = [
  {
    adapter: 'ui-client-http',
    useCaseId: 'uc.goal.put',
    test: 'packages/server/tests/u13-protocol-conformance.test.ts',
  },
  { adapter: 'agent', useCaseId: 'uc.goal.put', test: 'packages/server/tests/u13-protocol-conformance.test.ts' },
  { adapter: 'automation', useCaseId: 'uc.goal.put', test: 'packages/server/tests/u13-protocol-conformance.test.ts' },
] as const satisfies readonly { adapter: U13Adapter; useCaseId: string; test: string }[];

export const U13_REQUIRED_RESILIENCE_BEHAVIORS = [
  'lost-response-idempotency',
  'stale-revision',
  'profile-generation-fence',
  'cursor-reset',
  'runtime-incarnation-fence',
  'declared-and-streamed-request-limits',
] as const;

export const U13_RESILIENCE_CONFORMANCE_RECEIPTS = [
  { behavior: 'lost-response-idempotency', test: 'packages/client/tests/product-controller.test.ts' },
  { behavior: 'stale-revision', test: 'packages/server/tests/product-routes.test.ts' },
  { behavior: 'profile-generation-fence', test: 'packages/client/tests/u13-profile-runtime.test.ts' },
  { behavior: 'cursor-reset', test: 'packages/server/tests/product-routes.test.ts' },
  { behavior: 'runtime-incarnation-fence', test: 'packages/server/tests/server.test.ts' },
  { behavior: 'declared-and-streamed-request-limits', test: 'packages/server/tests/server.test.ts' },
] as const;
