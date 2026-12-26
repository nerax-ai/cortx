import { useTranslation } from '../../locales/locale';
import { useLayoutEffect, useReducer, useRef } from 'react';
import type { WebAgentInfo } from '@cortx-ai/client';
import { formatComposerSubmission, prepareComposerAttachments, type ComposerAttachment, type ComposerAttachmentCapabilities } from './attachments';

interface Draft {
  value: string;
  version: number;
  history: string[];
  attachments: ComposerAttachment[];
  agent: WebAgentInfo | null;
  sending: boolean;
  uploading: boolean;
  error: string | null;
  announcement: string;
}

/** Component-local editing state only. Runtime status remains owned by the Client. */
export function useComposerDraft(input: {
  owner: string;
  value?: string;
  /** Must be bound to this render's Session, never to the selection at call time. */
  onChange?: (value: string) => void;
  onSend: (message: string) => void | Promise<void>;
  onLaunchAgent?: (agent: WebAgentInfo, message: string) => void | Promise<void>;
  onUpload?: (file: File) => Promise<ComposerAttachment>;
  capabilities: ComposerAttachmentCapabilities;
  focus(): void;
}) {
  const t = useTranslation();
  const drafts = useRef(new Map<string, Draft>());
  const [, render] = useReducer((revision: number) => revision + 1, 0);
  const active = useRef(input.owner);
  const mounted = useRef(false);
  const selection = useRef(0);
  if (active.current !== input.owner) { active.current = input.owner; selection.current++; }
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; selection.current++; };
  }, []);
  let draft = drafts.current.get(input.owner);
  if (!draft) {
    draft = { value: '', version: 0, history: [], attachments: [], agent: null, sending: false, uploading: false, error: null, announcement: '' };
    drafts.current.set(input.owner, draft);
  }
  const state = draft;
  const value = input.value ?? state.value;
  const update = () => { if (mounted.current) render(); };
  function setValue(next: string | ((value: string) => string)) {
    state.value = typeof next === 'function' ? next(value) : next;
    state.version++;
    input.onChange?.(state.value);
    update();
  }
  function setAttachments(next: ComposerAttachment[] | ((current: ComposerAttachment[]) => ComposerAttachment[])) {
    state.attachments = typeof next === 'function' ? next(state.attachments) : next;
    state.error = null;
    update();
  }
  function setAgent(agent: WebAgentInfo | null) { state.agent = agent; update(); }
  async function submit(queued: boolean) {
    if (state.sending) return;
    const prepared = prepareComposerAttachments(state.attachments, input.capabilities);
    if (prepared.blockedReason) {
      const attachment = state.attachments.find(item => prepared.blockedReason === `${item.label} requires image input or workspace read tools.`);
      state.error = state.announcement = attachment ? t('dialogs.draft.image', { label: attachment.label }) : prepared.blockedReason;
      update();
      return;
    }
    const version = state.version;
    const generation = selection.current;
    const agent = state.agent;
    const submittedAttachments = new Set(state.attachments.map(attachment => attachment.id));
    state.sending = true;
    update();
    try {
      const message = formatComposerSubmission(value.trim(), prepared.accepted);
      if (agent) await input.onLaunchAgent?.(agent, message);
      else await input.onSend(message);
      if (!mounted.current) return;
      if (value.trim() && state.history.at(-1) !== value.trim()) state.history = [...state.history, value.trim()].slice(-100);
      if (state.version === version) setValue('');
      if (state.agent === agent) state.agent = null;
      const warning = prepared.warnings[0];
      const attachment = state.attachments.find(item => warning?.startsWith(`${item.label}: `));
      state.error = attachment && warning?.endsWith('URL input is unavailable for this model and was omitted.')
        ? t('dialogs.draft.url', { label: attachment.label })
        : attachment && warning?.endsWith('attached as a workspace file because the selected model has no direct image input.')
          ? t('dialogs.draft.file', { label: attachment.label }) : warning ?? null;
      state.attachments = state.attachments.filter(attachment => !submittedAttachments.has(attachment.id));
      state.announcement = queued ? t('dialogs.draft.queued') : t('dialogs.draft.started');
    } catch {
      // Preserve this Session's draft; the scoped workbench notice reports the failure.
    } finally {
      state.sending = false;
      update();
      if (mounted.current && selection.current === generation) requestAnimationFrame(() => {
        if (mounted.current && selection.current === generation) input.focus();
      });
    }
  }
  async function upload(files: FileList) {
    if (state.uploading) return;
    if (!input.onUpload) { state.error = t('dialogs.draft.unavailable'); update(); return; }
    state.uploading = true;
    state.error = null;
    update();
    try {
      for (const file of Array.from(files)) {
        const attachment = await input.onUpload(file);
        if (!mounted.current) return;
        state.attachments = [...state.attachments, attachment];
        update();
      }
      state.announcement = t('dialogs.draft.uploaded');
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    } finally { state.uploading = false; update(); }
  }
  return { value, setValue, attachments: state.attachments, setAttachments,
    selectedAgent: state.agent, setSelectedAgent: setAgent, localHistory: state.history,
    sending: state.sending, attachmentBusy: state.uploading, attachmentError: state.error,
    announcement: state.announcement, submit, uploadAttachments: upload };
}
