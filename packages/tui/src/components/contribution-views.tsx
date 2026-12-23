import { translate, useDisplayLocale, type DisplayLocale } from '../display-locale.js';
import { Component, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Text } from 'ink';
import type { TuiRegistry, TuiViewEntry } from '../tui-registry.js';
import type { TuiStore } from '../store.js';
import type { TuiState } from '../types/tui-state.js';

class ViewBoundary extends Component<{ children: ReactNode; locale: DisplayLocale }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <Text color="yellow">{translate(this.props.locale, 'view.extensionUnavailable')}</Text> : this.props.children; }
}
function View({ entry, state, registry }: { entry: TuiViewEntry; state: Readonly<TuiState>; registry: TuiRegistry }) {
  return entry.view.render({ state: structuredClone(state), configure: configuration => registry.configure(entry, configuration) });
}
export function ContributionViews({ registry, store }: { registry: TuiRegistry; store: TuiStore }) {
  const locale = useDisplayLocale();
  const snapshot = useSyncExternalStore(registry.subscribe, registry.getSnapshot);
  const state = useSyncExternalStore(listener => store.onChange(listener), () => store.getState());
  return <Box flexDirection="column">{snapshot.views.map(entry => <Box key={`${entry.key}@${entry.generation}:${entry.view.scope === 'session' ? state.sessionId : 'application'}`} flexDirection="column">
    <Text bold>{entry.view.title}{entry.view.kind === 'settings' ? translate(locale, 'view.settings') : ''}</Text>
    <ViewBoundary locale={locale}><View entry={entry} state={state} registry={registry} /></ViewBoundary>
  </Box>)}</Box>;
}
