import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentsController, AgentsControllerSnapshot } from '@cortx-ai/client';
import { ChildAgentsHub, SessionChildActivitySummary } from '../src/features/agents/ChildAgentsHub.js';

describe('U11 Child Agent Web surfaces', () => {
  test('renders independent child status, attention, budgets, message, interrupt and navigation controls', () => {
    const html = renderToStaticMarkup(
      <ChildAgentsHub
        controller={controller()}
        snapshot={snapshot()}
        projectId="project-1"
        parentSession={parentSession()}
        model="test"
        onNavigate={() => undefined}
        onClose={() => undefined}
      />,
    );

    expect(html).toContain('Parallel agents');
    expect(html).toContain('Needs attention');
    expect(html).toContain('1,200 / 4,000 tokens');
    expect(html).toContain('Open child conversation');
    expect(html).toContain('Message child');
    expect(html).toContain('Interrupt');
    expect(html).toContain('Create child Session');
    expect(html).not.toContain('parent timeline message');
  });

  test('shows parallel activity without opening or stealing focus', () => {
    const html = renderToStaticMarkup(<SessionChildActivitySummary children={snapshot().children} onOpen={() => undefined} />);
    expect(html).toContain('1 child needs attention');
    expect(html).toContain('1 running');
    expect(html).toContain('Review auth');
  });

  test('does not expose children cached for a different parent Session', () => {
    const html = renderToStaticMarkup(
      <ChildAgentsHub
        controller={controller()}
        snapshot={{ ...snapshot(), parentSessionId: 'session-previous' }}
        projectId="project-1"
        parentSession={parentSession()}
        model="test"
        onNavigate={() => undefined}
        onClose={() => undefined}
      />,
    );

    expect(html).toContain('No child Sessions yet');
    expect(html).not.toContain('Review auth');
    expect(html).not.toContain('Message child');
  });
});

function controller() {
  return {
    createChildSession: async () => ({}), messageChild: async () => ({}), interruptChild: async () => ({}),
    loadChildren: async () => [], loadContext: async () => ({}), selectChild: () => undefined,
  } as unknown as AgentsController;
}

function snapshot(): AgentsControllerSnapshot {
  return {
    revision: 1,
    phase: 'ready',
    error: null,
    parentSessionId: 'session-1',
    selectedChildSessionId: 'session-child',
    context: null,
    catalog: null,
    children: [{
      schemaVersion: 2, sessionId: 'session-child', projectId: 'project-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a', title: 'Review auth', state: 'active', pinned: false, revision: 3, createdAt: 1, updatedAt: 2,
      lineage: { parentSessionId: 'session-1' }, effectiveConfiguration: {},
      childWork: {
        schemaVersion: 1, parentSessionId: 'session-1', rootSessionId: 'session-1', depth: 1, actorId: 'child-1', delegatedByActorId: 'human-1', delegationChain: ['human-1'], prompt: 'Review auth',
        status: 'attention_required', attention: true, progress: { completed: 2, total: 3, label: 'Testing' },
        budget: { maxDepth: 4, maxChildren: 8, maxConcurrentChildren: 4, maxTokens: 4_000, maxTimeMs: 60_000, consumedTokens: 1_200, elapsedMs: 10_000 },
        delegation: { workspaceRoot: '/workspace', capabilities: ['workspace.read'], models: ['test'], tools: ['readFile'], skills: ['review'], egressDestinations: [], permissionProfile: 'standard' },
        messages: [], stopReason: { code: 'token_budget', message: 'Needs attention', retryable: true },
      },
    }, {
      schemaVersion: 2, sessionId: 'session-running', projectId: 'project-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a', title: 'Tests', state: 'active', pinned: false, revision: 2, createdAt: 1, updatedAt: 2,
      lineage: { parentSessionId: 'session-1' }, effectiveConfiguration: {},
      childWork: {
        schemaVersion: 1, parentSessionId: 'session-1', rootSessionId: 'session-1', depth: 1, actorId: 'child-2', delegatedByActorId: 'human-1', delegationChain: ['human-1'], prompt: 'Test', status: 'running', attention: false, progress: { completed: 1, total: 2 },
        budget: { maxDepth: 4, maxChildren: 8, maxConcurrentChildren: 4, maxTokens: 4_000, maxTimeMs: 60_000, consumedTokens: 500, elapsedMs: 5_000 },
        delegation: { workspaceRoot: '/workspace', capabilities: ['workspace.read'], models: ['test'], tools: [], skills: [], egressDestinations: [], permissionProfile: 'standard' }, messages: [],
      },
    }],
  };
}

function parentSession() {
  return { schemaVersion: 2 as const, sessionId: 'session-1', projectId: 'project-1', profileId: 'profile-1', ownerPrincipalId: 'principal-a', title: 'Parent', state: 'active' as const, pinned: false, revision: 1, createdAt: 1, updatedAt: 1, lineage: {}, effectiveConfiguration: {} };
}
