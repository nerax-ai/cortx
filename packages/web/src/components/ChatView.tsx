import { formatNumber, useLocale, useTranslation } from '../locales/locale';
import { useRef, useEffect, useMemo, useState, useLayoutEffect, useCallback } from 'react';
import { translate } from '../locales/locale';
import type { AgentState } from '@cortx-ai/client';
import type { ActivityEntry, TurnEntry, TokenUsage, ToolCallEntry, AgentSessionSummary } from '@cortx-ai/client';
import type {
  WebAgentInfo,
  WebApprovalMode,
  WebModelInfo,
  WebSkillInfo,
  WebAgentPluginInfo,
  WebToolProfileInfo,
  WebRuntimeSessionInfo,
  WebWorkspaceToolMode,
} from '@cortx-ai/client';
import { visibleActivityEntries } from '../activity';
import type { ContextUsageSummary } from '../context-usage';
import { PromptInput, buildPromptHistory, type QueuedPrompt } from './PromptInput';
import { StreamingText } from './StreamingText';
import { ThinkingPanel } from './ThinkingPanel';
import type { AgentStatus } from '@cortx-ai/client';
import { surface } from '../design';
import { CortxMark, RefreshIcon } from './Icons';
import type { ComposerAttachment } from '../features/composer/attachments';
import { browserSessionUiStateStore } from '../features/conversation/session-ui-state';
import { ConversationTurns, type ConversationEntry } from '../features/conversation/ConversationTurns';
import { RunProgress } from './RunProgress';

interface ChatViewProps {
  sessionId?: string;
  iteration?: number;
  runtimeSession?: WebRuntimeSessionInfo | null;
  draft?: string;
  onDraftChange?: (draft: string) => void;
  composerAvailable?: boolean;
  messages: AgentState['messages'];
  activity: ActivityEntry[];
  toolCalls: Map<string, ToolCallEntry>;
  agentSessions: Map<string, AgentSessionSummary>;
  contextUsage?: ContextUsageSummary;
  tokenUsage: TokenUsage;
  status: AgentStatus;
  error: string | undefined;
  skills: WebSkillInfo[];
  agents: WebAgentInfo[];
  plugins: WebAgentPluginInfo[];
  selectedAgentPluginIds: string[];
  toolProfiles?: WebToolProfileInfo[];
  models: WebModelInfo[];
  model?: string;
  reasoningEffort?: string;
  promptHistory?: string[];
  queuedPrompts?: QueuedPrompt[];
  workspaceFiles?: string[];
  onUploadAttachment?: (file: File) => Promise<ComposerAttachment>;
  hasOlderHistory?: boolean;
  isLoadingOlderHistory?: boolean;
  toolMode: WebWorkspaceToolMode;
  approvalMode: WebApprovalMode;
  canChangeModes?: boolean;
  canResume?: boolean;
  onSend: (message: string) => void | Promise<void>;
  onAbort: () => void;
  onResume: () => void;
  onAbandon?: (runId: number) => void;
  onSteerQueuedPrompt: (id: string) => void;
  onDeleteQueuedPrompt: (id: string) => void | Promise<boolean>;
  onLoadOlderHistory: () => void | Promise<void>;
  onLaunchAgent: (agent: WebAgentInfo, prompt: string) => void | Promise<void>;
  onAgentPluginSelectionChange: (ids: string[]) => void;
  onModelChange: (model: string) => void;
  onReasoningEffortChange: (effort: string | null) => void;
  onToolModeChange: (mode: WebWorkspaceToolMode) => void;
  onApprovalModeChange: (mode: WebApprovalMode) => void;
}

type TimelineEntry = ConversationEntry;

