import { formatNumber, translate, useLocale, useTranslation } from '../locales/locale';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Select } from '@base-ui-components/react/select';
import type { AgentStatus, TokenUsage, WebRuntimeSessionInfo } from '@cortx-ai/client';
import type {
  WebAgentInfo,
  WebApprovalMode,
  WebModelInfo,
  WebReasoningEffortOption,
  WebSkillInfo,
  WebAgentPluginInfo,
  WebToolProfileInfo,
  WebWorkspaceToolMode,
} from '@cortx-ai/client';
import type { WebFollowUpAdmission } from '@cortx-ai/client';
import { compactPath, surface } from '../design';
import type { ContextUsageSummary } from '../context-usage';
import { ContextUsageButton } from './ContextUsageButton';
import { ShieldIcon } from './Icons';
import { ControlButton } from './ControlButton';
import { ArrowUpIcon, ChevronDownIcon, StopIcon } from './Icons';
import { AttachmentList, AttachmentTray } from '../features/composer/AttachmentTray';
import { type ComposerAttachment, type ComposerAttachmentCapabilities } from '../features/composer/attachments';
import { useComposerDraft } from '../features/composer/use-composer-draft';
import { resolveComposerRuntimeActions } from '../features/composer/runtime-actions';
import { composerTriggerAtCursor } from '../features/composer/trigger-items';
import { ResourceSelector } from '../features/composer/ResourceSelector';


const ACTION_MESSAGE_KEYS: Record<string, string> = {
  "Select a Session": "action.selectSession",
  "Create or select a Session to open its composer.": "action.createSession",
  "Repair storage": "action.repair",
  "Runtime durability failed; new mutations are fail-closed.": "action.durability",
  "Allow or deny in approval": "action.approval",
  "Approval must be answered in its scoped approval card.": "action.scopedApproval",
  "Answer request": "action.answer",
  "Answer the pending question before submitting another prompt.": "action.pending",
  "Aborting…": "action.aborting",
  "Runtime cleanup is in progress.": "action.cleanup",
  "Waiting for Runtime cleanup": "action.waitingCleanup",
  "Resume": "action.resume",
  "Resume from the authoritative Runtime checkpoint": "action.checkpoint",
  "Start recovery turn": "action.recover",
  "Enter recovery instructions.": "action.enterRecovery",
  "Runtime does not accept a new prompt.": "action.notAcceptNew",
  "Queue": "action.queue",
  "Runtime will confirm the authoritative queue position": "action.queuePosition",
  "Stop": "action.stop",
  "Abort the current Run": "action.abortRun",
  "Send": "action.send",
  "Runtime is not accepting prompts.": "action.notAccept",
  "Enter a message to send.": "action.enterMessage",
  "Run starts from the current Session configuration": "action.runStart",
};

export function localizedComposerActionText(locale: string, text: string): string {
  const key = ACTION_MESSAGE_KEYS[text];
  return key ? translate(locale, key) : text;
}

export interface QueuedPrompt {
  id: string;
  text: string;
  createdAt: number;
  state?: 'queued' | 'interrupted';
}

type PromptMenuItem =
  | {
      kind: 'agent';
      id: string;
      label: string;
      detail: string;
      disabled?: boolean;
      agent: WebAgentInfo;
    }
  | {
      kind: 'skill';
      id: string;
      label: string;
      detail: string;
      disabled?: boolean;
      insertText: string;
    }
  | {
      kind: 'command';
      id: string;
      label: string;
      detail: string;
      disabled?: boolean;
      run: () => void | Promise<unknown>;
    };

interface PromptInputProps {
  onSend: (message: string) => void | Promise<void>;
  draft?: string;
  onDraftChange?: (draft: string) => void;
  skills: WebSkillInfo[];
  agents?: WebAgentInfo[];
  plugins?: WebAgentPluginInfo[];
  selectedAgentPluginIds?: string[];
  toolProfiles?: WebToolProfileInfo[];
  models: WebModelInfo[];
  model?: string;
  reasoningEffort?: string;
  historyMessages?: string[];
  queuedPrompts?: QueuedPrompt[];
  runtimeSession?: WebRuntimeSessionInfo | null;
  workspaceFiles?: string[];
  attachmentCapabilities?: ComposerAttachmentCapabilities;
  onUploadAttachment?: (file: File) => Promise<ComposerAttachment>;
  disabled?: boolean;
  disabledPlaceholder?: string;
  status: AgentStatus;
  toolMode: WebWorkspaceToolMode;
  approvalMode: WebApprovalMode;
  contextUsage?: ContextUsageSummary;
  tokenUsage?: TokenUsage;
  canChangeModes: boolean;
  canResume?: boolean;
  onAbort: () => void;
  onResume: () => void;
  onSteerQueuedPrompt: (id: string) => void;
  onDeleteQueuedPrompt: (id: string) => void | Promise<boolean>;
  onLaunchAgent?: (agent: WebAgentInfo, prompt: string) => void | Promise<void>;
  onAgentPluginSelectionChange?: (ids: string[]) => void | Promise<void>;
  onModelChange: (model: string) => void;
  onReasoningEffortChange: (effort: string | null) => void;
  onToolModeChange: (mode: WebWorkspaceToolMode) => void;
  onApprovalModeChange: (mode: WebApprovalMode) => void;
}

