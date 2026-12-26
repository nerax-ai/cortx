import { useDisplayLocale } from '../display-locale.js';
import { commandDescription } from '../plugins/command-plugin.js';
import { useState, useSyncExternalStore, useCallback, useMemo } from 'react';
import { Box, useInput } from 'ink';
import { OutputRegion } from './output-region.js';
import { InputArea } from './input-area.js';
import { ToolRegion, firstViewableAgentToolCallId } from './tool-region.js';
import { AgentViewer } from './agent-viewer.js';
import { CommandPalette, buildItems, filterItems, moveSelection } from './command-palette.js';
import { AgentPicker } from './agent-picker.js';
import { ContributionViews } from './contribution-views.js';
import { InteractionInput } from './interaction-input.js';
import type { TuiStore } from '../store.js';
import type { TuiState } from '../types/tui-state.js';
import type { TuiRegistry } from '../tui-registry.js';
import type { SkillItem } from '../plugins/skill-plugin.js';
import type { TuiAgentInfo } from '../runtime-session.js';
import type { SubAgentSessionStore } from '@cortx-ai/runtime';

const selectStatus = (s: TuiState) => s.status;
const selectActiveAgentView = (s: TuiState) => s.activeAgentView;

export interface AppShellProps {
  store: TuiStore;
  setupPath?: string;
  registry: TuiRegistry;
  registryReady?: boolean;
  model: string;
  cwd: string;
  runtimeMode?: 'local' | 'remote';
  skills: SkillItem[];
  agentSessionsStore: SubAgentSessionStore;
  onSubmit: (value: string) => void;
  onAnswerInteraction?: (requestId: string, answer: import('@cortx-ai/sdk').InteractionAnswer) => Promise<void>;
  onSteer?: (value: string) => void;
  onAbort?: () => void;
  onForceExit?: () => void;
  agentPickerOpen?: boolean;
  agents?: TuiAgentInfo[];
  agentPickerLoading?: boolean;
  agentPickerError?: string | null;
  onAgentPickerClose?: () => void;
}

