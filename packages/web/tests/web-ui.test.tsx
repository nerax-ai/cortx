import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentState } from '@cortx-ai/client';
import { activityToInspectorMaps, latestIterationActivity } from '../src/activity';
import { contextRowPercent, formatContextPercent } from '../src/context-usage';
import { DesktopWorkspace, contextUsageForSession } from '../src/components/DesktopWorkspace';
import { ChatView } from '../src/components/ChatView';
import { MessageBubble } from '../src/components/MessageBubble';
import { ThinkingPanel } from '../src/components/ThinkingPanel';
import { PromptInput, buildPromptHistory, shouldSubmitPromptInput } from '../src/components/PromptInput';
import { RunProgress } from '../src/components/RunProgress';
import { ApprovalDialogBody } from '../src/components/AskUserDialog';
import { ConnectionStatus } from '../src/components/ConnectionStatus';
import { ContextUsageButton, ContextUsagePanel, breakdownDotColor } from '../src/components/ContextUsageButton';
import { InspectorPanel } from '../src/components/InspectorPanel';
import { MarkdownContent } from '../src/components/MarkdownContent';
import { ToolCard } from '../src/components/ToolCard';
import { WorkspaceHeader } from '../src/components/WorkspaceHeader';

const TEST_MODELS = [
  {
    id: 'default',
    name: 'GPT-5.5',
    contextWindowTokens: 200000,
    reasoningEfforts: [
      { value: 'low', label: 'Light' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Extra High' },
    ],
  },
];

function makeState(overrides: Partial<AgentState> = {}): AgentState {
  return {
    sessionId: 'sess_web',
    messages: {
      turns: [
        {
          role: 'user',
          content: 'Review this workspace',
          timestamp: 1,
        },
      ],
      currentText: 'I will inspect the changed files.',
      currentThinking: 'Need to inspect the repo first.',
    },
    iteration: 2,
    toolCalls: new Map([
      [
        'tool_1',
        {
          toolName: 'read',
          input: { path: 'packages/web/src/App.tsx' },
          status: 'pending',
          progress: 'Reading App.tsx',
        },
      ],
    ]),
    tokenUsage: { inputTokens: 1530, outputTokens: 220, cacheReadTokens: 470 },
    contextUsage: {
      usedTokens: 1530,
      requestInputTokens: 1330,
      requestOutputTokens: 220,
      requestCacheReadTokens: 200,
      windowTokens: 200000,
      windowSource: 'model_metadata',
      model: 'default',
      percentUsed: 0.765,
      cacheHitRate: 20,
      breakdown: [
        { key: 'messages', label: 'Messages', tokens: 700, source: 'runtime_estimate', count: 2 },
        { key: 'tools', label: 'Tools', tokens: 500, source: 'runtime_estimate', count: 4 },
        { key: 'skills', label: 'Skills', tokens: 200, source: 'runtime_estimate', count: 1 },
        { key: 'system_prompt', label: 'System Prompt', tokens: 100, source: 'runtime_estimate' },
        { key: 'other', label: 'Other', tokens: 30, source: 'provider' },
      ],
    },
    totalElapsed: 65,
    elapsed: 5,
    status: 'running',
    error: undefined,
    agentSessions: new Map([
      [
        'agent_1',
        {
          toolCallId: 'agent_1',
          description: 'Review UI states',
          status: 'running',
          isBackground: true,
          iterations: 1,
          toolCallCount: 1,
          progress: 'Checking layout',
        },
      ],
    ]),
    activity: [
      {
        kind: 'tool',
        id: 'tool_1',
        timestamp: 3,
        entry: {
          toolName: 'read',
          input: { path: 'packages/web/src/App.tsx' },
          status: 'pending',
          progress: 'Reading App.tsx',
        },
      },
      {
        kind: 'agent',
        id: 'agent_1',
        timestamp: 4,
        session: {
          toolCallId: 'agent_1',
          description: 'Review UI states',
          status: 'running',
          isBackground: true,
          iterations: 1,
          toolCallCount: 1,
          progress: 'Checking layout',
        },
      },
    ],
    pendingQuestion: null,
    ...overrides,
  };
}

describe('web desktop UI', () => {
  test('ConnectionStatus renders auto-connect state without API key inputs', () => {
    const html = renderToStaticMarkup(<ConnectionStatus error={null} onRetry={() => undefined} />);

    expect(html).toContain('Cortx');
    expect(html).toContain('Connecting to runtime');
    expect(html).not.toContain('API Key');
    expect(html).not.toContain('Workspace Directory');
  });

  test('DesktopWorkspace renders shell, conversation and inspector facts', () => {
    const html = renderToStaticMarkup(
      <DesktopWorkspace
        navigation={{
          attentionCount: 2,
          goHome: () => undefined,
          openSearch: () => undefined,
          openActivity: () => undefined,
          openCapabilities: () => undefined,
          openSettings: () => undefined,
          openProject: () => undefined,
          openSession: () => undefined,
        }}
        projects={[
          {
            schemaVersion: 2,
            projectId: 'project-cortx',
            profileId: 'profile-1',
            runtimeDomainId: 'runtime-1',
            ownerPrincipalId: 'principal-1',
            title: 'Cortx',
            workspace: { canonicalPath: '/Users/dev/work/cortx', trusted: true },
            defaults: {},
            pinned: false,
            state: 'active',
            revision: 2,
            createdAt: 1,
            updatedAt: 2,
          },
        ]}
        sessionsByProject={{
          'project-cortx': [
            {
              schemaVersion: 2,
              sessionId: 'sess_1234567890',
              projectId: 'project-cortx',
              profileId: 'profile-1',
              ownerPrincipalId: 'principal-1',
              title: 'Review current changes',
              state: 'active',
              pinned: false,
              revision: 2,
              createdAt: 1,
              updatedAt: 2,
              lineage: {}, effectiveConfiguration: {},
            },
            {
              schemaVersion: 2,
              sessionId: 'sess_same_project',
              projectId: 'project-cortx',
              profileId: 'profile-1',
              ownerPrincipalId: 'principal-1',
              title: 'Fix markdown rendering',
              state: 'active',
              pinned: false,
              revision: 2,
              createdAt: 1,
              updatedAt: 3,
              lineage: {}, effectiveConfiguration: {},
            },
          ],
        }}
        activeProjectId="project-cortx"
        activeSessionId="sess_1234567890"
        draft="Keep reviewing this session"
        state={makeState()}
        session={{
          id: 'sess_1234567890',
          createdAt: 1,
          lastActivityAt: 2,
          workingDirectory: '/Users/dev/work/cortx',
          model: 'default',
          toolMode: 'all',
          approvalMode: 'interactive',
          promptHistory: ['Review current changes and summarize the main risks before editing anything'],
          isRunning: true,
          eventCount: 7,
        }}
        sessions={[
          {
            id: 'sess_1234567890',
            createdAt: 1,
            lastActivityAt: 2,
            workingDirectory: '/Users/dev/work/cortx',
            model: 'default',
            toolMode: 'all',
            approvalMode: 'interactive',
            promptHistory: ['Review current changes and summarize the main risks before editing anything'],
            isRunning: true,
            eventCount: 7,
          },
          {
            id: 'sess_older',
            createdAt: 2,
            lastActivityAt: 4,
            workingDirectory: '/Users/dev/work/cortx',
            model: 'default',
            toolMode: 'all',
            approvalMode: 'interactive',
            promptHistory: ['Older session: inspect the runtime boundaries'],
            isRunning: false,
            eventCount: 5,
          },
          {
            id: 'sess_oldest',
            createdAt: 1,
            lastActivityAt: 1,
            workingDirectory: '/Users/dev/work/cortx',
            model: 'default',
            toolMode: 'none',
            approvalMode: 'interactive',
            promptHistory: ['Oldest session: verify the provider'],
            isRunning: false,
            eventCount: 3,
          },
          {
            id: 'sess_same_project',
            createdAt: 1,
            lastActivityAt: 3,
            workingDirectory: '/Users/dev/work/cortx',
            model: 'default',
            toolMode: 'read-only',
            approvalMode: 'full-access',
            promptHistory: ['Fix the markdown rendering in tool cards'],
            isRunning: false,
            eventCount: 3,
          },
          {
            id: 'sess_other_project',
            createdAt: 1,
            lastActivityAt: 2,
            workingDirectory: '/Users/dev/work/cortx/packages/web',
            model: 'default',
            toolMode: 'read-only',
            approvalMode: 'full-access',
            isRunning: false,
            eventCount: 3,
          },
        ]}
        agents={[
          {
            name: 'basic-reviewer',
            id: 'basic:agent:reviewer', plugin: 'basic-installed', description: 'Review current changes',
          },
        ]}
        models={TEST_MODELS}
        sessionSkills={[
          {
            name: 'review',
            description: 'Review code changes',
            dirPath: '/Users/dev/work/cortx/examples/agent-plugins/review/skills/review',
          },
        ]}
        queuedPrompts={[{ id: 'queued_1', text: 'Check the pending UI state after this turn', createdAt: 5 }]}
        plugins={[
          {
            id: 'review-pack',
            name: 'Review Pack',
            version: '0.1.0',
            installedAt: 42,
            status: 'available', diagnostics: [], resources: [{ id: 'review:skill:review', name: 'review', kind: 'skill' }],
          },
        ]}
        selectedAgentPluginIds={['review-pack']}
        selectedWorkingDirectory="/Users/dev/work/cortx"
        toolMode="all"
        approvalMode="interactive"
        eventConnection={{ phase: 'live', sessionId: 'sess_1234567890', lastSequence: 7, updatedAt: 3 }}
        eventHistory={{ sessionId: 'sess_1234567890', hasMoreBefore: false, loadedEvents: 7, loadingOlder: false }}
        onSend={() => undefined}
        onAbort={() => undefined}
        onResume={() => undefined}
        onSteerQueuedPrompt={() => undefined}
        onDeleteQueuedPrompt={() => undefined}
        onRecoverEventStream={() => undefined}
        onLoadOlderHistory={() => undefined}
        onDraftChange={() => undefined}
        onCreateProject={() => undefined}
        onBrowseWorkspaceDirectories={async () => ({
          roots: ['/Users/dev/work/cortx'],
          current: '/Users/dev/work/cortx',
          entries: [],
        })}
        onLaunchAgent={() => undefined}
        onAgentPluginSelectionChange={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
        renderSessionActions={() => null}
        onModelChange={() => undefined}
        onReasoningEffortChange={() => undefined}
        onToolModeChange={() => undefined}
        onApprovalModeChange={() => undefined}
      />,
    );

    expect(html).toContain('Cortx');
    expect(html).not.toContain('Active Project');
    expect(html).toContain('aria-label="Projects and sessions"');
    expect(html).not.toContain('basic-reviewer');
    expect(html).not.toContain('/review current changes');
    expect(html).not.toContain('Skill Packs');
    expect(html).not.toContain('Review Pack');
    expect(html).not.toContain('Install Skill Pack');
    expect(html).not.toContain('Install pack');
    expect(html).toContain('Add project');
    expect(html).not.toContain('Browse');
    expect(html).toContain('Working');
    expect(html).toContain('Live');
    expect(html).not.toContain('event 7');
    expect(html).toContain('work/cortx');
    expect(html).toContain('Review current changes');
    expect(html).toContain('Fix markdown rendering');
    expect(html).not.toContain('Older session: inspect the');
    expect(html).not.toContain('Oldest session: verify the');
    expect(html).not.toContain('Current');
    expect(html).toContain('New session in Cortx');
    expect(html).not.toContain('Delete session Review current changes and');
    expect(html).not.toContain('Delete session Older session: inspect the');
    expect(html).not.toContain('Delete session Oldest session: verify the');
    expect(html).not.toContain('Open workspace details');
    expect(html.match(/aria-label="Open workspace panels"/g)).toHaveLength(1);
    for (const action of ['Files', 'Changes', 'Terminal']) expect(html).toContain('aria-label="' + action + '"');
    expect(html).toContain('Collapse sessions in Cortx');
    expect(html.indexOf('Open attachments and input actions')).toBeGreaterThan(html.indexOf('</textarea>'));
    expect(html).not.toContain('＋');
    expect(html).not.toContain('Activity');
    expect(html).not.toContain('Inspector');
    expect(html).toContain('Tools');
    expect(html).not.toContain('Current turn');
    expect(html).not.toContain('1 tools · 1 agents');
    expect(html).not.toContain('Runtime facts and tool activity');
    expect(html).not.toContain('Session Tokens');
    expect(html).not.toContain('Elapsed');
    expect(html).toContain('Tool call');
    expect(html).toContain('Sub-agent');
    expect(html).toContain('I will inspect the changed files.');
    expect(html).toContain('Context');
    expect(html).toContain('Resources');
    expect(html).toContain('GPT-5.5');
    expect(html).toContain('Runtime queued inputs');
    expect(html).toContain('Check the pending UI state after this turn');
    expect(html).toContain('Steer');
    expect(html).toContain('Edit');
    expect(html).toContain('Delete');
    expect(html).toContain('Stop');
    expect(html).toContain('Keep reviewing this session');
  });

  test('InspectorPanel renders as a tabbed workspace panel', () => {
    const html = renderToStaticMarkup(
      <InspectorPanel
        activity={makeState().activity}
        activeTab="activity"
        onTabChange={() => undefined}
        onClose={() => undefined}
      />,
    );

    expect(html).toContain('Activity');
    expect(html).toContain('Context');
    expect(html).not.toContain('Browser');
    expect(html).toContain('Current turn');
    expect(html).toContain('1 tools · 1 agents');
    expect(html).toContain('Close panel');
  });

  test('ContextUsagePanel renders runtime context facts without local estimation', () => {
    const summary = makeState().contextUsage;
    const html = renderToStaticMarkup(
      <ContextUsagePanel
        summary={summary!}
        sessionTokenUsage={{ inputTokens: 1530, outputTokens: 220, cacheReadTokens: 470 }}
      />,
    );

    expect(html).toContain('Current context');
    expect(html).not.toContain('default');
    expect(html).not.toContain('Model metadata');
    expect(html).toContain('Show more');
    expect(html).toContain('0.8%');
    expect(html).toContain('Cache Hit Rate');
    expect(html).toContain('23.5%');
    expect(html.match(/Hit Rate/g)?.length).toBe(1);
    expect(html.indexOf('Show more')).toBeLessThan(html.indexOf('Cache Hit Rate'));
    expect(html).not.toContain('Latest request');
    expect(html).not.toContain('Session');
    expect(html).not.toContain('Input');
    expect(html).not.toContain('Output');
    expect(html).not.toContain('Cache Read');
    expect(html).not.toContain('Cache Write');
    expect(html).not.toContain('Messages');
    expect(html).not.toContain('Tools');
    expect(html).not.toContain('Skills');
    expect(html).not.toContain('System Prompt');
    expect(html).not.toContain('Provider');
  });

  test('contextUsageForSession falls back to session usage after restored replay', () => {
    const summary = contextUsageForSession(makeState({ contextUsage: undefined }), {
      id: 'sess_restored',
      createdAt: 1,
      lastActivityAt: 2,
      workingDirectory: '/repo/cortx',
      model: 'default',
      contextWindowTokens: 128000,
      contextWindowSource: 'model_metadata',
      toolMode: 'read-only',
      approvalMode: 'deny',
      usage: {
        inputTokens: 462,
        outputTokens: 4846,
        cacheReadTokens: 177216,
        context: {
          usedTokens: 94521,
          requestInputTokens: 19,
          requestOutputTokens: 2527,
          requestCacheReadTokens: 89984,
          windowTokens: 128000,
          windowSource: 'model_metadata',
          model: 'default',
          percentUsed: 73.84453125,
          cacheHitRate: 99.97888959256913,
          breakdown: [
            { key: 'messages', label: 'Messages', tokens: 93604, source: 'runtime_estimate', count: 145 },
            { key: 'tools', label: 'Tools', tokens: 393, source: 'runtime_estimate', count: 5 },
            { key: 'skills', label: 'Skills', tokens: 500, source: 'runtime_estimate', count: 43 },
            { key: 'system_prompt', label: 'System Prompt', tokens: 24, source: 'runtime_estimate' },
            { key: 'other', label: 'Other', tokens: 0, source: 'provider' },
          ],
        },
      },
      isRunning: false,
      eventCount: 2000,
    });

    expect(summary).toMatchObject({
      usedTokens: 94521,
      percentUsed: 73.84453125,
      cacheHitRate: 99.97888959256913,
      windowTokens: 128000,
      model: 'default',
    });
    expect(summary?.breakdown[0]).toMatchObject({ key: 'messages', tokens: 93604 });
  });

  test('ToolCard renders read tools as file content instead of raw JSON first', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        entry={{
          toolName: 'read',
          input: { path: 'src/example.ts', offset: 3, limit: 2 },
          result: 'const answer = 42;\nexport default answer;',
          status: 'complete',
        }}
      />,
    );

    expect(html).toContain('Read src/example.ts');
    expect(html).toContain('Read content');
    expect(html).toContain('const answer = 42;');
    expect(html).toContain('offset 3');
    expect(html).toContain('limit 2');
    expect(html).toContain('Raw details');
  });

  test('ToolCard renders write tools as added file content', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        entry={{
          toolName: 'write',
          input: { path: 'src/new-file.ts', content: 'export const name = "cortx";\n' },
          result: 'Wrote 29 bytes to src/new-file.ts',
          status: 'complete',
        }}
      />,
    );

    expect(html).toContain('Write src/new-file.ts');
    expect(html).toContain('Written content');
    expect(html).toContain('+1 lines');
    expect(html).toContain('export const name = &quot;cortx&quot;;');
    expect(html).toContain('Wrote 29 bytes to src/new-file.ts');
  });

  test('ToolCard keeps raw details collapsed for completed non-file tools', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        entry={{
          toolName: 'skill',
          input: { name: 'lfg' },
          result: '# Skill: lfg\n\nLong workflow instructions',
          status: 'complete',
        }}
      />,
    );

    expect(html).toContain('Raw details');
    expect(html).not.toContain('<details open=""');
  });

  test('ToolCard renders edit tools with before and after comparison', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        toolCallId="edit-42"
        entry={{
          toolName: 'edit',
          input: {
            path: 'src/example.ts',
            oldText: 'const status = "draft";',
            newText: 'const status = "ready";',
          },
          result: 'Edited src/example.ts',
          status: 'complete',
          details: {
            kind: 'file_edit',
            path: 'src/example.ts',
            removedLines: 0,
            addedLines: 1,
            lines: [
              { kind: 'context', oldLine: 8, newLine: 8, text: 'const name = "cortx";' },
              { kind: 'context', oldLine: 9, newLine: 9, text: 'const status = "draft";' },
              { kind: 'add', newLine: 10, text: 'const ready = true;' },
              { kind: 'context', oldLine: 10, newLine: 11, text: 'export { name };' },
            ],
          },
        }}
      />,
    );

    // The history panel focuses the trigger, not its surrounding card.
    expect(html).toMatch(/<button[^>]*id="tool-edit-42"/);
    expect(html).toContain('Edit src/example.ts');
    expect(html).toContain('Edit diff');
    expect(html).toContain('Line 10');
    expect(html).toContain('Changed at Line 10');
    expect(html).toContain('@@ -8,3 +8,4 @@');
    expect(html).toContain('old');
    expect(html).toContain('new');
    expect(html).toContain('-0 +1 lines');
    expect(html).not.toContain('Old content');
    expect(html).not.toContain('New content');
    expect(html).toContain('const name = &quot;cortx&quot;;');
    expect(html).toContain('const status = &quot;draft&quot;;');
    expect(html).toContain('const ready = true;');
    expect(html).toContain('export { name };');
  });

  test('ToolCard renders edit fallback as a unified multi-line diff when details are missing', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        entry={{
          toolName: 'edit',
          input: {
            path: 'hello.txt',
            oldText: 'Edited again, adding one more line!',
            newText: 'Edited again, adding one more line!\nThe file is becoming richer.',
          },
          result: 'Edited hello.txt',
          status: 'complete',
        }}
      />,
    );

    expect(html).toContain('Edit hello.txt');
    expect(html).toContain('Edit diff');
    expect(html).toContain('Input fragment Line 2');
    expect(html).toContain('@@ -1,1 +1,2 @@');
    expect(html).toContain('-0 +1 lines');
    expect(html).toContain('Edited again, adding one more line!');
    expect(html).toContain('The file is becoming richer.');
    expect(html).not.toContain('Old content');
    expect(html).not.toContain('New content');
    expect(html).not.toContain('md:grid-cols-2');
  });

  test('ToolCard shows exact line and inline changed text for middle-line edits', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        entry={{
          toolName: 'edit',
          input: {
            path: 'src/config.ts',
            oldText: 'const status = "draft";',
            newText: 'const status = "ready";',
          },
          result: 'Edited src/config.ts',
          status: 'complete',
          details: {
            kind: 'file_edit',
            path: 'src/config.ts',
            contextLines: 3,
            oldStartLine: 42,
            newStartLine: 42,
            removedLines: 1,
            addedLines: 1,
            lines: [
              { kind: 'context', oldLine: 40, newLine: 40, text: 'export const name = "cortx";' },
              { kind: 'context', oldLine: 41, newLine: 41, text: 'export const mode = "local";' },
              { kind: 'remove', oldLine: 42, text: 'const status = "draft";' },
              { kind: 'add', newLine: 42, text: 'const status = "ready";' },
              { kind: 'context', oldLine: 43, newLine: 43, text: 'export { status };' },
            ],
          },
        }}
      />,
    );

    expect(html).toContain('Line 42');
    expect(html).toContain('Changed at Line 42');
    expect(html).toContain('@@ -40,4 +40,4 @@');
    expect(html).toContain('draft');
    expect(html).toContain('ready');
    expect(html).toContain('-1 +1 lines');
  });

  test('breakdownDotColor uses one neutral theme with percent-based depth', () => {
    expect(breakdownDotColor(0)).toBe('color-mix(in srgb, var(--cortx-progress-fill) 14%, transparent)');
    expect(breakdownDotColor(100)).toBe('color-mix(in srgb, var(--cortx-progress-fill) 98%, transparent)');
    expect(breakdownDotColor(1)).not.toBe(breakdownDotColor(50));
  });

  test('formatContextPercent keeps small positive values visible', () => {
    expect(formatContextPercent(0)).toBe('0%');
    expect(formatContextPercent(0.001)).toBe('<0.01%');
    expect(formatContextPercent(0.0324)).toBe('0.03%');
    expect(formatContextPercent(0.01)).toBe('0.01%');
    expect(formatContextPercent(0.765)).toBe('0.8%');
    expect(formatContextPercent(1)).toBe('1%');
  });

  test('ContextUsagePanel bases row percentages on explainable context totals', () => {
    const summary = {
      usedTokens: 398,
      requestInputTokens: 398,
      requestOutputTokens: 133,
      requestCacheReadTokens: 1472,
      windowTokens: 128_000,
      windowSource: 'model_metadata' as const,
      model: 'default',
      percentUsed: 0.3109375,
      cacheHitRate: 78.7,
      breakdown: [
        { key: 'messages' as const, label: 'Messages', tokens: 259, source: 'runtime_estimate' as const, count: 6 },
        { key: 'tools' as const, label: 'Tools', tokens: 876, source: 'runtime_estimate' as const, count: 9 },
        { key: 'skills' as const, label: 'Skills', tokens: 500, source: 'runtime_estimate' as const, count: 42 },
        { key: 'system_prompt' as const, label: 'System Prompt', tokens: 24, source: 'runtime_estimate' as const },
        { key: 'other' as const, label: 'Other', tokens: 0, source: 'provider' as const },
      ],
    };

    expect(formatContextPercent(contextRowPercent(summary.breakdown[0], summary))).toBe('15.6%');
    expect(formatContextPercent(contextRowPercent(summary.breakdown[1], summary))).toBe('52.8%');
    expect(formatContextPercent(contextRowPercent(summary.breakdown[2], summary))).toBe('30.1%');
    expect(formatContextPercent(contextRowPercent(summary.breakdown[4], summary))).not.toBe('100%');
  });

  test('ContextUsageButton renders a window without usage as unavailable', () => {
    const html = renderToStaticMarkup(
      <ContextUsageButton
        summary={{
          windowTokens: 200000,
          windowSource: 'model_metadata',
          model: 'default',
          breakdown: [],
        }}
      />,
    );

    expect(html).toContain('Context usage unavailable');
    expect(html).not.toContain('Context usage 0%');
    expect(html).not.toContain('border border-zinc-200');
    expect(html).not.toContain('No context usage data yet');
    expect(html).not.toContain('>0</span>');
    expect(html).not.toContain('>–</span>');
  });

  test('missing context is not reported as zero, including the initial empty token store', () => {
    const summary = { breakdown: [] };
    const html = renderToStaticMarkup(<ContextUsagePanel summary={summary} sessionTokenUsage={{ inputTokens: 0, outputTokens: 0 }} />);
    const button = renderToStaticMarkup(<ContextUsageButton summary={summary} />);
    expect(button).toContain('Context usage unavailable');
    expect(button).not.toContain('Context usage 0%');
    expect(html).toContain('Usage and window size not reported');
    for (const text of ['0/0', '0%', 'Show more', 'Cache Hit Rate', 'cortx-progress-fill']) expect(html).not.toContain(text);
  });

  test('a partial report shows the known value without an invented percentage', () => {
    const limit = renderToStaticMarkup(<ContextUsagePanel summary={{ windowTokens: 200000, breakdown: [] }} />);
    expect(limit).toContain('200k limit');
    expect(limit).not.toContain('0/200k');
    const usage = renderToStaticMarkup(<ContextUsagePanel embedded summary={{ usedTokens: 1530, windowTokens: 0, requestInputTokens: 1000, breakdown: [] }} />);
    expect(usage).toContain('1.5k used');
    expect(usage).toContain('1k');
    expect(usage).not.toContain('0%');
    expect(usage).not.toContain('>0</span>');
    expect(usage).not.toContain('Cache Hit Rate');
  });

  test('a measured zero is distinct from missing context and cache data', () => {
    const summary = { usedTokens: 0, windowTokens: 200000, breakdown: [] };
    const html = renderToStaticMarkup(<ContextUsagePanel summary={summary} sessionTokenUsage={{inputTokens: 42, outputTokens: 0, cacheReadTokens: 0}} />);
    expect(html).toContain('0/200k');
    expect(html).toContain('(0%)');
    expect(html).toContain('Cache Hit Rate');
    expect(html).toContain('cortx-progress-fill');
    expect(renderToStaticMarkup(<ContextUsageButton summary={summary} />)).toContain('Context usage 0%');
  });

  test('estimated context is visibly distinct from provider telemetry', () => {
    const summary = { usedTokens: 800, usedSource: 'runtime_estimate' as const, windowTokens: 8000, breakdown: [] };
    const html = renderToStaticMarkup(<ContextUsagePanel summary={summary} />);
    expect(html).toContain('≈800/8k');
    expect(html).toContain('Estimated from session context');
    expect(html).not.toContain('Latest request');
    expect(renderToStaticMarkup(<ContextUsageButton summary={summary} />)).toContain('Context usage ≈10%');
  });

  test('WorkspaceHeader renders recover action for degraded event streams', () => {
    const reconnecting = renderToStaticMarkup(
      <WorkspaceHeader
        status="idle"
        session={{
          id: 'sess_1234567890',
          createdAt: 1,
          lastActivityAt: 2,
          workingDirectory: '/Users/dev/work/cortx',
          model: 'default',
          toolMode: 'all',
          approvalMode: 'interactive',
          isRunning: false,
          eventCount: 7,
        }}
        iteration={0}
        eventConnection={{
          phase: 'reconnecting',
          sessionId: 'sess_1234567890',
          lastSequence: 12,
          message: 'Event stream interrupted',
          updatedAt: 4,
        }}
        onRecoverEventStream={() => undefined}
      />,
    );
    const live = renderToStaticMarkup(
      <WorkspaceHeader
        status="idle"
        session={{
          id: 'sess_1234567890',
          createdAt: 1,
          lastActivityAt: 2,
          workingDirectory: '/Users/dev/work/cortx',
          model: 'default',
          toolMode: 'all',
          approvalMode: 'interactive',
          isRunning: false,
          eventCount: 7,
        }}
        iteration={0}
        eventConnection={{
          phase: 'live',
          sessionId: 'sess_1234567890',
          lastSequence: 12,
          updatedAt: 4,
        }}
        onRecoverEventStream={() => undefined}
      />,
    );

    expect(reconnecting).toContain('Reconnecting');
    expect(reconnecting).toContain('event 12');
    expect(reconnecting).toContain('Recover event stream');
    expect(live).toContain('Live');
    expect(live).not.toContain('Recover stream');
  });

  test('ChatView deduplicates sub-agent tool activity in the conversation', () => {
    const html = renderToStaticMarkup(
      <ChatView
        messages={{ turns: [], currentText: '', currentThinking: '' }}
        activity={[
          {
            kind: 'tool',
            id: 'agent_dup',
            timestamp: 1,
            entry: {
              toolName: 'agent',
              input: { description: 'Review the project' },
              status: 'complete',
              result: 'done',
            },
          },
          {
            kind: 'agent',
            id: 'agent_dup',
            timestamp: 2,
            session: {
              toolCallId: 'agent_dup',
              description: 'Review the project',
              status: 'completed',
              isBackground: false,
              iterations: 2,
              toolCallCount: 1,
            },
          },
        ]}
        toolCalls={new Map()}
        agentSessions={new Map()}
        status="idle"
        error={undefined}
        skills={[]}
        models={TEST_MODELS}
        model="default"
        queuedPrompts={[]}
        toolMode="all"
        approvalMode="interactive"
        onSend={() => undefined}
        onAbort={() => undefined}
        onResume={() => undefined}
        onSteerQueuedPrompt={() => undefined}
        onDeleteQueuedPrompt={() => undefined}
        onLoadOlderHistory={() => undefined}
        onModelChange={() => undefined}
        onReasoningEffortChange={() => undefined}
        onToolModeChange={() => undefined}
        onApprovalModeChange={() => undefined}
      />,
    );

    expect(html).toContain('Sub-agent');
    expect(html).toContain('Review the project');
    expect(html).not.toContain('Tool call');
  });

  test('ChatView shows real run progress before the provider emits text or reasoning', () => {
    const html = renderToStaticMarkup(
      <ChatView
        messages={{ turns: [{ role: 'user', content: 'Inspect the repo', timestamp: 1 }], currentText: '', currentThinking: '' }}
        activity={[]}
        toolCalls={new Map()}
        agentSessions={new Map()}
        status="running"
        error={undefined}
        skills={[]}
        models={TEST_MODELS}
        model="glm-5.1"
        queuedPrompts={[]}
        toolMode="all"
        approvalMode="interactive"
        onSend={() => undefined}
        onAbort={() => undefined}
        onResume={() => undefined}
        onSteerQueuedPrompt={() => undefined}
        onDeleteQueuedPrompt={() => undefined}
        onLoadOlderHistory={() => undefined}
        onModelChange={() => undefined}
        onReasoningEffortChange={() => undefined}
        onToolModeChange={() => undefined}
        onApprovalModeChange={() => undefined}
      />,
    );

    expect(html).toContain('Contacting glm-5.1');
    expect(html).toContain('Waiting for the first response event');
  });

  test('RunProgress reports actual tool progress instead of inventing reasoning text', () => {
    const startedAt = Date.now() - 7_000;
    const html = renderToStaticMarkup(
      <RunProgress
        model="glm-5.1"
        startedAt={startedAt}
        currentIteration={2}
        activity={[
          {
            kind: 'tool',
            id: 'old-read',
            timestamp: startedAt - 1_000,
            iteration: 2,
            entry: {
              toolName: 'read',
              input: { path: 'OLD.md' },
              status: 'complete',
            },
          },
          {
            kind: 'tool',
            id: 'read-1',
            timestamp: startedAt + 1_000,
            iteration: 2,
            entry: {
              toolName: 'read',
              input: { path: 'README.md' },
              status: 'pending',
              progress: 'Reading README.md',
            },
          },
        ]}
      />,
    );

    expect(html).toContain('Running read');
    expect(html).toContain('Reading README.md');
    expect(html).toContain('7s');
  });

  test('RunProgress ignores completed tools from an older iteration', () => {
    const startedAt = Date.now() - 3_000;
    const html = renderToStaticMarkup(
      <RunProgress
        model="glm-5.1"
        startedAt={startedAt}
        currentIteration={2}
        activity={[{
          kind: 'tool',
          id: 'old-read',
          timestamp: startedAt - 1_000,
          iteration: 2,
          entry: {
            toolName: 'read',
            input: { path: 'OLD.md' },
            status: 'complete',
          },
        }]}
      />,
    );

    expect(html).toContain('Waiting for glm-5.1');
    expect(html).not.toContain('Processing tool result');
  });

  test('RunProgress reports background agents and slow provider waits without fabricated reasoning', () => {
    const agentStartedAt = Date.now() - 5_000;
    const agentHtml = renderToStaticMarkup(
      <RunProgress
        model="glm-5.1"
        startedAt={agentStartedAt}
        currentIteration={3}
        activity={[{
          kind: 'agent',
          id: 'agent-1',
          timestamp: agentStartedAt + 1_000,
          iteration: 3,
          session: {
            toolCallId: 'agent-1',
            description: 'Reviewing the workspace',
            status: 'running',
            isBackground: true,
            progress: 'Checking tests',
            iterations: 1,
            toolCallCount: 0,
          },
        }]}
      />,
    );
    const providerHtml = renderToStaticMarkup(
      <RunProgress
        model="glm-5.1"
        startedAt={Date.now() - 13_000}
        currentIteration={4}
        activity={[]}
      />,
    );

    expect(agentHtml).toContain('Background agent working');
    expect(agentHtml).toContain('Checking tests');
    expect(providerHtml).toContain('The provider is taking longer than usual; the request is still active');
    expect(providerHtml).not.toContain('reasoning');
  });

  test('ChatView windows large restored histories on initial render', () => {
    const turns = Array.from({ length: 130 }, (_, index) => ({
      role: 'assistant' as const,
      content: `history-message-${index}`,
      timestamp: index + 1,
    }));
    const html = renderToStaticMarkup(
      <ChatView
        sessionId="sess_large"
        messages={{ turns, currentText: '', currentThinking: '' }}
        activity={[]}
        toolCalls={new Map()}
        agentSessions={new Map()}
        status="idle"
        error={undefined}
        skills={[]}
        models={TEST_MODELS}
        model="default"
        queuedPrompts={[]}
        toolMode="all"
        approvalMode="interactive"
        onSend={() => undefined}
        onAbort={() => undefined}
        onResume={() => undefined}
        onSteerQueuedPrompt={() => undefined}
        onDeleteQueuedPrompt={() => undefined}
        onLoadOlderHistory={() => undefined}
        onModelChange={() => undefined}
        onReasoningEffortChange={() => undefined}
        onToolModeChange={() => undefined}
        onApprovalModeChange={() => undefined}
      />,
    );

    expect(html).toContain('Load older 10 items');
    expect(html).not.toContain('history-message-0');
    expect(html).toContain('history-message-129');
  });

  test('ChatView explains that interrupted follow-ups were not executed after a failed run', () => {
    const html = renderToStaticMarkup(
      <ChatView
        runtimeSession={{
          id: 'sess_failed',
          createdAt: 1,
          lastActivityAt: 2,
          workingDirectory: '/repo/cortx',
          model: 'default',
          toolMode: '@cortx-ai/workspace-tools/coding',
          approvalMode: 'interactive',
          runtimeIncarnation: 'runtime-1',
          projectionAsOfSequence: 12,
          eventRetention: { oldestAvailableSequence: 1, lastAvailableSequence: 12 },
          runPhase: 'interrupted',
          runId: 4, recoveryReview: [{ id: 'write-1', tool: 'save', status: 'unknown' }],
          sessionHealth: 'run_failed',
          resumable: false,
          acceptsPrompt: false,
          pendingInteraction: null,
          queuedInputs: [{
            inputId: 'follow-up-1',
            message: 'Read package.json next',
            acceptedAt: 2,
            admissionSequence: 11,
            state: 'interrupted',
          }],
          isRunning: false,
          eventCount: 12,
        }}
        messages={{
          turns: [{ role: 'user', content: 'Read package.json next', timestamp: 2, source: 'follow_up' }],
          currentText: '',
          currentThinking: '',
        }}
        activity={[]}
        toolCalls={new Map()}
        agentSessions={new Map()}
        status="error"
        error="Turn 2 timed out after 120000ms"
        skills={[]}
        models={TEST_MODELS}
        model="default"
        queuedPrompts={[]}
        toolMode="@cortx-ai/workspace-tools/coding"
        approvalMode="interactive"
        onSend={() => undefined}
        onAbort={() => undefined}
        onResume={() => undefined}
        onSteerQueuedPrompt={() => undefined}
        onDeleteQueuedPrompt={() => undefined}
        onLoadOlderHistory={() => undefined}
        onModelChange={() => undefined}
        onReasoningEffortChange={() => undefined}
        onToolModeChange={() => undefined}
        onApprovalModeChange={() => undefined}
      />,
    );

    expect(html).toContain('Queued follow-up');
    expect(html).toContain('was not executed because the previous turn stopped');
    expect(html).toContain('Abandon after review');
    expect(html).toContain('save · write-1 · External result unknown');
    expect(html).not.toContain('>Resume<');
    expect(html).toContain('Read package.json next');
  });

  test('activity inspector summary counts visible tools and sub-agents once', () => {
    const activity = [
      {
        kind: 'tool',
        id: 'read_1',
        timestamp: 1,
        iteration: 2,
        entry: { toolName: 'read', input: { path: 'README.md' }, status: 'complete', result: 'ok' },
      },
      {
        kind: 'tool',
        id: 'agent_1',
        timestamp: 2,
        iteration: 2,
        entry: { toolName: 'agent', input: { description: 'Review' }, status: 'complete', result: 'done' },
      },
      {
        kind: 'agent',
        id: 'agent_1',
        timestamp: 3,
        iteration: 2,
        session: {
          toolCallId: 'agent_1',
          description: 'Review',
          status: 'completed',
          isBackground: false,
          iterations: 1,
          toolCallCount: 1,
        },
      },
      {
        kind: 'agent',
        id: 'old_agent',
        timestamp: 0,
        iteration: 1,
        session: {
          toolCallId: 'old_agent',
          description: 'Old review',
          status: 'completed',
          isBackground: false,
          iterations: 1,
          toolCallCount: 1,
        },
      },
    ] as const;

    const { toolCalls, agentSessions } = activityToInspectorMaps([...activity]);
    const latest = activityToInspectorMaps(latestIterationActivity([...activity]));

    expect(toolCalls.size).toBe(1);
    expect(toolCalls.get('read_1')?.toolName).toBe('read');
    expect(agentSessions.size).toBe(2);
    expect(agentSessions.get('agent_1')?.description).toBe('Review');
    expect(latest.toolCalls.size).toBe(1);
    expect(latest.agentSessions.size).toBe(1);
    expect(latest.agentSessions.has('old_agent')).toBe(false);
  });

  test('MessageBubble distinguishes user and assistant output', () => {
    const user = renderToStaticMarkup(<MessageBubble role="user" content="Hello" />);
    const followUp = renderToStaticMarkup(<MessageBubble role="user" content="Read package.json next" source="follow_up" />);
    const assistant = renderToStaticMarkup(<MessageBubble role="assistant" content="Hi" duration={1.2} />);

    expect(user).toContain('You');
    expect(followUp).toContain('Queued follow-up');
    expect(assistant).toContain('Cortx');
    expect(assistant).toContain('1.2s');
  });

  test('completed assistant thinking remains available but is collapsed by default', () => {
    const assistant = renderToStaticMarkup(
      <MessageBubble
        role="assistant"
        content="The answer"
        thinking="Inspect the event stream first."
      />,
    );

    expect(assistant).toContain('Provider reasoning');
    expect(assistant).toContain('aria-expanded="false"');
    expect(assistant).not.toContain('Inspect the event stream first.');
  });

  test('live thinking is expanded by default', () => {
    const live = renderToStaticMarkup(
      <ThinkingPanel content="Streaming provider reasoning" defaultOpen />,
    );

    expect(live).toContain('aria-expanded="true"');
    expect(live).toContain('Streaming provider reasoning');
  });

  test('PromptInput reflects prompt, follow-up and awaiting-user modes', () => {
    const props = {
      onSend: () => undefined,
      skills: [
        {
          name: 'review',
          description: 'Review code changes',
          dirPath: '/Users/dev/work/cortx/.cortx/skills/review',
        },
      ],
      models: TEST_MODELS,
      model: 'default',
      reasoningEffort: 'xhigh',
      status: 'idle' as const,
      toolMode: 'all' as const,
      approvalMode: 'interactive' as const,
      canChangeModes: true,
      onAbort: () => undefined,
      onResume: () => undefined,
      onSteerQueuedPrompt: () => undefined,
      onDeleteQueuedPrompt: () => undefined,
      onModelChange: () => undefined,
      onReasoningEffortChange: () => undefined,
      onToolModeChange: () => undefined,
      onApprovalModeChange: () => undefined,
    };
    const prompt = renderToStaticMarkup(<PromptInput {...props} />);
    const running = renderToStaticMarkup(
      <PromptInput
        {...props}
        status="running"
        canChangeModes
        queuedPrompts={[{ id: 'queued_1', text: 'Use this after the current turn', createdAt: 1 }]}
      />,
    );
    const disabled = renderToStaticMarkup(<PromptInput {...props} disabled canChangeModes={false} />);

    expect(prompt).toContain('Ask Cortx…');
    expect(prompt).toContain('Tools');
    expect(prompt).toContain('Control');
    expect(prompt).toContain('Resources');
    expect(prompt).toContain('GPT-5.5');
    expect(prompt).toContain('Extra High');
    expect(prompt).not.toContain('New session');
    expect(prompt).not.toContain('Enter to send');
    expect(prompt).not.toContain('work/cortx');
    expect(running).toContain('Type a follow-up');
    expect(running).not.toContain('turn 3');
    expect(running).toContain('Runtime queued inputs');
    expect(running).toContain('Use this after the current turn');
    expect(running).toContain('Stop current turn');
    expect(disabled).toContain('Answer the pending request');
  });

  test('PromptInput treats mode controls as current-session settings', () => {
    const html = renderToStaticMarkup(
      <PromptInput
        onSend={() => undefined}
        skills={[]}
        models={TEST_MODELS}
        model="default"
        status="idle"
        toolMode="read-only"
        approvalMode="full-access"
        canChangeModes
        onAbort={() => undefined}
        onResume={() => undefined}
        onSteerQueuedPrompt={() => undefined}
        onDeleteQueuedPrompt={() => undefined}
        onModelChange={() => undefined}
        onReasoningEffortChange={() => undefined}
        onToolModeChange={() => undefined}
        onApprovalModeChange={() => undefined}
      />,
    );

    expect(html).toContain('Read only');
    expect(html).toContain('Full access');
    expect(html).not.toContain('Sending will start a new session');
  });

  test('PromptInput submit shortcut ignores in-progress IME composition', () => {
    expect(shouldSubmitPromptInput({ key: 'Enter' })).toBe(true);
    expect(shouldSubmitPromptInput({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(shouldSubmitPromptInput({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(false);
    expect(shouldSubmitPromptInput({ key: 'Enter', nativeEvent: { keyCode: 229 } })).toBe(false);
  });

  test('buildPromptHistory merges restored session turns with local prompt history', () => {
    expect(
      buildPromptHistory(
        ['first request', 'duplicate request', 'second request'],
        ['duplicate request', 'local follow-up'],
      ),
    ).toEqual(['first request', 'second request', 'duplicate request', 'local follow-up']);
    expect(buildPromptHistory(Array.from({ length: 105 }, (_, index) => `prompt-${index}`))).toHaveLength(100);
    expect(buildPromptHistory(Array.from({ length: 105 }, (_, index) => `prompt-${index}`))[0]).toBe('prompt-5');
  });

  test('MarkdownContent renders common markdown, task-list, math and safe image blocks', () => {
    const html = renderToStaticMarkup(
      <MarkdownContent
        text={
          '## Plan\n\n- inspect\n- fix\n- [x] verified\n- [ ] release\n\n| Name | Value |\n| --- | ---: |\n| Status | **ok** |\n\n```ts\nconst ok = true;\n```\n\n$$\ne = mc^2\n$$\n\n![Architecture](https://example.com/architecture.png)\n\nUse **bold**, $x + y$, and [link](https://example.com).'
        }
      />,
    );

    expect(html).toContain('<h2');
    expect(html).toContain('<ul');
    expect(html).toContain('<table');
    expect(html).toContain('<td');
    expect(html).toContain('<code>const ok = true;</code>');
    expect(html).toContain('<strong');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('checked=""');
    expect(html).toContain('role="math"');
    expect(html).toContain('e = mc^2');
    expect(html).toContain('x + y');
    expect(html).toContain('src="https://example.com/architecture.png"');
    expect(html).toContain('alt="Architecture"');
  });

  test('MarkdownContent rejects active or credential-bearing image URLs', () => {
    const html = renderToStaticMarkup(<MarkdownContent text={'![unsafe](javascript:alert(1))\n\n![credential](https://user:pass@example.com/image.png)'} />);
    expect(html).not.toContain('<img');
    expect(html).toContain('Image unavailable');
  });

  test('MarkdownContent renders all markdown heading levels', () => {
    const html = renderToStaticMarkup(
      <MarkdownContent text={'# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six\n\n#### Screenshot case'} />,
    );

    expect(html).toContain('<h1');
    expect(html).toContain('<h2');
    expect(html).toContain('<h3');
    expect(html).toContain('<h4');
    expect(html).toContain('<h5');
    expect(html).toContain('<h6');
    expect(html).toContain('Screenshot case');
    expect(html).not.toContain('#### Screenshot case');
  });

  test('ApprovalDialogBody renders the pending question and disabled submit state', () => {
    const html = renderToStaticMarkup(
      <ApprovalDialogBody
        pendingQuestion={{ toolCallId: 'tool_approval', question: 'Allow write to package.json?' }}
        response=""
        onResponseChange={() => undefined}
        onClear={() => undefined}
        onAbort={() => undefined}
        onSubmit={() => undefined}
      />,
    );

    expect(html).toContain('Allow write to package.json?');
    expect(html).toContain('Submit answer');
  });

  test('ApprovalDialogBody renders selectable approval choices', () => {
    const html = renderToStaticMarkup(
      <ApprovalDialogBody
        pendingQuestion={{
          toolCallId: 'tool_approval',
          question: 'Allow write to package.json?',
          kind: 'tool_approval',
          allowedResponses: ['yes', 'no'],
          context: { workingDirectory: '/Users/dev/work/cortx' },
        }}
        response=""
        onResponseChange={() => undefined}
        onClear={() => undefined}
        onAbort={() => undefined}
        onSubmit={() => undefined}
      />,
    );

    expect(html).toContain('Allow write to package.json?');
    expect(html).toContain('Allow');
    expect(html).toContain('Deny');
    expect(html).toContain('Stop run');
    expect(html).not.toContain('Submit answer');
    expect(html).not.toContain('Type your response');
  });
});
