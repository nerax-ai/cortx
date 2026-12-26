import { useTranslation } from '../../locales/locale';
import { useState } from 'react';
import { usePanelAction } from './use-panel-action';
import type { OrchestrationController, OrchestrationControllerSnapshot } from '@cortx-ai/client';

export interface SessionPlanningPaneProps {
  controller: OrchestrationController;
  snapshot: OrchestrationControllerSnapshot;
  projectId: string;
  sessionId: string;
}

export function SessionPlanningPane({ controller, snapshot, projectId, sessionId }: SessionPlanningPaneProps) {
  const t = useTranslation();
  const context = snapshot.sessionContext;
  const [goalDraft, setGoalTitle] = useState<string>();
  const goalTitle = goalDraft ?? context?.goal?.title ?? '';
  const [planDraft, setPlanTitle] = useState<string>();
  const planTitle = planDraft ?? context?.plan?.title ?? '';
  const [stepTitle, setStepTitle] = useState('');
  const { busy, error, run } = usePanelAction(controller, JSON.stringify([projectId, sessionId]));

  return (
    <div className="grid min-h-0 gap-4 p-4 lg:grid-cols-2">
      <section aria-labelledby="goal-heading" className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4">
        <div className="flex items-start justify-between gap-3">
          <div><h3 id="goal-heading" className="text-sm font-semibold text-[var(--cortx-text-primary)]">{t('activity.durable.goal')}</h3><p className="mt-1 text-xs text-[var(--cortx-text-tertiary)]">{t('activity.visible.across.turns.with.explicit.revision.history')}</p></div>
          {context?.goal && <span className="rounded-md bg-[var(--cortx-surface-hover)] px-2 py-1 text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.revision', { revision: context.goal.revision })}</span>}
        </div>
        <form className="mt-4 space-y-3" onSubmit={(event) => { event.preventDefault(); void run(() => controller.putGoal({ projectId, sessionId, ...(context?.goal ? { goalId: context.goal.goalId, expectedRevision: context.goal.revision } : {}), title: goalTitle, description: context?.goal?.description ?? '' })); }}>
          <input aria-label={t('activity.goal.title')} value={goalTitle} onChange={(event) => setGoalTitle(event.target.value)} placeholder={t('activity.what.outcome.should.remain.true')} className="h-10 w-full rounded-lg border border-[var(--cortx-border)] px-3 text-sm" />
          <button type="submit" disabled={busy || !goalTitle.trim()} className="min-h-9 rounded-lg cortx-action-primary px-3 text-xs font-medium disabled:opacity-40">{context?.goal ? t('activity.update.goal') : t('activity.create.goal')}</button>
        </form>
        {context?.goal && <ol className="mt-4 space-y-1 text-[11px] text-[var(--cortx-text-tertiary)]">{context.goal.history.slice().reverse().map((revision) => <li key={revision.revision}>{t('activity.revision', { revision: revision.revision })} · {revision.action}</li>)}</ol>}
      </section>

      <section aria-labelledby="plan-heading" className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4">
        <div className="flex items-start justify-between gap-3"><div><h3 id="plan-heading" className="text-sm font-semibold text-[var(--cortx-text-primary)]">{t('activity.plan.review')}</h3><p className="mt-1 text-xs text-[var(--cortx-text-tertiary)]">{t('activity.draft.revision.request.approval.checklist.retry.and.completion.share.session.context')}</p></div>{context?.plan && <span className="rounded-md bg-[var(--cortx-surface-hover)] px-2 py-1 text-[10px] text-[var(--cortx-text-tertiary)]">{t(`activity.value.${context.plan.reviewState}`)}</span>}</div>
        {!context?.plan ? (
          <form className="mt-4 space-y-3" onSubmit={(event) => { event.preventDefault(); void run(() => controller.putPlan({ projectId, sessionId, goalId: context?.goal?.goalId, title: planTitle, steps: [{ stepId: crypto.randomUUID(), title: stepTitle || 'First step' }] })); }}>
            <input aria-label={t('activity.plan.title')} value={planTitle} onChange={(event) => setPlanTitle(event.target.value)} placeholder={t('activity.plan.title')} className="h-10 w-full rounded-lg border border-[var(--cortx-border)] px-3 text-sm" />
            <input aria-label={t('activity.first.plan.step')} value={stepTitle} onChange={(event) => setStepTitle(event.target.value)} placeholder={t('activity.first.checklist.step')} className="h-10 w-full rounded-lg border border-[var(--cortx-border)] px-3 text-sm" />
            <button type="submit" disabled={busy || !planTitle.trim()} className="min-h-9 rounded-lg cortx-action-primary px-3 text-xs font-medium disabled:opacity-40">{t('activity.create.plan')}</button>
          </form>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap gap-2">
              {context.plan.reviewState !== 'approved' && <button type="button" disabled={busy} onClick={() => void run(() => controller.approvePlan({ projectId, sessionId, planId: context.plan!.planId, expectedRevision: context.plan!.revision }))} className="min-h-9 rounded-lg cortx-action-primary px-3 text-xs font-medium">{t('activity.approve.plan')}</button>}
              {context.plan.reviewState === 'approved' && context.plan.steps.every((step) => step.status === 'completed') && context.plan.completionState !== 'completed' && <button type="button" disabled={busy} onClick={() => void run(() => controller.completePlan({ projectId, sessionId, planId: context.plan!.planId, expectedRevision: context.plan!.revision }))} className="min-h-9 rounded-lg cortx-action-primary px-3 text-xs font-medium">{t('activity.complete.plan')}</button>}
            </div>
            <ol className="space-y-2">{context.plan.steps.map((step) => <li key={step.stepId} className="rounded-lg border border-[var(--cortx-border)] p-3"><div className="flex items-center justify-between gap-3"><div><div className="text-xs font-medium text-[var(--cortx-text-primary)]">{step.title}</div><div className="mt-1 text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.attempt', { status: t(`activity.value.${step.status}`), attempt: step.attempt })}</div>{step.failure && <div className="mt-1 text-[11px] text-[var(--cortx-status-danger)]">{step.failure}</div>}</div><div className="flex gap-1">{step.status === 'failed' ? <button type="button" disabled={busy} onClick={() => void run(() => controller.retryPlanStep({ projectId, sessionId, planId: context.plan!.planId, stepId: step.stepId, expectedRevision: context.plan!.revision }))} className="min-h-8 rounded-md border border-[var(--cortx-status-danger-border)] px-2 text-[11px] text-[var(--cortx-status-danger)]">{t('activity.retry.failed.step')}</button> : step.status !== 'completed' && <button type="button" disabled={busy} onClick={() => void run(() => controller.updatePlanStep({ projectId, sessionId, planId: context.plan!.planId, stepId: step.stepId, expectedRevision: context.plan!.revision, status: 'completed' }))} className="min-h-8 rounded-md border border-[var(--cortx-border)] px-2 text-[11px]">{t('activity.mark.complete')}</button>}</div></div></li>)}</ol>
          </div>
        )}
        {error && <p role="alert" className="mt-3 text-xs text-[var(--cortx-status-danger)]">{error} · {t('activity.planningError')}</p>}
      </section>
    </div>
  );
}
