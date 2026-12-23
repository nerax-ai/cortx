export interface SessionUiState {
  scrollTop: number;
  stickToBottom: boolean;
  activePane: string | null;
  activeFile: string | null;
  activeTerminal: string | null;
  collapsedGroups: string[];
}

export interface SessionUiStateStore {
  read(sessionId: string): SessionUiState;
  patch(sessionId: string, patch: Partial<SessionUiState>): SessionUiState;
}

export const EMPTY_SESSION_UI_STATE: SessionUiState = Object.freeze({
  scrollTop: 0,
  stickToBottom: true,
  activePane: null,
  activeFile: null,
  activeTerminal: null,
  collapsedGroups: [],
});

export function browserSessionUiStateStore(): SessionUiStateStore {
  const prefix = 'cortx.session-ui.v2:';
  return {
    read(sessionId) {
      if (!sessionId || typeof window === 'undefined') return { ...EMPTY_SESSION_UI_STATE };
      try {
        return normalizeSessionUiState(JSON.parse(window.localStorage.getItem(`${prefix}${sessionId}`) ?? '{}'));
      } catch {
        return { ...EMPTY_SESSION_UI_STATE };
      }
    },
    patch(sessionId, patch) {
      const next = normalizeSessionUiState({ ...this.read(sessionId), ...patch });
      if (!sessionId || typeof window === 'undefined') return next;
      try {
        window.localStorage.setItem(`${prefix}${sessionId}`, JSON.stringify(next));
      } catch {
        // Session-local layout is best-effort UI state; Runtime facts remain authoritative.
      }
      return next;
    },
  };
}

export function normalizeSessionUiState(value: unknown): SessionUiState {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    scrollTop: finiteNonNegative(record.scrollTop),
    stickToBottom: record.stickToBottom !== false,
    activePane: optionalString(record.activePane),
    activeFile: optionalString(record.activeFile),
    activeTerminal: optionalString(record.activeTerminal),
    collapsedGroups: Array.isArray(record.collapsedGroups)
      ? [...new Set(record.collapsedGroups.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())))].slice(0, 200)
      : [],
  };
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}