interface PromptSelectOption<T extends string> {
  value: T;
  label: string;
}

const APPROVAL_MODE_OPTIONS: Array<PromptSelectOption<WebApprovalMode>> = [
  { value: 'interactive', label: 'Ask first' },
  { value: 'full-access', label: 'Full access' },
  { value: 'deny', label: 'Deny writes' },
];

function itemMatches(item: PromptMenuItem, query: string): boolean {
  if (!query) return true;
  const normalized = query.toLowerCase();
  return [item.label, item.detail].some((part) => part.toLowerCase().includes(normalized));
}

function useAutosizeTextArea(ref: RefObject<HTMLTextAreaElement | null>, value: string) {
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, [ref, value]);
}

interface PromptKeyEventLike {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export function isComposingPromptInput(event: PromptKeyEventLike): boolean {
  return Boolean(event.isComposing || event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229);
}

export function shouldSubmitPromptInput(event: PromptKeyEventLike): boolean {
  return event.key === 'Enter' && !event.shiftKey && !isComposingPromptInput(event);
}

export function buildPromptHistory(historyMessages: string[] = [], localHistory: string[] = []): string[] {
  const raw = [...historyMessages, ...localHistory].map((message) => message.trim()).filter(Boolean);
  const lastIndex = new Map<string, number>();
  raw.forEach((message, index) => lastIndex.set(message, index));
  return raw.filter((message, index) => lastIndex.get(message) === index).slice(-100);
}

function PromptSelect<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<PromptSelectOption<T>>;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const t = useTranslation();
  return (
    <Select.Root<T>
      value={value}
      items={options}
      disabled={disabled}
      modal={false}
      onValueChange={(nextValue) => {
        if (nextValue !== null) onChange(nextValue);
      }}
    >
      <Select.Trigger
        aria-label={t(label === 'Control' ? 'composer.control' : 'composer.tools')}
        title={t(label === 'Control' ? 'composer.approvalMode' : 'composer.toolProfile')}
        className={`flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-[var(--cortx-text-tertiary)] transition hover:bg-[var(--cortx-surface-soft)] hover:text-[var(--cortx-text-primary)] disabled:cursor-not-allowed disabled:text-[var(--cortx-text-faint)] data-[popup-open]:bg-[var(--cortx-surface-hover)] ${surface.focus}`}
      >
        {label === 'Control' ? <ShieldIcon className="h-4 w-4 shrink-0" /> : <span className="text-[var(--cortx-text-tertiary)]">{t('composer.tools')}</span>}
        <Select.Value className="truncate" />
        <Select.Icon className="text-[var(--cortx-text-faint)]">
          <ChevronDownIcon className="h-3 w-3" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner side="top" align="start" sideOffset={6} positionMethod="fixed" alignItemWithTrigger={false}>
          <Select.Popup className="z-50 min-w-40 overflow-hidden rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-1.5 text-sm text-[var(--cortx-text-secondary)] shadow-[var(--cortx-shadow-popover)] outline-none">
            <Select.List>
              {options.map((option) => (
                <Select.Item
                  key={option.value}
                  value={option.value}
                  className={`flex cursor-default items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-[12px] outline-none data-[highlighted]:bg-[var(--cortx-surface-soft)] data-[selected]:font-medium data-[disabled]:opacity-40 ${surface.focus}`}
                >
                  <Select.ItemText>{option.label}</Select.ItemText>
                  <Select.ItemIndicator className="text-[var(--cortx-text-tertiary)]">
                    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3 w-3">
                      <path
                        d="m3.5 8 3 3 6-6"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

function formatModelContext(tokens: number | undefined, locale: string): string | undefined {
  if (tokens === undefined) return undefined;
  if (tokens >= 1_000_000) return `${formatNumber(locale, tokens / 1_000_000, { minimumFractionDigits: tokens % 1_000_000 === 0 ? 0 : 1, maximumFractionDigits: tokens % 1_000_000 === 0 ? 0 : 1, useGrouping: false })}m`;
  if (tokens >= 1_000) return `${formatNumber(locale, Math.round(tokens / 1_000), { useGrouping: false })}k`;
  return formatNumber(locale, tokens, { useGrouping: false });
}

function modelLabel(model: WebModelInfo | undefined, fallback: string | undefined, locale: string): string {
  return model?.name ?? fallback ?? translate(locale, 'composer.fallbackModel');
}

function selectedReasoningLabel(
  options: WebReasoningEffortOption[] | undefined,
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  return options?.find((option) => option.value === value)?.label ?? value;
}

function ModelSelector({
  models,
  value,
  reasoningEffort,
  disabled,
  onModelChange,
  onReasoningEffortChange,
}: {
  models: WebModelInfo[];
  value?: string;
  reasoningEffort?: string;
  disabled?: boolean;
  onModelChange: (model: string) => void;
  onReasoningEffortChange: (effort: string | null) => void;
}) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ bottom: number; right: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const selectedModel = models.find((model) => model.id === value) ?? models[0];
  const reasoningOptions = selectedModel?.reasoningEfforts ?? [];
  const reasoningLabel = selectedReasoningLabel(reasoningOptions, reasoningEffort);
  const canOpen = !disabled && models.length > 0;

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;

    function updatePosition() {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (!rect) return;
      const panelWidth = 300;
      const right = Math.max(12, Math.min(window.innerWidth - rect.right, window.innerWidth - panelWidth - 12));
      const bottom = Math.max(12, window.innerHeight - rect.top + 8);
      setPosition({ bottom, right });
    }

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open]);

  const label = modelLabel(selectedModel, value, locale);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={t('composer.selectModel')}
        aria-expanded={open}
        disabled={!canOpen}
        onClick={() => setOpen((current) => !current)}
        className={`flex h-7 max-w-[220px] items-center gap-1.5 rounded-lg px-2 text-[11px] text-[var(--cortx-text-tertiary)] transition hover:bg-[var(--cortx-surface-soft)] disabled:cursor-not-allowed disabled:text-[var(--cortx-text-faint)] ${surface.focus}`}
      >
        <span className="truncate font-medium text-[var(--cortx-text-secondary)]">{label}</span>
        {reasoningLabel && <span className="truncate text-[var(--cortx-text-faint)]">{reasoningLabel}</span>}
        <ChevronDownIcon className="h-3 w-3 shrink-0 text-[var(--cortx-text-faint)]" />
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed z-[100] w-[300px] overflow-hidden rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-1.5 text-sm text-[var(--cortx-text-secondary)] shadow-[var(--cortx-shadow-modal)]"
            style={{
              bottom: position?.bottom ?? 56,
              right: position?.right ?? 12,
            }}
          >
            <div className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-[var(--cortx-text-faint)]">{t('composer.models')}</div>
            <div className="max-h-56 overflow-y-auto">
              {models.map((model) => {
                const selected = model.id === selectedModel?.id;
                const context = formatModelContext(model.contextWindowTokens, locale);
                return (
                  <button
                    key={model.id}
                    type="button"
                    onClick={() => {
                      onModelChange(model.id);
                      if (!model.reasoningEfforts?.some((option) => option.value === reasoningEffort)) {
                        onReasoningEffortChange(null);
                      }
                    }}
                    className={`flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left outline-none ${
                      selected
                        ? 'bg-[var(--cortx-surface-active)] text-[var(--cortx-text-primary)]'
                        : 'hover:bg-[var(--cortx-surface-soft)]'
                    } ${surface.focus}`}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">{model.name}</span>
                    {context && <span className="shrink-0 font-mono text-[11px] text-[var(--cortx-text-faint)]">{context}</span>}
                    {selected && (
                      <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--cortx-text-secondary)]">
                        <path
                          d="m3.5 8 3 3 6-6"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.7"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                  </button>
                );
              })}
            </div>

            {reasoningOptions.length > 0 && (
              <div className="mt-1 border-t border-[var(--cortx-border)] pt-1">
                <div className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-[var(--cortx-text-faint)]">
                  {t('composer.reasoning')}
                </div>
                <button
                  type="button"
                  onClick={() => onReasoningEffortChange(null)}
                  className={`flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-[var(--cortx-surface-soft)] ${surface.focus}`}
                >
                  <span className="min-w-0 flex-1 truncate">{t('composer.off')}</span>
                  {!reasoningEffort && (
                    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--cortx-text-secondary)]">
                      <path
                        d="m3.5 8 3 3 6-6"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </button>
                {reasoningOptions.map((option) => {
                  const selected = option.value === reasoningEffort;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => onReasoningEffortChange(option.value)}
                      className={`flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left outline-none ${
                        selected ? 'bg-[var(--cortx-surface-hover)] text-[var(--cortx-text-primary)]' : 'hover:bg-[var(--cortx-surface-soft)]'
                      } ${surface.focus}`}
                    >
                      <span className="min-w-0 flex-1 truncate">{option.label}</span>
                      {selected && (
                        <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--cortx-text-secondary)]">
                          <path
                            d="m3.5 8 3 3 6-6"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.7"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
function SendIcon({ running }: { running: boolean }) {
  return running ? <StopIcon className="h-4 w-4" /> : <ArrowUpIcon className="h-[18px] w-[18px]" />;
}

export function PromptInput({
  onSend,
  draft,
  onDraftChange,
  skills,
  agents = [],
  plugins = [],
  selectedAgentPluginIds = [],
  toolProfiles = [],
  models,
  model,
  reasoningEffort,
  historyMessages = [],
  queuedPrompts = [],
  runtimeSession,
  workspaceFiles = [],
  attachmentCapabilities,
  onUploadAttachment,
  disabled,
  disabledPlaceholder,
  status,
  toolMode,
  approvalMode,
  contextUsage,
  tokenUsage,
  canChangeModes,
  canResume = false,
  onAbort,
  onResume,
  onSteerQueuedPrompt,
  onDeleteQueuedPrompt,
  onLaunchAgent,
  onAgentPluginSelectionChange,
  onModelChange,
  onReasoningEffortChange,
  onToolModeChange,
  onApprovalModeChange,
}: PromptInputProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const effectiveAttachmentCapabilities = attachmentCapabilities ?? { directImages: false, workspaceTools: toolMode !== 'none', urls: true };
  const owner = `${runtimeSession?.runtimeIncarnation ?? ''}:${runtimeSession?.id ?? ''}`;
  const composer = useComposerDraft({ owner, value: draft, onChange: onDraftChange,
    onSend, onLaunchAgent, onUpload: onUploadAttachment, capabilities: effectiveAttachmentCapabilities,
    focus: () => textareaRef.current?.focus() });
  const { value, setValue, localHistory, sending, selectedAgent, setSelectedAgent,
    attachments, setAttachments, attachmentBusy, attachmentError, announcement, uploadAttachments } = composer;
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [historyDraft, setHistoryDraft] = useState('');
  const [selectedMenuIndex, setSelectedMenuIndex] = useState(0);
  useEffect(() => { setHistoryIndex(null); setHistoryDraft(''); setSelectedMenuIndex(0); }, [owner]);
  useAutosizeTextArea(textareaRef, value);
  const history = useMemo(() => buildPromptHistory(historyMessages, localHistory), [historyMessages, localHistory]);

  const actionModel = resolveComposerRuntimeActions({
    available: !disabled || Boolean(runtimeSession),
    runPhase: runtimeSession?.runPhase ?? (status === 'running' ? 'running' : status === 'awaiting_user' ? 'waiting_user' : 'idle'),
    sessionHealth: runtimeSession?.sessionHealth ?? 'healthy',
    hasInput: Boolean(value.trim() || attachments.length),
    resumable: runtimeSession?.resumable ?? canResume,
    acceptsPrompt: runtimeSession?.acceptsPrompt ?? !disabled,
  });
  const placeholder = disabled
    ? disabledPlaceholder ?? t('composer.answerPending')
    : status === 'running'
      ? t('composer.followup')
      : t('composer.ask');
  const toolModeOptions = useMemo(() => profileSelectOptions(toolProfiles, toolMode, locale), [toolProfiles, toolMode, locale]);
  const menuItems = useMemo<PromptMenuItem[]>(
    () => [
      {
        kind: 'command',
        id: 'stop',
        label: '/stop',
        detail: t('composer.stopDetail'),
        disabled: status !== 'running',
        run: onAbort,
      },
      {
        kind: 'command',
        id: 'resume',
        label: '/resume',
        detail: t('composer.resumeDetail'),
        disabled: !canResume,
        run: onResume,
      },
      ...toolModeOptions.map((option) => ({
        kind: 'command' as const,
        id: `tools-${option.value}`,
        label: `/tools ${option.value}`,
        detail: t('composer.toolsDetail', { label: option.label }),
        disabled: !canChangeModes,
        run: () => onToolModeChange(option.value),
      })),
      ...[['interactive', 'ask'] as const, ['full-access', 'full'] as const, ['deny', 'deny'] as const].map(
        ([mode, label]) => ({
          kind: 'command' as const,
          id: `control-${mode}`,
          label: `/control ${label}`,
          detail: t('composer.controlDetail', { mode }),
          disabled: !canChangeModes,
          run: () => onApprovalModeChange(mode),
        }),
      ),
      ...agents.map((spec) => ({
        kind: 'agent' as const,
        id: `agent-${spec.plugin}/${spec.id}`,
        label: `/agent ${spec.name}`,
        detail: spec.description ?? `${spec.plugin}/${spec.id}`,
        disabled: !onLaunchAgent || !canChangeModes,
        agent: spec,
      })),
      ...agents.map((spec) => ({
        kind: 'agent' as const,
        id: `mention-agent-${spec.plugin}/${spec.id}`,
        label: `@agent:${spec.name}`,
        detail: spec.description ?? `${spec.plugin}/${spec.id}`,
        disabled: !onLaunchAgent || !canChangeModes,
        agent: spec,
      })),
      ...workspaceFiles.slice(0, 200).map((path) => ({
        kind: 'skill' as const,
        id: `mention-file-${path}`,
        label: `@file:${path}`,
        detail: t('composer.workspaceFile'),
        insertText: `@file:${path} `,
      })),
      ...history.slice(-20).reverse().map((prompt, index) => ({
        kind: 'skill' as const,
        id: `prompt-${index}-${prompt}`,
        label: `/prompt ${prompt.slice(0, 36)}`,
        detail: t('composer.recentPrompt'),
        insertText: prompt,
      })),
      ...skills.map((skill) => ({
        kind: 'skill' as const,
        id: `skill-${skill.name}`,
        label: `/${skill.name}`,
        detail: skill.description,
        insertText: `/${skill.name} `,
      })),
    ],
    [
      locale,
      canChangeModes,
      canResume,
      onAbort,
      onLaunchAgent,
      onApprovalModeChange,
      onResume,
      onToolModeChange,
      agents,
      skills,
      status,
      toolModeOptions,
      workspaceFiles,
      history,
    ],
  );
  const trigger = !disabled ? composerTriggerAtCursor(value, textareaRef.current?.selectionStart ?? value.length) : null;
  const slashMenuOpen = Boolean(trigger);
  const slashQuery = trigger?.query ?? '';
  const filteredMenuItems = trigger
    ? menuItems.filter((item) => item.label.startsWith(trigger.trigger) && itemMatches(item, slashQuery)).slice(0, 12)
    : [];

  useEffect(() => {
    setSelectedMenuIndex(0);
  }, [slashQuery, filteredMenuItems.length]);

  function resetHistoryNavigation() {
    setHistoryIndex(null);
    setHistoryDraft('');
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (isComposingPromptInput(e)) return;

    if (slashMenuOpen && filteredMenuItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedMenuIndex((index) => (index + 1) % filteredMenuItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedMenuIndex((index) => (index - 1 + filteredMenuItems.length) % filteredMenuItems.length);
        return;
      }
      const hasArguments = trigger?.trigger === '/' && /^\/\S+\s/.test(value);
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !hasArguments)) {
        e.preventDefault();
        selectMenuItem(filteredMenuItems[selectedMenuIndex]);
        return;
      }
    }

    if (!slashMenuOpen && e.key === 'ArrowUp' && history.length > 0) {
      const atStart = (e.currentTarget.selectionStart ?? 0) === 0 && (e.currentTarget.selectionEnd ?? 0) === 0;
      if (atStart || !value) {
        e.preventDefault();
        const nextIndex = historyIndex === null ? history.length - 1 : Math.max(0, historyIndex - 1);
        if (historyIndex === null) setHistoryDraft(value);
        setHistoryIndex(nextIndex);
        setValue(history[nextIndex]);
        return;
      }
    }

    if (!slashMenuOpen && e.key === 'ArrowDown' && historyIndex !== null) {
      e.preventDefault();
      const nextIndex = historyIndex + 1;
      if (nextIndex >= history.length) {
        setHistoryIndex(null);
        setValue(historyDraft);
      } else {
        setHistoryIndex(nextIndex);
        setValue(history[nextIndex]);
      }
      return;
    }

    if (shouldSubmitPromptInput(e)) {
      e.preventDefault();
      void submit();
    }
  }

  function selectMenuItem(item: PromptMenuItem | undefined) {
    if (!item || item.disabled) return;
    if (item.kind === 'agent') {
      const currentTrigger = composerTriggerAtCursor(value, textareaRef.current?.selectionStart ?? value.length);
      if (currentTrigger) setValue(`${value.slice(0, currentTrigger.start)}${value.slice(textareaRef.current?.selectionStart ?? value.length)}`);
      setSelectedAgent(item.agent);
      resetHistoryNavigation();
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    if (item.kind === 'skill') {
      const currentTrigger = composerTriggerAtCursor(value, textareaRef.current?.selectionStart ?? value.length);
      const next = currentTrigger
        ? `${value.slice(0, currentTrigger.start)}${item.insertText}${value.slice(textareaRef.current?.selectionStart ?? value.length)}`
        : item.insertText;
      setValue(next);
      resetHistoryNavigation();
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        const cursor = currentTrigger ? currentTrigger.start + item.insertText.length : item.insertText.length;
        textareaRef.current?.setSelectionRange(cursor, cursor);
      });
      return;
    }
    setValue('');
    resetHistoryNavigation();
    void item.run();
  }

  async function submit() {
    const trimmed = value.trim();
    if ((!trimmed && attachments.length === 0) || disabled || sending) return;
    if (selectedAgent && (!trimmed || !onLaunchAgent || !canChangeModes)) return;
    resetHistoryNavigation();
    await composer.submit(actionModel.primary === 'queue');
  }

  function runPrimaryAction() {
    if (actionModel.primary === 'abort') onAbort();
    else if (actionModel.primary === 'resume') onResume();
    else if (actionModel.primary === 'send' || actionModel.primary === 'queue' || actionModel.primary === 'recover') void submit();
  }

  const currentDraft = useRef({ owner, value });
  useLayoutEffect(() => { currentDraft.current = { owner, value }; }, [owner, value]);

  async function editQueuedPrompt(prompt: QueuedPrompt) {
    if (value || !await onDeleteQueuedPrompt(prompt.id)) return;
    if (currentDraft.current.owner !== owner || currentDraft.current.value || !textareaRef.current) return;
    setValue(prompt.text);
    resetHistoryNavigation();
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(prompt.text.length, prompt.text.length);
    });
  }

  return (
    <div className="bg-gradient-to-t from-[var(--cortx-surface-main)] via-[var(--cortx-surface-main-95)] to-transparent px-3 pb-3 pt-2 sm:px-6 sm:pb-5">
      <div className="relative mx-auto max-w-[840px]">
        {selectedAgent && (
          <div className="mb-2 flex items-center gap-2 text-xs text-[var(--cortx-text-secondary)]" role="status">
            <span>{t('composer.agentTask', { name: selectedAgent.name })}</span>
            <button type="button" disabled={sending} onClick={() => setSelectedAgent(null)} aria-label={t('composer.clearAgent')}>×</button>
          </div>
        )}
        {slashMenuOpen && filteredMenuItems.length > 0 && (
          <div className="absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel-95)] shadow-[var(--cortx-shadow-modal)] backdrop-blur-xl">
            <div className="max-h-80 overflow-y-auto p-1.5">
              {filteredMenuItems.map((item, index) => {
                const selected = index === selectedMenuIndex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={item.disabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => selectMenuItem(item)}
                    className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors ${
                      selected
                        ? 'bg-[var(--cortx-surface-active)] text-[var(--cortx-text-primary)]'
                        : 'text-[var(--cortx-text-secondary)] hover:bg-[var(--cortx-surface-soft)]'
                    } disabled:cursor-not-allowed disabled:opacity-40 ${surface.focus}`}
                  >
                    <span className="grid h-5 w-5 shrink-0 place-items-center rounded-md border border-[var(--cortx-border)] text-[11px] text-[var(--cortx-text-tertiary)]">
                      {item.label.startsWith('@') ? '@' : item.kind === 'skill' ? 'S' : '/'}
                    </span>
                    <span className="shrink-0 font-medium">{item.label.replace(/^\//, '')}</span>
                    <span className="min-w-0 flex-1 truncate text-[var(--cortx-text-faint)]">{item.detail}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="prompt-box rounded-[18px] border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] shadow-[var(--cortx-shadow-composer)] transition focus-within:border-[var(--cortx-border-strong)] focus-within:ring-2 focus-within:ring-[var(--cortx-focus-ring)]">
          {!!runtimeSession?.inputReceipts?.length && (
            <details className="max-h-40 overflow-auto px-3 py-2 text-xs text-[var(--cortx-text-secondary)]">
              <summary className="cursor-pointer">{t('composer.recent', { count: formatNumber(locale, runtimeSession.inputReceipts.length) })}</summary>
              {runtimeSession.inputReceipts.slice().reverse().map(item => (
                <div key={item.inputId} className="my-2 break-words">
                  <strong>{localizedReceiptLabel(item, locale)}</strong> · {item.message}
                  {item.state === 'queued' && item.mode === 'steer' &&
                    <button type="button" className="ml-2 underline" disabled={disabled}
                      onClick={() => void onDeleteQueuedPrompt(item.inputId)}>{t('composer.withdraw')}</button>}
                </div>
              ))}
            </details>
          )}
          {queuedPrompts.length > 0 && (
            <div className="mx-3 mt-3 overflow-hidden rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)]">
              <div className="border-b border-[var(--cortx-border)] px-3 py-1.5 text-[10px] font-medium text-[var(--cortx-text-faint)]">
                {t('composer.queued')}
              </div>
              <div className="divide-y divide-[var(--cortx-border)]">
                {queuedPrompts.map((prompt) => (
                  <div key={prompt.id} className="flex items-start gap-3 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="whitespace-pre-wrap text-sm leading-5 text-[var(--cortx-text-secondary)]">{prompt.text}</p>
                      <span className="mt-1 inline-block text-[10px] uppercase tracking-[0.14em] text-[var(--cortx-text-faint)]">
                        {t(`composer.state.${prompt.state ?? 'queued'}`)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onSteerQueuedPrompt(prompt.id)}
                        disabled={disabled || !runtimeSession?.isRunning || prompt.state === 'interrupted'}
                        className={`rounded-md px-2 py-1 text-xs font-medium text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-panel)] hover:text-[var(--cortx-text-primary)] disabled:text-[var(--cortx-text-disabled)] ${surface.focus}`}
                      >
                        {t('composer.steer')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void editQueuedPrompt(prompt)}
                        disabled={disabled || Boolean(value)}
                        className={`rounded-md px-2 py-1 text-xs text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-panel)] hover:text-[var(--cortx-text-primary)] disabled:text-[var(--cortx-text-disabled)] ${surface.focus}`}
                      >
                        {t('composer.edit')}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteQueuedPrompt(prompt.id)}
                        disabled={disabled}
                        className={`rounded-md px-2 py-1 text-xs text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-panel)] hover:text-[var(--cortx-status-danger)] disabled:text-[var(--cortx-text-disabled)] ${surface.focus}`}
                      >
                        {t('composer.delete')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="prompt-body">
            <AttachmentList attachments={attachments} onRemove={(id) => setAttachments(current => current.filter(item => item.id !== id))} />
            <textarea
              ref={textareaRef}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                resetHistoryNavigation();
              }}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              disabled={disabled || sending || actionModel.focusTarget !== 'composer'}
              aria-describedby="composer-action-reason composer-announcement"
              rows={1}
              className="block max-h-52 min-h-14 w-full resize-none border-0 bg-transparent px-4 pb-1.5 pt-3 text-[15px] leading-6 text-[var(--cortx-text-primary)] outline-none placeholder:text-[var(--cortx-text-faint)] focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0 disabled:opacity-40"
            />
          </div>
          <div className="prompt-toolbar flex flex-wrap items-center gap-1 px-2.5 pb-2.5 text-xs text-[var(--cortx-text-tertiary)]">
            <div key={owner} className="prompt-modes flex min-w-0 items-center gap-1">
              <AttachmentTray
                busy={attachmentBusy}
                error={attachmentError}
                onUpload={(files) => void uploadAttachments(files)}
                onAdd={(attachment) => setAttachments((current) => [...current, attachment])}
              />
              <ResourceSelector
                agents={agents}
                plugins={plugins}
                selectedAgentPluginIds={selectedAgentPluginIds}
                disabled={disabled}
                onSelectAgent={onLaunchAgent && canChangeModes && !sending ? (agent) => {
                  setSelectedAgent(agent);
                  requestAnimationFrame(() => textareaRef.current?.focus());
                } : undefined}
                onAgentPluginSelectionChange={canChangeModes && !sending ? onAgentPluginSelectionChange : undefined}
              />
              <PromptSelect
                label="Tools"
                value={toolMode}
                options={toolModeOptions}
                disabled={!canChangeModes}
                onChange={onToolModeChange}
              />
              <PromptSelect
                label="Control"
                value={approvalMode}
                options={APPROVAL_MODE_OPTIONS.map(option => ({ ...option, label: t(option.value === 'interactive' ? 'composer.askFirst' : option.value === 'full-access' ? 'composer.fullAccess' : 'composer.denyWrites') }))}
                disabled={!canChangeModes}
                onChange={onApprovalModeChange}
              />
            </div>
            <div className="prompt-send ml-auto flex min-w-0 items-center gap-1">
              {actionModel.secondary.includes('abort') && actionModel.primary !== 'abort' && (
                <button type="button" onClick={onAbort} className={`h-8 rounded-lg px-2 text-[11px] font-medium text-[var(--cortx-status-danger)] hover:bg-[var(--cortx-status-danger-soft)] ${surface.focus}`}>{t('composer.stop')}</button>
              )}
              <ModelSelector
                models={models}
                value={model}
                reasoningEffort={reasoningEffort}
                disabled={!canChangeModes}
                onModelChange={onModelChange}
                onReasoningEffortChange={onReasoningEffortChange}
              />
              {contextUsage && <ContextUsageButton summary={contextUsage} sessionTokenUsage={tokenUsage} />}
              <ControlButton
                aria-label={actionModel.primary === 'abort' ? t('composer.stopTurn') : localizedComposerActionText(locale, actionModel.primaryLabel)}
                title={localizedComposerActionText(locale, actionModel.disabledReason ?? actionModel.confirmation ?? actionModel.primaryLabel)}
                tone={actionModel.primary === 'abort' ? 'danger' : 'primary'}
                onClick={runPrimaryAction}
                disabled={disabled || sending || actionModel.disabled || !['send', 'queue', 'recover', 'resume', 'abort'].includes(actionModel.primary)}
                className="flex h-8 min-w-8 items-center justify-center rounded-full !px-2 leading-none shadow-sm"
              >
                {actionModel.primary === 'queue' ? <span className="text-[10px] font-semibold">{t('composer.queue')}</span> : actionModel.primary === 'resume' ? <span className="text-[10px] font-semibold">{t('composer.resume')}</span> : <SendIcon running={actionModel.primary === 'abort'} />}
              </ControlButton>
            </div>
          </div>
          <div id="composer-action-reason" className="sr-only">{actionModel.disabledReason && localizedComposerActionText(locale, actionModel.disabledReason)}</div>
          <div id="composer-announcement" role="status" aria-live="polite" className="sr-only">{announcement}</div>
        </div>
      </div>
    </div>
  );
}

function profileSelectOptions(
  profiles: WebToolProfileInfo[],
  current: WebWorkspaceToolMode,
  locale: string,
): Array<PromptSelectOption<WebWorkspaceToolMode>> {
  const options = profiles.map((profile) => ({
    value: profile.use,
    label: profile.name ?? labelFromToolProfileId(profile.id),
  }));
  if (current && !options.some((option) => option.value === current)) {
    options.unshift({ value: current, label: current === 'none' ? translate(locale, 'composer.noTools') : labelFromToolProfileId(current) });
  }
  return options.length ? options : [{ value: 'none', label: translate(locale, 'composer.noTools') }];
}

function labelFromToolProfileId(value: string): string {
  if (!value) return 'None';
  const label = value
    .split(/[./:_-]+/)
    .filter(Boolean)
    .map((part) => part.toLowerCase())
    .join(' ');
  return label.slice(0, 1).toUpperCase() + label.slice(1);
}

function localizedReceiptLabel(item: WebFollowUpAdmission, locale: string): string {
  const delivery = item.delivery ?? 'unknown';
  const status = translate(locale, `receipt.${delivery}`, { iteration: item.iteration ?? '?' });
  return translate(locale, 'receipt.label', { run: item.runId ?? '?', mode: translate(locale, item.mode === 'steer' ? 'receipt.steer' : 'receipt.followup'), status });
}
