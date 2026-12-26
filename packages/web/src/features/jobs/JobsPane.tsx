import { useTranslation } from '../../locales/locale';
import type { OperationsController, OperationsControllerSnapshot } from '@cortx-ai/client';
import { useEffect } from 'react';
import { OperationCard } from './OperationCard';

interface JobsPaneProps {
  controller: OperationsController;
  snapshot: OperationsControllerSnapshot;
  projectId: string;
  sessionId: string;
  onContinue?: () => void;
}

export function JobsPane({ controller, snapshot, projectId, sessionId, onContinue }: JobsPaneProps) {
  const t = useTranslation();
  useProcessPolling(controller, snapshot, projectId, sessionId);
  const operations = [...snapshot.operations].sort((left, right) => right.operation.updatedAt - left.operation.updatedAt);
  const running = operations.filter((operation) => ['queued', 'running', 'waiting', 'attention_required', 'paused'].includes(operation.operation.state)).length;
  return (
    <section aria-label={t('activity.background.jobs')} className="flex h-full min-h-0 flex-col">
      <header className="border-b border-[var(--cortx-border)] px-4 py-3">
        <h2 className="text-[13px] font-semibold text-[var(--cortx-text-primary)]">{t('activity.jobs')}</h2>
        <p className="mt-1 text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.jobCounts', { running, total: operations.length })}</p>
      </header>
      {snapshot.error && <div role="status" className="m-3 rounded-lg border border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] p-2 text-[11px] text-[var(--cortx-status-danger)]">{snapshot.error.message}</div>}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {operations.map((operation) => <OperationCard key={operation.operation.operationId} operation={operation} controller={controller} projectId={projectId} sessionId={sessionId} onContinue={onContinue} />)}
        {operations.length === 0 && <p className="p-6 text-center text-[12px] text-[var(--cortx-text-tertiary)]">{t('activity.no.process.operations.for.this.session')}</p>}
        {snapshot.nextCursor && <button type="button" onClick={() => void controller.listOperations({ projectId, sessionId, cursor: snapshot.nextCursor, limit: 50, append: true })} className="min-h-9 w-full rounded-lg border border-[var(--cortx-border)] text-[11px] text-[var(--cortx-text-secondary)] hover:bg-[var(--cortx-surface-soft)]">{t('activity.load.older.operations')}</button>}
      </div>
    </section>
  );
}

export function useProcessPolling(controller: OperationsController, snapshot: OperationsControllerSnapshot, projectId: string, sessionId: string) {
  useEffect(() => {
    let active = true;
    let polling = false;
    const poll = async () => {
      if (!active || polling) return;
      polling = true;
      try {
        await controller.listOperations({ projectId, sessionId, limit: 50 });
        if (!active) return;
        const current = controller.getSnapshot();
        await Promise.all(current.operations.filter((operation) => operation.projectId === projectId && operation.sessionId === sessionId && ['queued', 'running', 'waiting', 'attention_required', 'paused'].includes(operation.operation.state)).map((operation) => controller.readOperation({
          projectId, sessionId, operationId: operation.operation.operationId,
          after: Math.max(0, operation.output.nextSequence - 1), generation: operation.output.generation, limit: 200,
        })));
      } catch { /* Controller exposes typed recovery state. */ }
      finally { polling = false; }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 1_500);
    return () => { active = false; window.clearInterval(timer); };
  }, [controller, projectId, sessionId]);
  void snapshot.revision;
}
