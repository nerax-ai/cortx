import { useTranslation } from '../locales/locale';
import type { ActivityEntry } from '@cortx-ai/client';
import { ToolCard } from './ToolCard';
import { SubAgentCard } from './ToolRegion';

interface ActivityCardProps {
  entry: ActivityEntry;
}

export function ActivityCard({ entry }: ActivityCardProps) {
  const t = useTranslation();
  return (
    <div className="min-w-0 sm:pl-10">
      <div className={entry.kind === 'tool' ? 'sr-only' : 'mb-1.5 text-xs font-medium text-[var(--cortx-text-faint)]'}>
        {t(entry.kind === 'tool' ? 'activity.toolCall' : 'activity.subAgent')}
      </div>
      <div className="min-w-0 w-full max-w-[720px]">
        {entry.kind === 'tool' ? <ToolCard toolCallId={entry.id} entry={entry.entry} /> : <SubAgentCard session={entry.session} />}
      </div>
    </div>
  );
}
