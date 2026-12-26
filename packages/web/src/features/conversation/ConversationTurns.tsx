import { useTranslation, formatNumber, useLocale } from '../../locales/locale';
import type { ActivityEntry, TurnEntry } from '@cortx-ai/client';
import { memo, useEffect, useMemo, useState } from 'react';
import { ChevronIcon } from '../../components/Icons';
import { ActivityCard } from '../../components/ActivityTimeline';
import { MessageBubble } from '../../components/MessageBubble';
import { browserSessionUiStateStore } from './session-ui-state';
import { groupConversationTurns } from './turn-groups';

export type ConversationEntry =
  | { kind: 'message'; key: string; timestamp: number; index: number; role: TurnEntry['role']; turn: TurnEntry }
  | { kind: 'activity'; key: string; timestamp: number; index: number; activity: ActivityEntry };

export const ConversationTurns = memo(function ConversationTurns({ sessionId, entries }: { sessionId?: string; entries: readonly ConversationEntry[] }) {
  const t = useTranslation();
  const { locale } = useLocale();
  const store = useMemo(browserSessionUiStateStore, []);
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const groups = useMemo(() => groupConversationTurns(entries), [entries]);

  useEffect(() => {
    setCollapsedGroups(sessionId ? store.read(sessionId).collapsedGroups : []);
  }, [store, sessionId]);

  return <>{groups.map((group) => {
    const collapsed = collapsedGroups.includes(group.id);
    return <section key={group.id} aria-label={group.continuation ? t('dialogs.turn.continuation') : t('dialogs.turn.number', { number: formatNumber(locale, group.index) })} className="min-w-0 space-y-4 rounded-xl">
      <button type="button" aria-expanded={!collapsed} onClick={() => {
        const next = collapsed ? collapsedGroups.filter((id) => id !== group.id) : [...collapsedGroups, group.id];
        setCollapsedGroups(next);
        if (sessionId) store.patch(sessionId, { collapsedGroups: next });
      }} className="turn-divider">
        <ChevronIcon open={!collapsed} className="h-3.5 w-3.5" />
        <span>{group.continuation ? t('dialogs.turn.earlier') : t('dialogs.turn.number', { number: formatNumber(locale, group.index) })}</span>
        <span className={collapsed ? undefined : 'sr-only'}>· {t(group.items.length === 1 ? 'dialogs.turn.one' : 'dialogs.turn.many', { count: formatNumber(locale, group.items.length) })}</span>
        <span className="sr-only">· {t(collapsed ? 'dialogs.turn.expand' : 'dialogs.turn.collapse')}</span>
      </button>
      {!collapsed && group.items.map((entry) => entry.kind === 'message' ? (
        <MessageBubble
          key={entry.key}
          role={entry.turn.role}
          content={entry.turn.content}
          thinking={entry.turn.thinking}
          source={entry.turn.source}
          duration={entry.turn.duration}
        />
      ) : (
        <ActivityCard key={entry.key} entry={entry.activity} />
      ))}
    </section>;
  })}</>;
});