export function AppShell({
  store,
  registry,
  registryReady = true,
  setupPath,
  model,
  cwd,
  runtimeMode = 'local',
  skills,
  agentSessionsStore,
  onSubmit,
  onAnswerInteraction,
  onSteer,
  onAbort,
  onForceExit,
  agentPickerOpen = false,
  agents = [],
  agentPickerLoading = false,
  agentPickerError = null,
  onAgentPickerClose,
}: AppShellProps) {
  const locale = useDisplayLocale();
  const status = useSyncExternalStore(
    useCallback((listener) => store.select(selectStatus).subscribe(listener), [store]),
    useCallback(() => store.select(selectStatus).get(), [store]),
  );

  const activeAgentView = useSyncExternalStore(
    useCallback((listener) => store.select(selectActiveAgentView).subscribe(listener), [store]),
    useCallback(() => store.select(selectActiveAgentView).get(), [store]),
  );

  const [paletteOpen, setPaletteOpen] = useState(false);
  const pending = useSyncExternalStore(listener => store.onChange(listener), () => store.getState().pendingRequests?.[0]);
  const [paletteSelectedIndex, setPaletteSelectedIndex] = useState(0);
  const [paletteFilter, setPaletteFilter] = useState('');
  const [injectedValue, setInjectedValue] = useState<string | undefined>(undefined);
  const [toolExpanded, setToolExpanded] = useState(false);
  const anyOverlayActive = paletteOpen || agentPickerOpen;

  const contributions = useSyncExternalStore(registry.subscribe, registry.getSnapshot);
  const paletteItems = useMemo(() => buildItems(contributions.commands, skills).map(item => item.type === 'command' ? { ...item, description: commandDescription(item.name, item.description, locale) } : item), [contributions, registryReady, skills, locale]);

  const filteredPaletteItems = useMemo(() => filterItems(paletteItems, paletteFilter), [paletteItems, paletteFilter]);

  const handlePaletteNavigate = useCallback(
    (dir: 'up' | 'down') => {
      setPaletteSelectedIndex((prev) => moveSelection(prev, dir, filteredPaletteItems.length));
    },
    [filteredPaletteItems],
  );

  const handlePaletteSelect = useCallback((): boolean => {
    if (filteredPaletteItems.length === 0) {
      setPaletteOpen(false);
      setPaletteSelectedIndex(0);
      setPaletteFilter('');
      return false;
    }
    const idx = Math.min(paletteSelectedIndex, filteredPaletteItems.length - 1);
    const selected = filteredPaletteItems[idx];
    setPaletteOpen(false);
    setPaletteSelectedIndex(0);
    setPaletteFilter('');
    if (selected.type === 'skill') {
      setInjectedValue(`${selected.name} `);
    } else {
      const cmd = registry.getCommands().find((c) => c.name === selected.name);
      if (cmd) registry.executeCommand(cmd.name, '', { abort: () => {} });
    }
    return true;
  }, [filteredPaletteItems, paletteSelectedIndex, registry]);

  const handlePaletteFilterChange = useCallback((filter: string) => {
    setPaletteFilter(filter);
  }, []);

  const handlePaletteClose = useCallback(() => {
    setPaletteOpen(false);
    setPaletteSelectedIndex(0);
    setPaletteFilter('');
  }, []);

  useInput((input, key) => {
    if (anyOverlayActive) return;
    if (input === 'T' && key.shift && !key.ctrl) {
      setToolExpanded((prev) => !prev);
    }
    // 'a' opens agent viewer for the first visible agent in expanded tool region.
    if (input === 'a' && !key.ctrl && toolExpanded && status === 'idle') {
      const toolCalls = store.getState().toolCalls;
      const agentSessions = store.getState().agentSessions;
      const id = firstViewableAgentToolCallId(toolCalls, agentSessions);
      if (id) store.setActiveAgentView(id);
    }
  });

  if (agentPickerOpen && onAgentPickerClose) {
    return (
      <AgentPicker
        specs={agents}
        loading={agentPickerLoading}
        error={agentPickerError}
        onSelect={(agent) => {
          setInjectedValue(`/agent ${agent.plugin}/${agent.id} `);
          onAgentPickerClose();
        }}
        onClose={onAgentPickerClose}
      />
    );
  }

  if (pending && onAnswerInteraction) return <Box flexDirection="column">
    <OutputRegion setupPath={setupPath} store={store} registry={registry} />
    <ContributionViews registry={registry} store={store} />
    <InteractionInput key={pending.requestId} request={pending} onAnswer={onAnswerInteraction} />
  </Box>;

  // Agent viewer mode
  if (activeAgentView) {
    return (
      <Box flexDirection="column">
        <AgentViewer
          store={store}
          agentSessionsStore={agentSessionsStore}
          onExit={() => store.setActiveAgentView(null)}
        />
        <InputArea
          onSubmit={onSubmit}
          onSteer={onSteer}
          isRunning={status === 'running'}
          onAbort={onAbort}
          onForceExit={onForceExit}
          onOpenPalette={() => {
            setPaletteOpen(true);
            setPaletteSelectedIndex(0);
            setPaletteFilter('');
          }}
          onPaletteNavigate={handlePaletteNavigate}
          onPaletteSelect={handlePaletteSelect}
          onPaletteClose={handlePaletteClose}
          onPaletteFilterChange={handlePaletteFilterChange}
          overlayActive={anyOverlayActive}
          paletteOpen={paletteOpen}
          store={store}
          model={model}
          cwd={cwd}
          runtimeMode={runtimeMode}
          registryReady={registryReady} setupPath={setupPath}
          injectedValue={injectedValue}
        />
      </Box>
    );
  }

  // Normal mode: streaming content + input area
  return (
    <Box flexDirection="column">
      <OutputRegion setupPath={setupPath} store={store} registry={registry} />
      <ContributionViews registry={registry} store={store} />
      <ToolRegion store={store} registry={registry} collapsed={!toolExpanded} onViewAgent={(id) => store.setActiveAgentView(id)} />
      <InputArea
        onSubmit={onSubmit}
        onSteer={onSteer}
        isRunning={status === 'running'}
        onAbort={onAbort}
        onForceExit={onForceExit}
        onOpenPalette={() => {
          setPaletteOpen(true);
          setPaletteSelectedIndex(0);
          setPaletteFilter('');
        }}
        onPaletteNavigate={handlePaletteNavigate}
        onPaletteSelect={handlePaletteSelect}
        onPaletteClose={handlePaletteClose}
        onPaletteFilterChange={handlePaletteFilterChange}
        overlayActive={anyOverlayActive}
        paletteOpen={paletteOpen}
        store={store}
        model={model}
        cwd={cwd}
        runtimeMode={runtimeMode}
        registryReady={registryReady} setupPath={setupPath}
        injectedValue={injectedValue}
      />

      {paletteOpen && (
        <CommandPalette items={paletteItems} filter={paletteFilter} selectedIndex={paletteSelectedIndex} />
      )}
    </Box>
  );
}
