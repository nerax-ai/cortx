import { describe, expect, test } from 'bun:test';
import type { ChangesController, ChangesControllerSnapshot } from '@cortx-ai/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChangesView } from '../src/features/changes/ChangesView';
import { ReviewPane } from '../src/features/review/ReviewPane';
import { createDefaultWorkbenchRegistry } from '../src/workbench/contribution-registry';

describe('U8 Changes and Review panes', () => {
  test('same-session panes only display errors from their own operations on the first render', () => {
    for (const errorSource of ['review', 'changes'] as const) {
      const failed = { ...snapshot(), errorSource, phase: 'failed' as const,
        error: { kind: 'error' as const, protocolVersion: 1 as const, code: 'operation_failed', message: `${errorSource} operation failed`, retryable: false } };
      const common = { controller: controller(), snapshot: failed, projectId: 'project-1', sessionId: 'session-1' };
      const review = renderToStaticMarkup(<ReviewPane {...common} onInspectChanges={() => undefined} onContinue={() => undefined} />);
      const changes = renderToStaticMarkup(<ChangesView {...common} onOpenFile={() => undefined} />);
      expect(errorSource === 'review' ? review : changes).toContain(`${errorSource} operation failed`);
      expect(errorSource === 'review' ? changes : review).not.toContain(`${errorSource} operation failed`);
    }
  });
  test('the first render after a session switch never shows the old error or diff', () => {
    const previous = { ...snapshot(), phase: 'failed' as const,
      error: { kind: 'error' as const, protocolVersion: 1 as const, code: 'old-session-error', message: 'A private approval failed', retryable: false } };
    const common = { controller: controller(), snapshot: previous, projectId: 'project-1', sessionId: 'session-2' };
    const review = renderToStaticMarkup(<ReviewPane {...common} onInspectChanges={() => undefined} onContinue={() => undefined} />);
    const changes = renderToStaticMarkup(<ChangesView {...common} onOpenFile={() => undefined} />);
    for (const html of [review, changes]) {
      expect(html).not.toContain('A private approval failed');
      expect(html).not.toContain('src/a.ts');
      expect(html).not.toContain('proposal-1');
    }
  });

  test('renders scoped, navigable unified/split diff evidence and guarded Git actions', () => {
    const html = renderToStaticMarkup(<ChangesView
      controller={controller()}
      snapshot={snapshot()}
      projectId="project-1"
      initialScope="turn"
      turnId="7"
      sessionId="session-1"
      onOpenFile={() => undefined}
      onOpenTurn={() => undefined}
    />);
    expect(html).toContain('aria-label="Workspace changes"');
    expect(html).toContain('Workspace');
    expect(html).toContain('Session');
    expect(html).toContain('Turn 7');
    expect(html).toContain('unified');
    expect(html).toContain('split');
    expect(html).toContain('src/a.ts');
    expect(html).toContain('Path touched in Turn 7');
    expect(html).toContain('Stage');
    expect(html).toContain('Discard…');
    expect(html).toContain('Commit message');
    expect(html).toContain('Publish');
  });

  test('renders the complete review evidence model and one-time approval action', () => {
    const html = renderToStaticMarkup(<ReviewPane
      controller={controller()}
      snapshot={snapshot()}
      projectId="project-1"
      sessionId="session-1"
      onInspectChanges={() => undefined}
      onContinue={() => undefined}
    />);
    expect(html).toContain('Session review summary');
    expect(html).toContain('Changed files (1)');
    expect(html).toContain('Tests (1)');
    expect(html).toContain('Warnings (1)');
    expect(html).toContain('Approvals (1)');
    expect(html).toContain('Artifacts (1)');
    expect(html).toContain('Review action…');
    expect(html).not.toContain('Approve once');
    expect(html).toContain('Export');
  });

  test('host navigation owns Changes and Review contributions', () => {
    expect(createDefaultWorkbenchRegistry().getSnapshot().filter((item) => item.id === 'changes' || item.id === 'review').map((item) => [item.id, item.content.kind])).toEqual([
      ['changes', 'changes'], ['review', 'review'],
    ]);
  });
});

function controller(): ChangesController {
  const resolved = Promise.resolve(undefined);
  return {
    loadChanges: () => resolved,
    loadReview: () => resolved,
    stage: () => resolved,
    commit: () => resolved,
    publish: () => resolved,
    discard: () => resolved,
    reset: () => resolved,
    approveProposal: () => resolved,
  } as unknown as ChangesController;
}

function snapshot(): ChangesControllerSnapshot {
  const source = { projectId: 'project-1', sessionId: 'session-1', turnId: '7', producingActionId: 'tool-1' };
  const file = {
    path: 'src/a.ts', status: 'modified' as const, staged: false, unstaged: true, additions: 1, deletions: 1, binary: false,
    hunks: [{ hunkId: 'hunk-1', header: '@@ -1 +1 @@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, source, lines: [{ kind: 'remove' as const, oldLine: 1, text: 'old' }, { kind: 'add' as const, newLine: 1, text: 'new' }] }],
    sources: [source], resource: { type: 'workspace-diff', id: 'diff-1', revision: 'revision-1' }, trust: 'untrusted' as const,
  };
  const scope = { kind: 'session' as const, projectId: 'project-1', sessionId: 'session-1' };
  const stats = { files: 1, additions: 1, deletions: 1, staged: 0, unstaged: 1 };
  return {
    revision: 1, scope: { projectId: 'project-1', sessionId: 'session-1' }, phase: 'ready', error: null, errorSource: null, status: null, branches: [], commits: [], lastMutation: null,
    changes: {
      schemaVersion: 1, scope, revision: 'revision-1', generatedAt: 1,
      branch: { head: 'feature/u8', ahead: 1, behind: 0, detached: false }, branches: [], commits: [], files: [file], stats,
      workspace: { effectiveWorkspace: '/workspace', deniedPaths: ['.cortx'], permissionBoundary: 'workspace-only', gitIsolation: 'restricted-worker' }, trust: 'untrusted',
    },
    review: {
      schemaVersion: 1, scope, revision: 'revision-1', generatedAt: 1, files: [file], stats,
      tests: [{ id: 'test-1', name: 'bun test focused', state: 'passed', source }],
      warnings: [{ id: 'warning-1', message: 'lint warning', source }],
      approvals: [{ proposalId: 'proposal-1', useCaseId: 'uc.git.commit', state: 'proposed', actionHash: 'sha256:one',
        parameters: { message: 'Commit approved change' }, effects: [{ kind: 'workspace.write' }], revisions: [], destinations: [], egress: { destinations: [], dataClasses: [] },
        proposedBy: { schemaVersion: 1, actorId: 'agent', kind: 'agent', principalId: 'owner', authenticated: true, capabilities: [], delegationChain: [], executionProfile: 'standard' },
        createdAt: Date.now(), expiresAt: Date.now() + 60_000 }],
      artifacts: [{ type: 'artifact', id: 'artifact-1' }], completion: { state: 'complete', summary: 'U8 complete', source },
      evidence: [{ type: 'workspace-diff', id: 'diff-1' }], trust: 'untrusted',
    },
  };
}
