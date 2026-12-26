import type { RuntimeAgentEventEnvelope } from '@cortx-ai/sdk';
import { durablePage } from '../session/durable-history.js';

export interface ChangePage {
  events: RuntimeAgentEventEnvelope[];
  hasMoreBefore?: boolean;
  resetRequired?: boolean;
  runtimeIncarnation?: string;
}
export type ChangeReader = (before?: number, limit?: number) => Promise<ChangePage>;
export interface ChangeCall {
  id: string;
  sequence: number;
  runId: number;
  tool: string;
  failed: boolean;
  lines: string[];
  clipped: boolean;
}
export interface AgentChange {
  path: string;
  status: 'added' | 'deleted' | 'modified' | 'unchanged' | 'failed' | 'partial';
  calls: ChangeCall[];
  additions?: number;
  deletions?: number;
  diff?: string[];
}
export interface AgentChanges {
  files: AgentChange[];
  runs: number[];
  truncated: boolean;
  untrackedCommands: number;
}

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
function inputPath(input: unknown): string | undefined {
  try {
    const path = record(typeof input === 'string' ? JSON.parse(input) : input).path;
    return typeof path === 'string' && path.length > 0 ? path : undefined;
  } catch { return; }
}

const textOrAbsent = (v: unknown): v is string | null =>
  v === null || (typeof v === 'string' && v.length <= 32768 && !v.includes('\0'));
const split = (v: string | null) => v ? v.match(/[^\n]*\n|[^\n]+$/g) ?? [] : [];

// Show a single replacement hunk, not the sum of individual tool edits.
function net(file: AgentChange, before: string | null, after: string | null) {
  const a = split(before), b = split(after);
  let start = 0, x = a.length, y = b.length;
  while (start < x && start < y && a[start] === b[start]) start++;
  while (x > start && y > start && a[x - 1] === b[y - 1]) { x--; y--; }
  file.status = before === after ? 'unchanged' : before === null ? 'added' : after === null ? 'deleted' : 'modified';
  file.additions = y - start;
  file.deletions = x - start;
  const format = (prefix: string) => (line: string) => prefix + line.replace(/\n$/, '');
  file.diff = [...a.slice(start, x).map(format('-')), ...b.slice(start, y).map(format('+'))];
}

// Only the owning session's committed evidence is eligible. No workspace read,
// Git diff, raw tool arguments or shell output is used to invent a snapshot.
export async function readAgentChanges(sessionId: string, read: ChangeReader, runId?: number): Promise<AgentChanges> {
  const pages: RuntimeAgentEventEnvelope[][] = [];
  let before: number | undefined, epoch: string | undefined, truncated = false;
  let budget = 2_000_000;
  for (let page = 0; page < 10; page++) {
    const result = await read(before);
    const events = durablePage(result.events, sessionId);
    if (page === 0) epoch = result.runtimeIncarnation;
    if (result.resetRequired || !events || epoch !== result.runtimeIncarnation || (before !== undefined && events.at(-1)?.sequence !== before - 1))
      throw new Error('Session history changed during review. Refresh to retry.');
    const relevant: RuntimeAgentEventEnvelope[] = [];
    for (let i = events.length - 1; i >= 0; i--) {
      const item = events[i];
      if (item.event.type !== 'tool_use' && item.event.type !== 'tool_result') continue;
      // Count only projection inputs. Tool outputs may contain unrelated,
      // very large payloads and are deliberately not copied to this view.
      budget -= item.event.type === 'tool_use'
        ? JSON.stringify(item.event.toolCall).length
        : JSON.stringify(item.event.details ?? {}).length;
      if (budget < 0) break;
      relevant.push(item);
    }
    pages.push(relevant.reverse());
    before = events[0]?.sequence;
    truncated = budget < 0 || !!result.hasMoreBefore || (before ?? 1) > 1;
    if (!result.hasMoreBefore || !before || budget < 0) break;
  }
  const tools = new Map<string, { name: string; path?: string }>();
  const runs = new Set<number>();
  const files = new Map<string, AgentChange>();
  const chains = new Map<string, { first: string | null; last: string | null } | null>();
  let untrackedCommands = 0;
  for (const { event, sequence, runId: run } of pages.reverse().flat()) {
    if (event.type === 'tool_use') {
      const { toolName, toolCallId, input } = event.toolCall;
      tools.set(run + ':' + toolCallId, { name: toolName.toLowerCase().split(/[.:/]/).pop() ?? toolName, path: inputPath(input) });
      continue;
    }
    if (event.type !== 'tool_result') continue;
    const tool = tools.get(run + ':' + event.toolCallId);
    const details = record(event.details);
    const isFile = ['file_edit', 'file_write', 'file_delete'].includes(String(details.kind));
    if (!isFile && !['edit', 'write', 'delete'].includes(tool?.name ?? '')) {
      if (tool?.name === 'bash' && (runId === undefined || runId === run)) untrackedCommands++;
      continue;
    }
    const path = isFile && typeof details.path === 'string' ? details.path : tool?.path;
    if (!path || (event.details && details.path !== undefined && typeof details.path !== 'string')) continue;
    runs.add(run);
    if (runId !== undefined && runId !== run) continue;
    const file: AgentChange = files.get(path) ?? { path, status: 'failed', calls: [] };
    files.set(path, file);
    const raw = Array.isArray(details.lines) ? details.lines : [];
    const lines: string[] = [];
    let clipped = !!details.truncated || raw.length > 160 || !!details.binary;
    for (const value of raw.slice(0, 160)) {
      const line = record(value);
      if (typeof line.text !== 'string' || !['add','remove','context'].includes(String(line.kind))) { clipped = true; continue; }
      if (line.text.length > 400) clipped = true;
      lines.push((line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' ') + line.text.slice(0, 400));
    }
    file.calls.push({ id: event.toolCallId, sequence, runId: run, tool: tool?.name ?? String(details.kind),
      failed: !!event.isError, lines, clipped });
    if (event.isError) {
      chains.set(path, null);
      continue;
    }
    file.status = 'partial';
    const chain = chains.get(path);
    if (truncated || clipped || !isFile || (tool?.path && tool.path !== path) || details.complete !== true ||
        !textOrAbsent(details.before) || !textOrAbsent(details.after) ||
        chain === null || (chain && chain.last !== details.before)) {
      chains.set(path, null);
    } else {
      chains.set(path, { first: chain ? chain.first : details.before, last: details.after });
    }
  }
  for (const [path, chain] of chains) if (chain) net(files.get(path)!, chain.first, chain.last);
  return { files: [...files.values()], runs: [...runs].sort((a,b) => b - a), truncated, untrackedCommands };
}
