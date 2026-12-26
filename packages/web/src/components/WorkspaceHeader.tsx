import { formatNumber, useLocale, useTranslation } from '../locales/locale';
import { Popover } from '@base-ui-components/react/popover';
import { useState } from 'react';
import type { AgentStatus, WebEventConnectionState, WebRuntimeSessionInfo } from '@cortx-ai/client';
import { compactPath, statusTone, surface } from '../design';
import type { WorkspacePanelTab } from './InspectorPanel';
import { ChangesIcon, FolderIcon, MoreIcon, RefreshIcon, TerminalIcon } from './Icons';

interface WorkspaceHeaderProps {
  status: AgentStatus;
  session: WebRuntimeSessionInfo | null;
  sessionTitle?: string;
  iteration: number;
  eventConnection: WebEventConnectionState;
  onRecoverEventStream: () => void | Promise<void>;
  panelOpen?: boolean;
  activePanel?: WorkspacePanelTab;
  onOpenPanel?: (tab: WorkspacePanelTab) => void;
  onClosePanel?: () => void;
  panelItems?: WorkspacePanelItem[];
}

interface WorkspacePanelItem {
  value: string;
  label: string;
  onSelect?: () => void;
}

const CONNECTION_CLASSES: Record<WebEventConnectionState['phase'], string> = {
  connecting: 'border-[var(--cortx-status-info-border)] bg-[var(--cortx-status-info-soft)] text-[var(--cortx-status-info)]',
  replaying: 'border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] text-[var(--cortx-status-attention)]',
  resyncing: 'border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] text-[var(--cortx-status-attention)]',
  live: 'border-[var(--cortx-status-success-border)] bg-[var(--cortx-status-success-soft)] text-[var(--cortx-status-success)]',
  reconnecting: 'border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] text-[var(--cortx-status-attention)]',
  disconnected: 'border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] text-[var(--cortx-status-danger)]',
  closed: 'border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] text-[var(--cortx-text-tertiary)]',
};

function canRecoverEventStream(phase: WebEventConnectionState['phase']): boolean {
  return phase === 'reconnecting' || phase === 'disconnected' || phase === 'closed';
}

