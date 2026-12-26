import { formatDate } from './locales/locale';
import type { AgentSessionSummary, AgentStatus, TokenUsage, ToolCallEntry } from '@cortx-ai/client';

export interface StatusTone {
  label: string;
  dotClass: string;
  textClass: string;
  badgeClass: string;
  busy: boolean;
}

const STATUS_TONES: Record<AgentStatus, StatusTone> = {
  idle: {
    label: 'Ready',
    dotClass: 'bg-[var(--cortx-text-faint)]',
    textClass: 'text-[var(--cortx-text-secondary)]',
    badgeClass: 'border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] text-[var(--cortx-text-secondary)]',
    busy: false,
  },
  running: {
    label: 'Working',
    dotClass: 'bg-[var(--cortx-status-success)]',
    textClass: 'text-[var(--cortx-status-success)]',
    badgeClass: 'border-[var(--cortx-status-success-border)] bg-[var(--cortx-status-success-soft)] text-[var(--cortx-status-success)]',
    busy: true,
  },
  awaiting_user: {
    label: 'Awaiting Input',
    dotClass: 'bg-[var(--cortx-status-attention)]',
    textClass: 'text-[var(--cortx-status-attention)]',
    badgeClass: 'border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] text-[var(--cortx-status-attention)]',
    busy: true,
  },
  error: {
    label: 'Error',
    dotClass: 'bg-[var(--cortx-status-danger)]',
    textClass: 'text-[var(--cortx-status-danger)]',
    badgeClass: 'border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] text-[var(--cortx-status-danger)]',
    busy: false,
  },
};

export const surface = {
  page: 'min-h-screen bg-[var(--cortx-surface-page)] text-[var(--cortx-text)] antialiased',
  panel: 'border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] shadow-[var(--cortx-shadow-sm)]',
  softPanel: 'border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)]',
  muted: 'text-[var(--cortx-text-muted)]',
  subtle: 'text-[var(--cortx-text-secondary)]',
  focus: 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cortx-focus)]',
};

export function statusTone(status: AgentStatus): StatusTone {
  return STATUS_TONES[status];
}

export function compactPath(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return '/';
  if (parts.length === 1) return parts[0];
  return `${parts.at(-2)}/${parts.at(-1)}`;
}

export function compactSessionId(id: string | undefined, size = 10): string {
  if (!id) return 'no session';
  if (id.length <= size) return id;
  return `${id.slice(0, Math.max(4, size))}`;
}

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return value.toLocaleString('en');
}

export function formatTokenUsage(usage: TokenUsage): string {
  return `${formatTokenCount(usage.inputTokens)} in / ${formatTokenCount(usage.outputTokens)} out`;
}

export function formatElapsed(seconds: number): string {
  if (seconds < 1) return '0s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return remainder > 0 ? `${minutes}m ${remainder}s` : `${minutes}m`;
}

export interface InspectorSummary {
  totalTools: number;
  pendingTools: number;
  failedTools: number;
  completedTools: number;
  totalAgents: number;
  runningAgents: number;
  failedAgents: number;
  backgroundAgents: number;
}

export function summarizeInspector(
  toolCalls: Map<string, ToolCallEntry>,
  agentSessions: Map<string, AgentSessionSummary>,
): InspectorSummary {
  const tools = Array.from(toolCalls.values());
  const agents = Array.from(agentSessions.values());

  return {
    totalTools: tools.length,
    pendingTools: tools.filter((tool) => tool.status === 'pending').length,
    failedTools: tools.filter((tool) => tool.isError).length,
    completedTools: tools.filter((tool) => tool.status === 'complete' && !tool.isError).length,
    totalAgents: agents.length,
    runningAgents: agents.filter((agent) => agent.status === 'running').length,
    failedAgents: agents.filter((agent) => agent.status === 'error').length,
    backgroundAgents: agents.filter((agent) => agent.isBackground).length,
  };
}

export function truncateMiddle(value: string, max = 42): string {
  if (value.length <= max) return value;
  const edge = Math.max(4, Math.floor((max - 3) / 2));
  return `${value.slice(0, edge)}...${value.slice(-edge)}`;
}

// Keep unnamed sessions distinguishable without putting private prompts in navigation.
export function sessionDisplayTitle(session: { title: string; createdAt: number }, locale = 'en'): string {
  return session.title === 'New session' && Number.isFinite(session.createdAt)
    ? formatDate(locale, session.createdAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    : session.title;
}
