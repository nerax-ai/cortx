export type ComposerTriggerKind = 'action' | 'agent' | 'command' | 'file' | 'prompt' | 'skill' | 'template';

export interface ComposerTriggerItem {
  id: string;
  kind: ComposerTriggerKind;
  label: string;
  detail: string;
  insertText?: string;
  disabled?: boolean;
}

export function mergeComposerTriggerItems(
  groups: Partial<Record<ComposerTriggerKind, readonly ComposerTriggerItem[]>>,
  query = '',
  limit = 40,
): ComposerTriggerItem[] {
  const order: ComposerTriggerKind[] = ['action', 'command', 'skill', 'agent', 'file', 'prompt', 'template'];
  const normalized = query.trim().toLowerCase();
  const seen = new Set<string>();
  const result: ComposerTriggerItem[] = [];
  for (const kind of order) {
    for (const item of groups[kind] ?? []) {
      const key = `${item.kind}:${item.id}`;
      if (seen.has(key)) continue;
      if (normalized && !`${item.label} ${item.detail} ${item.kind}`.toLowerCase().includes(normalized)) continue;
      seen.add(key);
      result.push(item);
      if (result.length >= limit) return result;
    }
  }
  return result;
}

export function composerTriggerAtCursor(value: string, cursor: number): { trigger: '/' | '@'; query: string; start: number } | null {
  const before = value.slice(0, Math.max(0, cursor));
  const match = before.match(/(?:^|\s)([/@])([^\s]*)$/);
  if (!match) return null;
  const token = match[0].trimStart();
  return { trigger: match[1] as '/' | '@', query: match[2] ?? '', start: before.length - token.length };
}