const INITIAL_TIMELINE_WINDOW = 120;
const TIMELINE_PAGE_SIZE = 80;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function ErrorBanner({ message, interruptedFollowUps = [] }: { message: string; interruptedFollowUps?: readonly string[] }) {
  const t = useTranslation();
  const { locale } = useLocale();
  return (
    <div className="rounded-xl border border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft-70)] px-4 py-3 text-sm">
      <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--cortx-status-danger)]">
        <span className="grid h-5 w-5 place-items-center rounded-full bg-[var(--cortx-status-danger-soft)] text-[11px]">!</span>
        {t('chat.stopped')}
      </div>
      <div className="mt-2 whitespace-pre-wrap text-[13px] leading-5 text-[var(--cortx-status-danger)]">{message}</div>
      {interruptedFollowUps.length > 0 && (
        <div className="mt-3 border-t border-[var(--cortx-status-danger-border)] pt-3 text-[12px] leading-5 text-[var(--cortx-status-danger)]">
          <div className="font-medium">
            {t(interruptedFollowUps.length === 1 ? 'chat.oneInterrupted' : 'chat.manyInterrupted', { count: formatNumber(locale, interruptedFollowUps.length) })}
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[var(--cortx-text-secondary)]">
            {interruptedFollowUps.slice(0, 3).map((followUp, index) => <li key={`${followUp}:${index}`}>{followUp}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

function EmptyConversation() {
  const t = useTranslation();
  return (
    <div className="mx-auto flex min-h-full w-full max-w-[760px] flex-col justify-center px-5 pb-24 pt-16 sm:px-8">
      <CortxMark className="mb-4 h-7 w-7 text-[var(--cortx-text-primary)]" />
      <h1 className="text-[24px] font-semibold tracking-tight text-[var(--cortx-text-primary)]">{t('chat.emptyTitle')}</h1>
      <p className="mt-2 text-sm text-[var(--cortx-text-tertiary)]">{t('chat.emptyDetail')}</p>
    </div>
  );
}

function buildTimeline(messages: AgentState['messages'], activity: ActivityEntry[]): TimelineEntry[] {
  return [
    ...messages.turns.map((turn, index) => ({
      kind: 'message' as const,
      key: `message:${turn.timestamp}:${index}`,
      timestamp: turn.timestamp,
      index,
      role: turn.role,
      turn,
    })),
    ...visibleActivityEntries(activity).map((entry, index) => ({
      kind: 'activity' as const,
      key: `activity:${entry.kind}:${entry.id}`,
      timestamp: entry.timestamp,
      index: messages.turns.length + index,
      activity: entry,
    })),
  ].sort((a, b) => a.timestamp - b.timestamp || a.index - b.index);
}

export function ChatView({
  sessionId,
  iteration = 0,
  runtimeSession,
  draft,
  onDraftChange,
  composerAvailable = true,
  messages,
  activity,
  toolCalls,
  agentSessions,
  contextUsage,
  tokenUsage,
  status,
  error,
  skills,
  agents,
  plugins,
  selectedAgentPluginIds,
  toolProfiles = [],
  models,
  model,
  reasoningEffort,
  promptHistory: sessionPromptHistory = [],
  queuedPrompts = [],
  workspaceFiles = [],
  onUploadAttachment,
  hasOlderHistory = false,
  isLoadingOlderHistory = false,
  toolMode,
  approvalMode,
  canChangeModes = status !== 'awaiting_user',
  canResume = false,
  onSend,
  onAbort,
  onResume,
  onAbandon,
  onSteerQueuedPrompt,
  onDeleteQueuedPrompt,
  onLoadOlderHistory,
  onLaunchAgent,
  onAgentPluginSelectionChange,
  onModelChange,
  onReasoningEffortChange,
  onToolModeChange,
  onApprovalModeChange,
}: ChatViewProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const scrollRef = useRef<HTMLDivElement>(null);
  const sessionUiStore = useMemo(browserSessionUiStateStore, []);
  const scrollRestoreRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const suppressNextAutoScrollRef = useRef(false);
  const [visibleTimelineCount, setVisibleTimelineCount] = useState(INITIAL_TIMELINE_WINDOW);
  const localRunStartedAt = useMemo(() => Date.now(), [sessionId, status]);
  const runStartedAt = runtimeSession?.runStartedAt ?? localRunStartedAt;

  useIsomorphicLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !sessionId) return undefined;
    const saved = sessionUiStore.read(sessionId);
    requestAnimationFrame(() => {
      if (!scrollRef.current) return;
      scrollRef.current.scrollTop = saved.stickToBottom ? scrollRef.current.scrollHeight : saved.scrollTop;
    });
    return () => {
      const current = scrollRef.current;
      if (!current) return;
      sessionUiStore.patch(sessionId, {
        scrollTop: current.scrollTop,
        stickToBottom: current.scrollHeight - current.scrollTop - current.clientHeight < 72,
      });
    };
  }, [sessionId, sessionUiStore]);

  useEffect(() => {
    setVisibleTimelineCount(INITIAL_TIMELINE_WINDOW);
  }, [sessionId]);

  useEffect(() => {
    if (scrollRestoreRef.current || suppressNextAutoScrollRef.current) {
      suppressNextAutoScrollRef.current = false;
      return;
    }
    if (sessionId && !sessionUiStore.read(sessionId).stickToBottom) return;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [sessionId, sessionUiStore, messages.currentText, messages.turns.length, activity, toolCalls.size, agentSessions.size, error]);

  const hasConversation =
    messages.turns.length > 0 ||
    activity.length > 0 ||
    Boolean(messages.currentText) ||
    Boolean(messages.currentThinking) ||
    Boolean(error) ||
    status === 'running';
  const timeline = useMemo(() => buildTimeline(messages, activity), [messages.turns, activity]);
  const displayedTimelineCount = Math.min(visibleTimelineCount, timeline.length);
  const hiddenTimelineCount = Math.max(0, timeline.length - displayedTimelineCount);
  const displayedTimeline = useMemo(
    () => hiddenTimelineCount === 0 ? timeline : timeline.slice(-displayedTimelineCount),
    [displayedTimelineCount, hiddenTimelineCount, timeline],
  );
  const nextOlderCount = Math.min(TIMELINE_PAGE_SIZE, hiddenTimelineCount);
  const hasTopHistoryControl = hiddenTimelineCount > 0 || hasOlderHistory;
  const loadOlderTimeline = useCallback(() => {
    if (hiddenTimelineCount === 0 || scrollRestoreRef.current) return;
    suppressNextAutoScrollRef.current = true;
    const scroll = scrollRef.current;
    if (scroll) {
      scrollRestoreRef.current = {
        scrollHeight: scroll.scrollHeight,
        scrollTop: scroll.scrollTop,
      };
    }
    setVisibleTimelineCount((count) => Math.min(timeline.length, count + TIMELINE_PAGE_SIZE));
  }, [hiddenTimelineCount, timeline.length]);
  const loadOlderHistory = useCallback(async () => {
    if (!hasOlderHistory || isLoadingOlderHistory || scrollRestoreRef.current) return;
    suppressNextAutoScrollRef.current = true;
    const scroll = scrollRef.current;
    if (scroll) {
      scrollRestoreRef.current = {
        scrollHeight: scroll.scrollHeight,
        scrollTop: scroll.scrollTop,
      };
    }
    await onLoadOlderHistory();
  }, [hasOlderHistory, isLoadingOlderHistory, onLoadOlderHistory]);
  const handleTimelineScroll = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    if (sessionId) sessionUiStore.patch(sessionId, { scrollTop: scroll.scrollTop, stickToBottom: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 72 });
    if (!hasTopHistoryControl) return;
    if (scroll.scrollTop > 72) return;
    if (hiddenTimelineCount > 0) loadOlderTimeline();
    else void loadOlderHistory();
  }, [hasTopHistoryControl, hiddenTimelineCount, loadOlderHistory, loadOlderTimeline, sessionId, sessionUiStore]);

  useIsomorphicLayoutEffect(() => {
    const restore = scrollRestoreRef.current;
    const scroll = scrollRef.current;
    if (!restore || !scroll) return;
    scroll.scrollTop = restore.scrollTop + (scroll.scrollHeight - restore.scrollHeight);
    scrollRestoreRef.current = null;
  });

  const promptHistoryMessages = useMemo(
    () =>
      buildPromptHistory(
        sessionPromptHistory,
        messages.turns.filter((turn) => turn.role === 'user').map((turn) => turn.content),
      ),
    [messages.turns, sessionPromptHistory],
  );
  const interruptedFollowUps = runtimeSession?.queuedInputs
    ? runtimeSession.queuedInputs
    .filter((input) => input.state === 'interrupted')
      .map((input) => input.message)
    : [];
  return (
    <section className="flex min-h-0 flex-1 flex-col bg-[var(--cortx-surface-main)]">
      <div
        ref={scrollRef}
        onScroll={handleTimelineScroll}
        className="min-h-0 flex-1 overscroll-contain overflow-y-auto"
      >
        {hasConversation ? (
          <div className="mx-auto flex w-full max-w-[840px] flex-col gap-5 px-4 pb-8 pt-4 sm:px-7 sm:pt-6">
            {hasTopHistoryControl && (
              <div className="flex flex-col items-center gap-1 text-center">
                <button
                  type="button"
                  onClick={() => {
                    if (hiddenTimelineCount > 0) loadOlderTimeline();
                    else void loadOlderHistory();
                  }}
                  disabled={hiddenTimelineCount === 0 && isLoadingOlderHistory}
                  className={`flex items-center gap-1.5 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 py-1.5 text-[11px] font-medium text-[var(--cortx-text-tertiary)] shadow-[var(--cortx-shadow-sm)] hover:border-[var(--cortx-border-strong)] hover:text-[var(--cortx-text-primary)] ${surface.focus}`}
                >
                  <RefreshIcon className={`h-3.5 w-3.5 ${isLoadingOlderHistory ? 'animate-spin' : ''}`} />
                  {hiddenTimelineCount > 0
                    ? t(nextOlderCount === 1 ? 'chat.loadOlderOne' : 'chat.loadOlderMany', { count: formatNumber(locale, nextOlderCount) })
                    : isLoadingOlderHistory
                      ? t('chat.loading')
                      : t('chat.loadHistory')}
                </button>
                <div className="text-[10px] text-[var(--cortx-text-faint)]">
                  {hiddenTimelineCount > 0
                    ? t(hiddenTimelineCount === 1 ? 'chat.scrollOne' : 'chat.scrollMany', { count: formatNumber(locale, hiddenTimelineCount) })
                    : t('chat.fetchHistory')}
                </div>
              </div>
            )}
            <ConversationTurns sessionId={sessionId} entries={displayedTimeline} />
            {messages.currentThinking && (
              <div className="ml-10">
                <ThinkingPanel content={messages.currentThinking} defaultOpen />
              </div>
            )}
            {messages.currentText && <StreamingText text={messages.currentText} />}
            {status === 'running' && !messages.currentText && !messages.currentThinking && (
              <RunProgress
                model={model}
                startedAt={runStartedAt}
                currentIteration={iteration}
                activity={activity}
              />
            )}
            {error && <ErrorBanner message={error} interruptedFollowUps={interruptedFollowUps} />}
          </div>
        ) : (
          <EmptyConversation />
        )}
      </div>

      {runtimeSession?.recoveryReview && (
        <section aria-label={t('chat.recovery')} className="mx-4 my-2 max-h-48 overflow-auto rounded-lg border border-[var(--cortx-border)] p-3 text-xs">
          {localizedRecoveryLines(runtimeSession, locale).map((line, index) => <p key={index} className="mb-1 break-words">{line}</p>)}
          <button type="button" className="mt-1 underline" disabled={!onAbandon || runtimeSession.isRunning}
            onClick={() => {
              if (runtimeSession.runId !== undefined && window.confirm(t('chat.confirmAbandon')))
                onAbandon?.(runtimeSession.runId);
            }}>{t('chat.abandon')}</button>
        </section>
      )}
      {canResume && !runtimeSession?.recoveryReview && (
        <div className="flex justify-center bg-[var(--cortx-surface-panel)] px-4 py-1">
          <button
            type="button"
            onClick={onResume}
            className={`flex items-center gap-1.5 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 py-1.5 text-[11px] font-medium text-[var(--cortx-text-secondary)] shadow-[var(--cortx-shadow-sm)] hover:bg-[var(--cortx-surface-soft)] ${surface.focus}`}
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            {t('composer.resume')}
          </button>
        </div>
      )}
      <PromptInput
        onSend={onSend}
        draft={draft}
        onDraftChange={onDraftChange}
        skills={skills}
        agents={agents}
        plugins={plugins}
        selectedAgentPluginIds={selectedAgentPluginIds}
        toolProfiles={toolProfiles}
        models={models}
        model={model}
        reasoningEffort={reasoningEffort}
        historyMessages={promptHistoryMessages}
        queuedPrompts={queuedPrompts}
        runtimeSession={runtimeSession}
        workspaceFiles={workspaceFiles}
        attachmentCapabilities={{
          directImages: runtimeSession?.capabilities?.inputImages === true || runtimeSession?.capabilities?.vision === true,
          workspaceTools: toolMode !== 'none',
          urls: runtimeSession?.capabilities?.urlInput !== false,
        }}
        onUploadAttachment={onUploadAttachment}
        disabled={!composerAvailable || status === 'awaiting_user' || Boolean(runtimeSession?.recoveryReview)}
        disabledPlaceholder={!composerAvailable ? t('action.createSession') : undefined}
        status={status}
        toolMode={toolMode}
        approvalMode={approvalMode}
        contextUsage={contextUsage}
        tokenUsage={tokenUsage}
        canChangeModes={canChangeModes}
        canResume={canResume}
        onAbort={onAbort}
        onResume={onResume}
        onSteerQueuedPrompt={onSteerQueuedPrompt}
        onDeleteQueuedPrompt={onDeleteQueuedPrompt}
        onLaunchAgent={onLaunchAgent}
        onAgentPluginSelectionChange={onAgentPluginSelectionChange}
        onModelChange={onModelChange}
        onReasoningEffortChange={onReasoningEffortChange}
        onToolModeChange={onToolModeChange}
        onApprovalModeChange={onApprovalModeChange}
      />
    </section>
  );
}

function localizedRecoveryLines(session: Pick<WebRuntimeSessionInfo, 'runId' | 'recoveryReview' | 'resumable'>, locale: string): string[] {
  const review = session.recoveryReview;
  if (!review) return [translate(locale, session.resumable ? 'recovery.resumable' : 'recovery.noCheckpoint')];
  return [
    translate(locale, 'recovery.run', { run: String(session.runId) }),
    translate(locale, 'recovery.compare'),
    ...review.map(call => [call.tool, call.id, translate(locale, `recovery.${call.status}`)].join(' · ')),
  ];
}
