import type { RuntimeSessionInfo } from '@cortx-ai/runtime';

/** Complete Host DTO; tests override only the facts relevant to their scenario. */
export function sessionInfo(overrides: Partial<RuntimeSessionInfo> & Pick<RuntimeSessionInfo, 'id'>): RuntimeSessionInfo {
  return {
    createdAt: 1,
    lastActivityAt: 1,
    workingDirectory: '/repo',
    model: 'test',
    toolMode: 'none',
    toolProfile: '@cortx-ai/workspace-tools/none',
    pluginGeneration: 'fixture',
    approvalMode: 'interactive',
    capabilities: { skills: true, subAgents: true, approval: true },
    runtimeIncarnation: 'fixture',
    projectionAsOfSequence: 0,
    eventRetention: { oldestAvailableSequence: null, lastAvailableSequence: 0 },
    runPhase: overrides.isRunning ? 'running' : 'idle',
    sessionHealth: 'healthy',
    resumable: false,
    acceptsPrompt: !overrides.isRunning,
    pendingInteraction: null,
    queuedInputs: [],
    isRunning: false,
    eventCount: 0,
    ...overrides,
  };
}