function EventConnectionPill({
  connection,
  onRecover,
}: {
  connection: WebEventConnectionState;
  onRecover: () => void | Promise<void>;
}) {
  const t = useTranslation();
  const { locale } = useLocale();
  const recoverable = canRecoverEventStream(connection.phase);
  const sequence = connection.phase === 'live' || connection.lastSequence === undefined ? null : t('connection.event', { sequence: formatNumber(locale, connection.lastSequence) });
  const live = connection.phase === 'live';

  return (
    <div
      title={t(connection.phase === 'connecting' ? 'workspace.connection.connecting' : `connection.${connection.phase}`)}
      className={`connection-state flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium ${
        live ? 'text-[var(--cortx-status-success)]' : `border ${CONNECTION_CLASSES[connection.phase]}`
      }`}
    >
      <span className={`h-1.5 w-1.5 rounded-full bg-current ${connection.phase === 'live' ? '' : 'animate-pulse'}`} />
      <span className={live ? 'sr-only' : 'truncate'}>{t(connection.phase === 'connecting' ? 'workspace.connection.connecting' : `connection.${connection.phase}`)}</span>
      {sequence && <span className="hidden font-mono font-normal opacity-60 xl:inline">{sequence}</span>}
      {recoverable && (
        <button
          type="button"
          aria-label={t('connection.recover')}
          title={t('connection.recover')}
          onClick={() => void onRecover()}
          className={`ml-0.5 grid h-5 w-5 place-items-center rounded-md hover:bg-[var(--cortx-surface-panel-70)] ${surface.focus}`}
        >
          <RefreshIcon className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

const SHORTCUTS = [
  { id: 'files', Icon: FolderIcon },
  { id: 'changes', Icon: ChangesIcon },
  { id: 'terminal', Icon: TerminalIcon },
];

const DEFAULT_PANEL_ITEMS: WorkspacePanelItem[] = [
  { value: 'activity', label: 'Activity' },
  { value: 'files', label: 'Files' },
  { value: 'changes', label: 'Changes' },
];

function PanelLauncher({
  panelOpen,
  activePanel,
  onOpenPanel,
  onClosePanel,
  panelItems,
}: {
  panelOpen: boolean;
  activePanel: WorkspacePanelTab;
  onOpenPanel: (tab: WorkspacePanelTab) => void;
  onClosePanel: () => void;
  panelItems: WorkspacePanelItem[];
}) {
  const t = useTranslation();
  const [open, setOpen] = useState(false);
  const groups: Record<string, WorkspacePanelItem[]> = { Session: [], Workspace: [], Tools: [] };
  for (const item of panelItems) {
    if (SHORTCUTS.some(shortcut => shortcut.id === item.value)) continue;
    if (['planning', 'agents', 'activity', 'context'].includes(item.value)) groups.Session.push(item);
    else if (['artifacts', 'knowledge', 'review'].includes(item.value)) groups.Workspace.push(item);
    else groups.Tools.push(item);
  }
  const more = Object.values(groups).flat();

  function select(item: WorkspacePanelItem) {
    setOpen(false);
    if (item.onSelect) item.onSelect();
    else if (panelOpen && activePanel === item.value) onClosePanel();
    else onOpenPanel(item.value);
  }

  return (
    <nav className="work-actions" aria-label={t('workspace.tools')}>
      {SHORTCUTS.map(({ id, Icon }) => {
        const item = panelItems.find(entry => entry.value === id);
        if (!item) return null;
        const active = panelOpen && activePanel === id;
        return <button type="button" key={id} aria-label={item.label} aria-pressed={active}
          title={active ? t('workspace.close', { label: item.label }) : item.label} onClick={() => select(item)}>
          <Icon className="h-4 w-4" /><span>{item.label}</span>
        </button>;
      })}
      {more.length > 0 && <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger aria-label={t('workspace.openPanels')} title={t('workspace.more')}
          data-active={panelOpen && more.some(item => item.value === activePanel)}>
          <MoreIcon className="h-4 w-4" />
        </Popover.Trigger>
        {open && <Popover.Portal>
          <Popover.Positioner className="z-50" align="end" sideOffset={6} collisionPadding={10}>
            <Popover.Popup aria-label={t('workspace.more')} className="work-menu">
              {Object.entries(groups).map(([label, items]) => items.length > 0 && (
                <section key={label} aria-label={t(label === 'Session' ? 'workspace.session' : label === 'Workspace' ? 'workspace.workspace' : 'workspace.toolGroup')}>
                  <h3>{t(label === 'Session' ? 'workspace.session' : label === 'Workspace' ? 'workspace.workspace' : 'workspace.toolGroup')}</h3>
                  {items.map(item => (
                    <button type="button" key={item.value} title={item.label} onClick={() => select(item)}
                      aria-pressed={item.onSelect ? undefined : panelOpen && activePanel === item.value}>
                      <span className="truncate">{item.label}</span>
                    </button>
                  ))}
                </section>
              ))}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>}
      </Popover.Root>}
    </nav>
  );
}

export function WorkspaceHeader({
  status,
  session,
  sessionTitle,
  iteration,
  eventConnection,
  onRecoverEventStream,
  panelOpen = false,
  activePanel = 'activity',
  onOpenPanel,
  onClosePanel,
  panelItems = DEFAULT_PANEL_ITEMS,
}: WorkspaceHeaderProps) {
  const t = useTranslation();
  const { locale } = useLocale();
  const tone = statusTone(status);
  const firstPrompt = session?.promptHistory
    ?.find((prompt) => prompt.trim())
    ?.replace(/\s+/g, ' ')
    .trim();
  const title = sessionTitle?.trim() || firstPrompt;

  return (
    <header className="session-header relative z-30 flex min-w-0 items-center">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-semibold text-[var(--cortx-text-primary)]" title={title}>
            {title || (session ? compactPath(session.workingDirectory) : 'Cortx')}
          </span>
          <EventConnectionPill connection={eventConnection} onRecover={onRecoverEventStream} />
          {iteration > 0 && <span className="sr-only">{t('workspace.turn', { count: formatNumber(locale, iteration) })}</span>}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--cortx-text-tertiary)]">
          {status !== 'idle' && <span className={tone.textClass}>{t(`status.${status}`)}</span>}
          <span className="truncate" title={session?.workingDirectory}>
            {session ? compactPath(session.workingDirectory) : t('workspace.noSession')}
          </span>
        </div>
      </div>
      {onOpenPanel && onClosePanel && (
        <PanelLauncher
          panelOpen={panelOpen}
          activePanel={activePanel}
          onOpenPanel={onOpenPanel}
          onClosePanel={onClosePanel}
          panelItems={panelItems === DEFAULT_PANEL_ITEMS ? panelItems.map(item => ({ ...item, label: t(`panel.${item.value}`) })) : panelItems}
        />
      )}
    </header>
  );
}
