export interface ConversationTimelineItem {
  key: string;
  timestamp: number;
  kind: 'message' | 'activity';
  role?: string;
}

export interface ConversationTurnGroup<T extends ConversationTimelineItem> {
  id: string;
  index: number;
  startedAt: number;
  items: T[];
  continuation: boolean;
}

export function groupConversationTurns<T extends ConversationTimelineItem>(items: readonly T[]): ConversationTurnGroup<T>[] {
  const groups: ConversationTurnGroup<T>[] = [];
  let current: ConversationTurnGroup<T> | undefined;
  for (const item of items) {
    const beginsTurn = item.kind === 'message' && item.role === 'user';
    if (!current || beginsTurn) {
      current = {
        id: beginsTurn ? `turn:${item.key}` : `continuation:${item.key}`,
        index: groups.length + 1,
        startedAt: item.timestamp,
        items: [],
        continuation: !beginsTurn,
      };
      groups.push(current);
    }
    current.items.push(item);
  }
  return groups;
}

export function boundedConversationWindow<T extends ConversationTimelineItem>(items: readonly T[], limit: number): { hidden: number; visible: T[] } {
  const safeLimit = Math.max(1, Math.floor(limit));
  if (items.length <= safeLimit) return { hidden: 0, visible: [...items] };
  return { hidden: items.length - safeLimit, visible: items.slice(-safeLimit) };
}
