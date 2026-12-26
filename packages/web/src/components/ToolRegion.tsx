import { formatNumber, useLocale, useTranslation } from '../locales/locale';
import type { ToolCallEntry, AgentSessionSummary } from '@cortx-ai/client';
import { surface } from '../design';
import { ToolCard } from './ToolCard';

interface ToolRegionProps {
  toolCalls: Map<string, ToolCallEntry>;
  agentSessions: Map<string, AgentSessionSummary>;
  maxItems?: number;
}

export function SubAgentCard({ session }: { session: AgentSessionSummary }) {
  const t = useTranslation();
  const { locale } = useLocale();
  const statusClass =
    session.status === 'running'
      ? 'border-[var(--cortx-status-success-border)] bg-[var(--cortx-status-success-soft)] text-[var(--cortx-status-success)]'
      : session.status === 'error'
        ? 'border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] text-[var(--cortx-status-danger)]'
        : 'border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] text-[var(--cortx-text-tertiary)]';

  return (
    <div className={`rounded-xl px-3 py-2.5 text-sm ${surface.panel}`}>
      <div className="flex items-center gap-2">
        <span className={`rounded-full border px-2 py-0.5 text-[10px] ${statusClass}`}>{t('activity.status.' + session.status)}</span>
        <span className="text-xs font-medium text-[var(--cortx-text-primary)]">{t('activity.subAgent')}</span>
        {session.isBackground && (
          <span className="rounded border border-[var(--cortx-border)] px-1 text-[10px] text-[var(--cortx-text-tertiary)]">{t('activity.background')}</span>
        )}
        <span className="min-w-0 flex-1 truncate text-xs text-[var(--cortx-text-tertiary)]">{session.description}</span>
      </div>
      {(session.progress || session.iterations > 0) && (
        <div className="mt-2 flex gap-3 pl-1 text-xs text-[var(--cortx-text-tertiary)]">
          {session.iterations > 0 && <span>{t('activity.iterations', { count: formatNumber(locale, session.iterations) })}</span>}
          {session.toolCallCount > 0 && <span>{t('activity.tools', { count: formatNumber(locale, session.toolCallCount) })}</span>}
          {session.progress && <span className="min-w-0 flex-1 truncate">{session.progress}</span>}
        </div>
      )}
    </div>
  );
}

export function ToolRegion({ toolCalls, agentSessions, maxItems }: ToolRegionProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  if (toolCalls.size === 0 && agentSessions.size === 0) return null;

  const toolEntries = Array.from(toolCalls.entries());
  const subAgents = Array.from(agentSessions.values());
  const combined = [
    ...toolEntries.map(([id, entry]) => ({ kind: 'tool' as const, id, entry })),
    ...subAgents.map((session) => ({ kind: 'agent' as const, id: session.toolCallId, session })),
  ];
  const hiddenCount = maxItems ? Math.max(0, combined.length - maxItems) : 0;
  const visible = hiddenCount > 0 && maxItems !== undefined ? combined.slice(-maxItems) : combined;

  return (
    <div className="space-y-2">
      {hiddenCount > 0 && (
        <div className="rounded-md border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 py-2 text-xs text-[var(--cortx-text-tertiary)]">
          {t('activity.latest', { visible: formatNumber(locale, visible.length), total: formatNumber(locale, combined.length) })}
        </div>
      )}
      {visible.map((item) =>
        item.kind === 'tool' ? (
          <ToolCard key={item.id} toolCallId={item.id} entry={item.entry} />
        ) : (
          <SubAgentCard key={item.id} session={item.session} />
        ),
      )}
    </div>
  );
}
