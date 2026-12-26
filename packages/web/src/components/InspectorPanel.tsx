import { formatNumber, useLocale, useTranslation } from '../locales/locale';
import { Component, useState, type ReactNode } from 'react';
import { Tabs } from '@base-ui-components/react/tabs';
import type { ActivityEntry, TokenUsage } from '@cortx-ai/client';
import { activityToInspectorMaps, latestIterationActivity } from '../activity';
import type { ContextUsageSummary } from '../context-usage';
import { summarizeInspector, surface } from '../design';
import type { WorkbenchContribution } from '../workbench/contribution-registry';
import { ContextUsagePanel } from './ContextUsageButton';
import { ToolRegion } from './ToolRegion';
import { ActivityIcon, CloseIcon, GaugeIcon } from './Icons';

const INSPECTOR_ACTIVITY_WINDOW = 80;
export type WorkspacePanelTab = string;

interface InspectorPanelProps {
  activity: ActivityEntry[];
  contextUsage?: ContextUsageSummary;
  contextLog?: ReactNode;
  tokenUsage?: TokenUsage;
  contributions?: WorkbenchContribution[];
  activeTab: WorkspacePanelTab;
  onTabChange: (tab: WorkspacePanelTab) => void;
  onClose: () => void;
}

const DEFAULT_CONTRIBUTIONS: WorkbenchContribution[] = [
  { id: 'activity', area: 'side-pane', label: 'Activity', order: 10, content: { kind: 'activity' } },
  { id: 'context', area: 'side-pane', label: 'Context', order: 20, content: { kind: 'context' } },
];

class ContributionBoundary extends Component<{ name: string; failureMessage: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return (
        <div role="status" className="m-3 rounded-xl border border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] p-4 text-sm text-[var(--cortx-status-danger)]">
          {this.props.failureMessage}
        </div>
      );
    }
    return this.props.children;
  }
}

function InspectorTab({ active, contribution }: { active: boolean; contribution: WorkbenchContribution }) {
  const t = useTranslation();
  const Icon = contribution.id === 'activity' ? ActivityIcon : GaugeIcon;
  return (
    <Tabs.Tab
      value={contribution.id}
      className={`flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cortx-focus-ring)] ${
        active ? 'bg-[var(--cortx-surface-panel)] text-[var(--cortx-text-primary)] shadow-[var(--cortx-shadow-sm)]' : 'text-[var(--cortx-text-tertiary)] hover:text-[var(--cortx-text-secondary)]'
      }`}
    >
      <Icon className="h-3.5 w-3.5" />
      {contribution.id === 'activity' ? t('inspector.activity') : contribution.id === 'context' ? t('inspector.context') : contribution.label}
    </Tabs.Tab>
  );
}

function ActivityPanel({ activity }: { activity: ActivityEntry[] }) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [tab, setTab] = useState('tools');
  const { toolCalls, agentSessions } = activityToInspectorMaps(activity);
  const latest = activityToInspectorMaps(latestIterationActivity(activity));
  const summary = summarizeInspector(latest.toolCalls, latest.agentSessions);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between px-4 pb-2 pt-3 text-[11px]">
        <span className="font-medium text-[var(--cortx-text-secondary)]">{t('inspector.current')}</span>
        <span className="text-[var(--cortx-text-faint)]">
          {t('inspector.counts', { tools: formatNumber(locale, summary.totalTools), agents: formatNumber(locale, summary.totalAgents) })}
        </span>
      </div>
      <Tabs.Root value={tab} onValueChange={(value) => setTab(String(value))} className="flex min-h-0 flex-1 flex-col">
        <Tabs.List className="mx-3 mb-2 mt-1 flex rounded-xl bg-[var(--cortx-surface-hover)] p-1">
          {['tools', 'agents'].map((value) => (
            <Tabs.Tab
              key={value}
              value={value}
              className={`min-h-8 flex-1 rounded-lg px-3 py-1.5 text-[11px] font-medium capitalize ${
                tab === value ? 'bg-[var(--cortx-surface-panel)] text-[var(--cortx-text-primary)] shadow-[var(--cortx-shadow-sm)]' : 'text-[var(--cortx-text-tertiary)]'
              } ${surface.focus}`}
            >
              {t('inspector.' + value)}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <Tabs.Panel value="tools" className="min-h-0 flex-1 overflow-y-auto px-3 pb-4 pt-1">
          <ToolRegion toolCalls={toolCalls} agentSessions={new Map()} maxItems={INSPECTOR_ACTIVITY_WINDOW} />
        </Tabs.Panel>
        <Tabs.Panel value="agents" className="min-h-0 flex-1 overflow-y-auto px-3 pb-4 pt-1">
          <ToolRegion toolCalls={new Map()} agentSessions={agentSessions} maxItems={INSPECTOR_ACTIVITY_WINDOW} />
        </Tabs.Panel>
      </Tabs.Root>
      {summary.totalTools === 0 && summary.totalAgents === 0 && (
        <div className="mx-4 mb-4 px-3 py-8 text-center">
          <ActivityIcon className="mx-auto h-5 w-5 text-[var(--cortx-text-disabled)]" />
          <div className="mt-2 text-[12px] font-medium text-[var(--cortx-text-tertiary)]">{t('inspector.empty')}</div>
          <div className="mt-1 text-[11px] leading-4 text-[var(--cortx-text-faint)]">
            {t('inspector.emptyDetail')}
          </div>
        </div>
      )}
    </div>
  );
}

export function InspectorPanel({
  activity,
  contextUsage,
  contextLog,
  tokenUsage,
  contributions = DEFAULT_CONTRIBUTIONS,
  activeTab,
  onTabChange,
  onClose,
}: InspectorPanelProps) {
  const t = useTranslation();
  const active = contributions.find((contribution) => contribution.id === activeTab) ?? contributions[0];

  return (
    <aside className="flex h-full min-h-0 flex-col bg-[var(--cortx-surface-panel)]">
      <div className="border-b border-[var(--cortx-border)] px-3 pb-3 pt-2.5">
        <div className="mb-2 flex items-center justify-between px-1">
          <span className="text-sm font-semibold">{t('inspector.session')}</span>
          <button
            type="button"
            aria-label={t('inspector.close')}
            onClick={onClose}
            className={`grid h-8 w-8 place-items-center rounded-lg text-[var(--cortx-text-tertiary)] transition hover:bg-[var(--cortx-surface-panel)] hover:text-[var(--cortx-text-primary)] ${surface.focus}`}
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>
        <Tabs.Root value={active?.id} onValueChange={(value) => onTabChange(String(value))}>
          <Tabs.List
            aria-label={t('inspector.views')}
            className="flex rounded-xl bg-[var(--cortx-surface-hover)] p-1"
          >
            {contributions.map((contribution) => (
              <InspectorTab key={contribution.id} contribution={contribution} active={active?.id === contribution.id} />
            ))}
          </Tabs.List>
        </Tabs.Root>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {active && (
          <ContributionBoundary key={active.id} name={active.label} failureMessage={t('inspector.failed', { name: active.label })}>
            {active.content.kind === 'activity' ? (
              <ActivityPanel activity={activity} />
            ) : (
              <><ContextUsagePanel summary={contextUsage ?? { breakdown: [] }} sessionTokenUsage={tokenUsage} embedded />{contextLog}</>
            )}
          </ContributionBoundary>
        )}
      </div>
    </aside>
  );
}
