import { translate, useLocale, useTranslation } from '../locales/locale';
import type { WebRuntimeSessionInfo, WorkbenchController } from '@cortx-ai/client';
import type { PortableProject, PortableProjectSession, PortableSearchAnchor, PortableSearchResult, PortableSearchResultKind } from '@cortx-ai/sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import { buildCanonicalSessionCollections } from '../features/home/session-index';
import type { AppRoute } from './routes';
import { SurfaceState } from '../design-system/SurfaceState';

interface GlobalDiscoveryProps {
  mode: 'search' | 'palette' | 'activity' | 'shortcuts' | null;
  projects: readonly PortableProject[];
  sessionsByProject: Readonly<Record<string, readonly PortableProjectSession[]>>;
  runtimeSessions: readonly WebRuntimeSessionInfo[];
  activeSessionId: string | null;
  controller: WorkbenchController;
  onClose(): void;
  onNavigate(route: AppRoute): void;
  onOpenWorkbenchArea(area: string): void;
  onOpenSearchAnchor(anchor: PortableSearchAnchor): void | Promise<void>;
}

export function GlobalDiscovery(props: GlobalDiscoveryProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [remoteResults, setRemoteResults] = useState<readonly PortableSearchResult[]>([]);
  const [searchPhase, setSearchPhase] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchGeneration = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const collections = useMemo(() => buildCanonicalSessionCollections(props), [props.projects, props.sessionsByProject, props.runtimeSessions, props.activeSessionId]);
  const items = useMemo(() => buildDiscoveryItems(props.mode, query, collections.all, props.projects, remoteResults, locale), [props.mode, query, collections.all, props.projects, remoteResults, locale]);

  useEffect(() => {
    setQuery('');
    setSelected(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [props.mode]);

  useEffect(() => {
    const normalized = query.trim();
    const generation = ++searchGeneration.current;
    if (props.mode !== 'search' || !normalized) {
      setRemoteResults([]);
      setSearchPhase('idle');
      setSearchError(null);
      return undefined;
    }
    setSearchPhase('loading');
    setSearchError(null);
    const timer = globalThis.setTimeout(() => {
      void props.controller.search({
        query: normalized,
        scopes: ['projects', 'sessions', 'messages', 'tool-results', 'files', 'artifacts', 'knowledge'],
        limit: 60,
      }).then((page) => {
        if (searchGeneration.current !== generation) return;
        setRemoteResults(page.results);
        setSearchPhase('ready');
      }).catch((error: unknown) => {
        if (searchGeneration.current !== generation) return;
        setRemoteResults([]);
        setSearchPhase('failed');
        setSearchError(error instanceof Error ? error.message : '');
      });
    }, 160);
    return () => globalThis.clearTimeout(timer);
  }, [props.controller, props.mode, query]);

  if (!props.mode) return null;
  if (props.mode === 'shortcuts') return <Dialog title={t('discovery.shortcuts')} onClose={props.onClose}><dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-3 text-sm"><Shortcut keys="⌘ K" label={t('discovery.paletteShortcut')} /><Shortcut keys="⌘ ⇧ F" label={t('discovery.searchShortcut')} /><Shortcut keys="⌘ ⇧ A" label={t('discovery.activityShortcut')} /><Shortcut keys="?" label={t('discovery.helpShortcut')} /><Shortcut keys="Esc" label={t('discovery.closeShortcut')} /></dl></Dialog>;
  if (props.mode === 'activity') return <Dialog title={t('discovery.activity')} onClose={props.onClose}><div className="space-y-2">{collections.all.filter((row) => row.attention || row.running || row.resumable).map((row) => <button key={row.productSession.sessionId} type="button" onClick={() => { props.onNavigate({ kind: 'session', sessionId: row.productSession.sessionId }); props.onClose(); }} className="block min-h-12 w-full rounded-xl border border-[var(--cortx-border)] px-3 py-2 text-left hover:bg-[var(--cortx-surface-soft)]"><span className="block text-sm font-medium">{row.productSession.title}</span><span className="text-xs text-[var(--cortx-text-tertiary)]">{row.project.title} · {row.attention ? t(`discovery.attention.${row.attention}`) : (row.running ? t('discovery.running') : t('discovery.resumable'))}</span></button>)}{collections.all.every((row) => !row.attention && !row.running && !row.resumable) && <p className="text-sm text-[var(--cortx-text-tertiary)]">{t('discovery.nothing')}</p>}</div></Dialog>;

  return (
    <Dialog title={props.mode === 'palette' ? t('discovery.palette') : t('discovery.search')} onClose={props.onClose} wide>
      <div role="search"><input ref={inputRef} aria-label={props.mode === 'palette' ? t('discovery.searchCommands') : t('discovery.searchCortx')} value={query} onChange={(event) => { setQuery(event.target.value); setSelected(0); }} onKeyDown={(event) => {
        if (event.key === 'ArrowDown') { event.preventDefault(); setSelected((value) => Math.min(items.length - 1, value + 1)); }
        if (event.key === 'ArrowUp') { event.preventDefault(); setSelected((value) => Math.max(0, value - 1)); }
        if (event.key === 'Enter' && items[selected]) { event.preventDefault(); activate(items[selected], props); }
      }} placeholder={t('discovery.placeholder')} className="min-h-11 w-full rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-3 text-sm outline-none focus:border-[var(--cortx-border-strong)]" /></div>
      <div role="listbox" data-cortx-scroll-region className="mt-3 max-h-[55vh] overflow-y-auto">
        {items.map((item, index) => <button key={item.id} type="button" role="option" aria-selected={index === selected} onMouseEnter={() => setSelected(index)} onClick={() => activate(item, props)} className={`flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2 text-left ${index === selected ? 'bg-[var(--cortx-surface-hover)]' : 'hover:bg-[var(--cortx-surface-soft)]'}`}><span className="grid h-7 w-7 place-items-center rounded-lg bg-[var(--cortx-surface-hover)] text-[10px] font-semibold uppercase text-[var(--cortx-text-tertiary)]">{item.kind.slice(0, 2)}</span><span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium text-[var(--cortx-text-primary)]">{item.label}</span><span className="block truncate text-xs text-[var(--cortx-text-tertiary)]">{item.detail}</span></span></button>)}
        {props.mode === 'search' && searchPhase === 'loading' && <SurfaceState state="loading" title={t('discovery.searching')} compact className="m-2" />}
        {props.mode === 'search' && searchPhase === 'failed' && <SurfaceState state="failed" title={t('discovery.unavailable')} detail={searchError || t('discovery.failed')} safeContent={t('discovery.safe')} compact className="m-2" />}
        {items.length === 0 && searchPhase !== 'loading' && <p className="p-4 text-sm text-[var(--cortx-text-tertiary)]">{t('discovery.empty')}</p>}
      </div>
    </Dialog>
  );
}

export interface DiscoveryItem {
  id: string;
  kind: PortableSearchResultKind | 'command';
  label: string;
  detail: string;
  route?: AppRoute;
  area?: string;
  anchor?: PortableSearchAnchor;
}

export function buildDiscoveryItems(
  mode: GlobalDiscoveryProps['mode'],
  query: string,
  sessions: ReturnType<typeof buildCanonicalSessionCollections>['all'],
  projects: readonly PortableProject[],
  remoteResults: readonly PortableSearchResult[] = [],
  locale: string = 'en',
): DiscoveryItem[] {
  const commands: DiscoveryItem[] = [
    { id: 'home', kind: 'command', label: 'Go to Home', detail: 'Pinned, recent, running, resumable and attention work', route: { kind: 'home' } },
    { id: 'capabilities', kind: 'command', label: 'Open Plugins & Capabilities', detail: 'Providers, Models, permissions, Plugins, Skills, Agents and MCP', route: { kind: 'capabilities' } },
    { id: 'settings', kind: 'command', label: 'Open Settings', detail: 'Scoped effective settings, usage and diagnostics', route: { kind: 'settings' } },
    { id: 'files', kind: 'command', label: 'Open Files', detail: 'Current Session workspace files', area: 'files' },
    { id: 'changes', kind: 'command', label: 'Open Changes', detail: 'Diff, Git and review', area: 'changes' },
    { id: 'terminal', kind: 'command', label: 'Open Terminal', detail: 'Restricted terminal and jobs', area: 'terminal' },
    { id: 'knowledge', kind: 'command', label: 'Open Project Knowledge', detail: 'Authoritative Project knowledge', area: 'knowledge' },
    { id: 'templates', kind: 'command', label: 'Open Templates', detail: 'Session, prompt, command and Agent presets', area: 'templates' },
    { id: 'workflows', kind: 'command', label: 'Open Workflow', detail: 'Goal, plan and workflow execution', area: 'workflows' },
    { id: 'automations', kind: 'command', label: 'Open Automation', detail: 'Schedules, run history and recovery', area: 'automations' },
  ];
  const localRows: DiscoveryItem[] = [
    ...sessions.map((row) => ({ id: `session:${row.productSession.sessionId}`, kind: 'session' as const, label: row.productSession.title, detail: `${row.project.title} · ${translate(locale, `product.state.${row.productSession.state}`)}${row.attention ? ` · ${translate(locale, `discovery.attention.${row.attention}`)}` : ''}`, route: { kind: 'session' as const, sessionId: row.productSession.sessionId } })),
    ...projects.map((project) => ({ id: `project:${project.projectId}`, kind: 'project' as const, label: project.title, detail: project.workspace.canonicalPath, route: { kind: 'project' as const, projectId: project.projectId } })),
    ...commands.map((command) => ({ ...command, label: translate(locale, `discovery.command.${command.id}`), detail: translate(locale, `discovery.detail.${command.id}`) })),
  ];
  const normalized = query.trim().toLowerCase();
  const filteredLocal = normalized ? localRows.filter((item) => `${item.label} ${item.detail} ${item.kind} ${item.kind === 'command' ? (commands.filter(command => command.id === item.id).map(command => `${command.label} ${command.detail}`).join(' ')) : ''}`.toLowerCase().includes(normalized)) : localRows;
  const authoritative = mode === 'search' && normalized
    ? remoteResults.map((result): DiscoveryItem => ({ id: `runtime:${result.id}`, kind: result.kind, label: result.title, detail: result.snippet, anchor: result.anchor }))
    : [];
  const merged = dedupeDiscoveryItems([...authoritative, ...filteredLocal]);
  return (mode === 'palette' ? merged.sort((a, b) => Number(b.kind === 'command') - Number(a.kind === 'command')) : merged).slice(0, 80);
}

function activate(item: DiscoveryItem, props: GlobalDiscoveryProps) {
  if (item.anchor) void props.onOpenSearchAnchor(item.anchor);
  if (item.route) props.onNavigate(item.route);
  if (item.area) props.onOpenWorkbenchArea(item.area);
  props.onClose();
}

export function searchAnchorDestination(anchor: PortableSearchAnchor): { route: AppRoute; area?: string; activitySequence?: number } {
  if (anchor.kind === 'project') return { route: { kind: 'project', projectId: anchor.projectId } };
  if (anchor.kind === 'session') return { route: { kind: 'session', sessionId: anchor.sessionId } };
  if (anchor.kind === 'session-activity') return { route: { kind: 'session', sessionId: anchor.sessionId }, activitySequence: anchor.sequence };
  if (anchor.kind === 'file') return { route: anchor.sessionId ? { kind: 'session', sessionId: anchor.sessionId } : { kind: 'project', projectId: anchor.projectId }, area: 'files' };
  if (anchor.kind === 'artifact') return { route: { kind: 'session', sessionId: anchor.sessionId }, area: 'artifacts' };
  return { route: { kind: 'project', projectId: anchor.projectId }, area: 'knowledge' };
}

function dedupeDiscoveryItems(items: readonly DiscoveryItem[]): DiscoveryItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = discoveryIdentity(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function discoveryIdentity(item: DiscoveryItem): string {
  const anchor = item.anchor;
  if (anchor?.kind === 'project') return `project:${anchor.projectId}`;
  if (anchor?.kind === 'session') return `session:${anchor.sessionId}`;
  if (item.route?.kind === 'project') return `project:${item.route.projectId}`;
  if (item.route?.kind === 'session') return `session:${item.route.sessionId}`;
  return item.id;
}

function Dialog({ title, onClose, wide = false, children }: { title: string; onClose(): void; wide?: boolean; children: React.ReactNode }) {
  const t = useTranslation();
  return <div className="fixed inset-0 z-[80] bg-[var(--cortx-overlay-strong)] p-0 backdrop-blur-sm sm:p-3" role="dialog" aria-modal="true" aria-label={title} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><div className={`mx-auto h-full max-h-full overflow-y-auto border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-4 shadow-2xl sm:mt-[10vh] sm:h-auto sm:max-h-[78vh] sm:rounded-2xl ${wide ? 'sm:max-w-2xl' : 'sm:max-w-lg'}`}><header className="mb-4 flex items-center justify-between"><h2 className="text-base font-semibold text-[var(--cortx-text)]">{title}</h2><button autoFocus type="button" onClick={onClose} className="cortx-compact-target min-h-9 rounded-lg px-3 text-xs text-[var(--cortx-text-muted)] hover:bg-[var(--cortx-surface-hover)]">{t('frame.close')}</button></header>{children}</div></div>;
}

function Shortcut({ keys, label }: { keys: string; label: string }) { return <><dt><kbd className="rounded border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] px-2 py-1 font-mono text-xs">{keys}</kbd></dt><dd className="text-[var(--cortx-text-secondary)]">{label}</dd></>; }
