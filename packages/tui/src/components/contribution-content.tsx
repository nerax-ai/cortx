import { Component, useSyncExternalStore, type ReactNode } from 'react';
import type { AgentEvent } from '@cortx-ai/sdk';
import type { TuiRegistry } from '../tui-registry.js';

const emptySubscribe = () => () => {};
const emptySnapshot = () => undefined;

/** React render failures as well as factory failures leave the original content usable. */
class RendererBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export function ContributionContent({ registry, event, toolName, fallback }: {
  registry?: TuiRegistry;
  event: AgentEvent;
  fallback: ReactNode;
  toolName?: string;
}) {
  const snapshot = useSyncExternalStore(registry?.subscribe ?? emptySubscribe, registry?.getSnapshot ?? emptySnapshot);
  if (!snapshot || snapshot.scope.signal.aborted) return fallback;
  const name = toolName ?? (event.type === 'tool_use' ? event.toolCall.toolName : undefined);
  const candidates = snapshot.renderers.filter(candidate => candidate.eventType === event.type);
  const renderer = candidates.find(candidate => candidate.toolName !== undefined && candidate.toolName === name)
    ?? candidates.find(candidate => candidate.toolName === undefined);
  if (!renderer) return fallback;
  try {
    const content = renderer.render(event);
    return content === undefined ? fallback : <RendererBoundary key={registry?.rendererKey(renderer)} fallback={fallback}>{content}</RendererBoundary>;
  } catch { return fallback; }
}
