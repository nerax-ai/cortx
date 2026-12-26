import { formatNumber as formatLocaleNumber, useLocale, useTranslation } from '../../locales/locale';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PortableProjectSession } from '@cortx-ai/sdk/envelopes';
import type { AgentsController, AgentsControllerSnapshot } from '@cortx-ai/client';
import { usePanelAction } from '../orchestration/use-panel-action';

interface ChildAgentsHubProps {
  controller: AgentsController;
  snapshot: AgentsControllerSnapshot;
  projectId: string;
  parentSession: PortableProjectSession;
  model: string;
  onNavigate(sessionId: string): void | Promise<void>;
  onClose(): void;
}

export function ChildAgentsHub(props: ChildAgentsHubProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const formatNumber = (value: number) => formatLocaleNumber(locale, value);
  const dialog = useRef<HTMLDivElement>(null);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [message, setMessage] = useState('');
  const { busy, error, run: perform } = usePanelAction(props.controller, JSON.stringify([props.projectId, props.parentSession.sessionId]));
  const children = props.snapshot.parentSessionId === props.parentSession.sessionId ? props.snapshot.children : [];
  const selected = children.find((child) => child.sessionId === props.snapshot.selectedChildSessionId)
    ?? children[0];

  useEffect(() => {
    // Child operations can replace the focused button. Escape must also work
    // when focus has fallen back to body, not just while a child input owns it.
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      // Search/command/approval dialogs can overlay this panel. Let their own
      // keyboard handler win even before their initial focus effect has run.
      if ([...document.querySelectorAll('[role="dialog"]')].some(node => node !== dialog.current && node.getClientRects().length > 0)) return;
      event.preventDefault(); event.stopPropagation(); props.onClose();
    };
    window.addEventListener('keydown', close, true);
    return () => window.removeEventListener('keydown', close, true);
  }, [props.onClose]);

  useEffect(() => {
    void props.controller.loadChildren({ projectId: props.projectId, parentSessionId: props.parentSession.sessionId })
      .catch(() => undefined);
  }, [props.controller, props.parentSession.sessionId, props.projectId]);

  async function run(operation: (current: () => boolean) => Promise<unknown>) {
    await perform(async (current) => {
      await operation(current);
      if (current()) await props.controller.loadChildren({ projectId: props.projectId, parentSessionId: props.parentSession.sessionId });
    });
  }

  async function createChild() {
    if (!title.trim() || !prompt.trim()) return;
    await run(async (current) => {
      await props.controller.createChildSession({
        projectId: props.projectId,
        parentSessionId: props.parentSession.sessionId,
        expectedParentRevision: props.parentSession.revision,
        title: title.trim(),
        prompt: prompt.trim(),
        delegation: {
          capabilities: ['workspace.read'],
          models: [props.model],
          tools: sessionStrings(props.parentSession, 'tools'),
          skills: sessionStrings(props.parentSession, 'skills'),
          egressDestinations: [],
          permissionProfile: 'standard',
        },
      });
      if (current()) {
        setTitle(value => value === title ? '' : value);
        setPrompt(value => value === prompt ? '' : value);
      }
    });
  }

  return (
    <div ref={dialog} role="dialog" aria-modal="true" aria-label={t('activity.parallel.agents')} className="absolute inset-0 z-30 flex min-h-0 flex-col bg-[var(--cortx-surface-canvas)]">
      <header className="flex min-h-14 items-center justify-between gap-3 border-b border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-4">
        <div>
          <h2 className="text-sm font-semibold text-[var(--cortx-text-primary)]">{t('activity.parallel.agents')}</h2>
          <p className="mt-0.5 text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.independent.child.sessions.budgets.and.conversations')}</p>
        </div>
        <button type="button" aria-label={t('activity.close.parallel.agents')} onClick={props.onClose} className="grid h-9 w-9 place-items-center rounded-lg border border-[var(--cortx-border)] text-[var(--cortx-text-tertiary)]">×</button>
      </header>

      <main className="grid min-h-0 flex-1 lg:grid-cols-[minmax(280px,0.9fr)_minmax(360px,1.3fr)]">
        <section className="min-h-0 overflow-y-auto border-b border-[var(--cortx-border)] p-4 lg:border-b-0 lg:border-r">
          <form className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-3" onSubmit={(event) => { event.preventDefault(); void createChild(); }}>
            <h3 className="text-xs font-semibold text-[var(--cortx-text-primary)]">{t('activity.create.child.session')}</h3>
            <p className="mt-1 text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.starts.a.separate.conversation.with.the.bounded.model.workspace.tools.skills.and.permission.intersection')}</p>
            <input aria-label={t('activity.child.session.title')} value={title} onChange={(event) => setTitle(event.target.value)} placeholder={t('activity.short.child.session.title')} className="mt-3 h-9 w-full rounded-lg border border-[var(--cortx-border)] px-3 text-xs" />
            <textarea aria-label={t('activity.child.session.prompt')} value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder={t('activity.describe.bounded.work')} className="mt-2 min-h-20 w-full rounded-lg border border-[var(--cortx-border)] px-3 py-2 text-xs" />
            <button type="submit" disabled={busy || !title.trim() || !prompt.trim()} className="mt-2 min-h-9 rounded-lg cortx-action-primary px-3 text-xs font-medium disabled:opacity-40">{t('activity.create.child.session')}</button>
          </form>

          <div className="mt-3 space-y-2">
            {children.map((child) => (
              <ChildCard
                key={child.sessionId}
                session={child}
                selected={child.sessionId === selected?.sessionId}
                disabled={busy}
                onSelect={() => props.controller.selectChild(child.sessionId)}
              />
            ))}
            {!children.length && <p className="rounded-xl border border-dashed border-[var(--cortx-border)] p-4 text-xs text-[var(--cortx-text-tertiary)]">{t('activity.no.child.sessions.yet.parent.work.remains.in.its.own.conversation')}</p>}
          </div>
        </section>

        <section className="min-h-0 overflow-y-auto p-4">
          {selected?.childWork ? (
            <div>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2"><h3 className="text-sm font-semibold text-[var(--cortx-text-primary)]">{selected.title}</h3>{selected.childWork.attention && <span className="rounded-full bg-[var(--cortx-status-attention-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--cortx-status-attention)]">{t('activity.needs.attention')}</span>}</div>
                  <p className="mt-1 text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.independentConversation', { id: selected.sessionId })}</p>
                </div>
                <button type="button" onClick={() => void props.onNavigate(selected.sessionId)} className="min-h-9 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 text-xs">{t('activity.open.child.conversation')}</button>
              </div>

              <dl className="mt-4 grid gap-2 sm:grid-cols-2">
                <Fact label={t('activity.status')} value={statusLabel(selected, t)} />
                <Fact label={t('activity.progress')} value={progressLabel(selected, t)} />
                <Fact label={t('activity.token.budget')} value={t('activity.tokenBudgetValue', { used: formatNumber(selected.childWork.budget.consumedTokens), total: formatNumber(selected.childWork.budget.maxTokens) })} />
                <Fact label={t('activity.time.budget')} value={`${formatDuration(selected.childWork.budget.elapsedMs)} / ${formatDuration(selected.childWork.budget.maxTimeMs)}`} />
                <Fact label={t('activity.recursion')} value={t('activity.depth', { depth: selected.childWork.depth, max: selected.childWork.budget.maxDepth })} />
                <Fact label={t('activity.delegation')} value={`${selected.childWork.delegation.permissionProfile} · ${selected.childWork.delegation.capabilities.join(', ') || t('activity.noActions')}`} />
              </dl>
              {selected.childWork.stopReason && <p className="mt-3 rounded-lg border border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] px-3 py-2 text-xs text-[var(--cortx-status-attention)]">{selected.childWork.stopReason.code}: {selected.childWork.stopReason.message}</p>}

              <section className="mt-5 rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-3">
                <h4 className="text-xs font-semibold text-[var(--cortx-text-primary)]">{t('activity.parent.controls')}</h4>
                <p className="mt-1 text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.messages.are.delivered.to.the.child.session.and.remain.outside.the.parent.timeline')}</p>
                <textarea aria-label={t('activity.message.child')} value={message} onChange={(event) => setMessage(event.target.value)} placeholder={t('activity.message.child')} className="mt-3 min-h-16 w-full rounded-lg border border-[var(--cortx-border)] px-3 py-2 text-xs" />
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" disabled={busy || !message.trim()} onClick={() => void run(async (current) => { await props.controller.messageChild({ projectId: props.projectId, parentSessionId: props.parentSession.sessionId, childSessionId: selected.sessionId, expectedRevision: selected.revision, message: message.trim() }); if (current()) setMessage(value => value === message ? '' : value); })} className="min-h-9 rounded-lg cortx-action-primary px-3 text-xs font-medium disabled:opacity-40">{t('activity.message.child')}</button>
                  <button type="button" disabled={busy || !['queued', 'running', 'attention_required'].includes(selected.childWork.status)} onClick={() => void run(() => props.controller.interruptChild({ projectId: props.projectId, parentSessionId: props.parentSession.sessionId, childSessionId: selected.sessionId, expectedRevision: selected.revision, reason: 'Interrupted from parent Session' }))} className="min-h-9 rounded-lg border border-[var(--cortx-status-danger-border)] px-3 text-xs text-[var(--cortx-status-danger)] disabled:opacity-40">{t('activity.interrupt')}</button>
                </div>
                {selected.childWork.messages.length > 0 && <div className="mt-3 space-y-2">{selected.childWork.messages.map((entry) => <p key={entry.messageId} className="rounded-lg bg-[var(--cortx-surface-soft)] px-3 py-2 text-xs text-[var(--cortx-text-secondary)]"><span className="font-medium">{entry.senderKind}</span> · {entry.text}</p>)}</div>}
              </section>
            </div>
          ) : <p className="text-sm text-[var(--cortx-text-tertiary)]">{t('activity.select.a.child.session.to.inspect.its.independent.status.and.controls')}</p>}
          {error && <p role="alert" className="mt-3 rounded-lg bg-[var(--cortx-status-danger-soft)] px-3 py-2 text-xs text-[var(--cortx-status-danger)]">{error}</p>}
        </section>
      </main>
    </div>
  );
}

export function SessionChildActivitySummary({ children, onOpen }: { children: readonly PortableProjectSession[]; onOpen(): void }) {
  const t = useTranslation();
  const childSessions = useMemo(() => children.filter((session) => session.childWork), [children]);
  if (!childSessions.length) return null;
  const attention = childSessions.filter((session) => session.childWork?.attention).length;
  const running = childSessions.filter((session) => session.childWork && ['queued', 'running'].includes(session.childWork.status)).length;
  const latest = [...childSessions].sort((left, right) => right.updatedAt - left.updatedAt)[0];
  return (
    <button type="button" onClick={onOpen} className="flex min-h-11 w-full items-center justify-between gap-3 border-b border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-4 py-2 text-left hover:bg-[var(--cortx-surface-soft)]">
      <span className="min-w-0"><span className="block truncate text-xs font-medium text-[var(--cortx-text-primary)]">{latest?.title}</span><span className="mt-0.5 block text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.childSummary', { running, attention })}</span></span>
      <span className="shrink-0 text-[10px] font-medium text-[var(--cortx-text-tertiary)]">{t('activity.open.parallel.activity')}</span>
    </button>
  );
}

function ChildCard({ session, selected, disabled, onSelect }: { session: PortableProjectSession; selected: boolean; disabled: boolean; onSelect(): void }) {
  const t = useTranslation();
  const { locale } = useLocale();
  const formatNumber = (value: number) => formatLocaleNumber(locale, value);
  return <button type="button" disabled={disabled} onClick={onSelect} className={`w-full rounded-xl border p-3 text-left ${selected ? 'border-[var(--cortx-selection-border)] bg-[var(--cortx-surface-selected)]' : session.childWork?.attention ? 'border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)]' : 'border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)]'}`}><div className="flex items-center justify-between gap-2"><span className="truncate text-xs font-medium text-[var(--cortx-text-primary)]">{session.title}</span><span className="text-[10px] text-[var(--cortx-text-tertiary)]">{statusLabel(session, t)}</span></div><div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--cortx-surface-hover)]"><div className="h-full rounded-full cortx-progress-fill" style={{ width: `${progressPercent(session)}%` }} /></div><p className="mt-2 text-[10px] text-[var(--cortx-text-tertiary)]">{progressLabel(session, t)} · {t('activity.tokenCount', { count: formatNumber(session.childWork?.budget.consumedTokens ?? 0) })}</p></button>;
}

function Fact({ label, value }: { label: string; value: string }) { return <div className="rounded-lg bg-[var(--cortx-surface-soft)] p-3"><dt className="text-[10px] font-medium uppercase tracking-wide text-[var(--cortx-text-faint)]">{label}</dt><dd className="mt-1 text-xs text-[var(--cortx-text-secondary)]">{value}</dd></div>; }
function statusLabel(session: PortableProjectSession, t: ReturnType<typeof useTranslation>) { const status = session.childWork?.status; return status ? t(`activity.childStatus.${status}`) : t('activity.ordinarySession'); }
function progressLabel(session: PortableProjectSession, t: ReturnType<typeof useTranslation>) { const progress = session.childWork?.progress; return progress ? `${progress.total ? t('activity.progressTotal', { completed: progress.completed, total: progress.total }) : progress.completed}${progress.label ? ` · ${progress.label}` : ''}` : t('activity.noProgress'); }
function progressPercent(session: PortableProjectSession) { const progress = session.childWork?.progress; return progress?.total ? Math.min(100, Math.round((progress.completed / progress.total) * 100)) : progress?.completed ? 50 : 0; }
function formatDuration(value: number) { return value >= 60_000 ? `${Math.round(value / 60_000)}m` : `${Math.round(value / 1_000)}s`; }
function sessionStrings(session: PortableProjectSession, key: string): string[] { const value = session.effectiveConfiguration.sessionOverrides?.[key] ?? session.effectiveConfiguration.projectDefaults?.[key]; return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; }
