import type { ReactNode } from 'react';
import { RUNTIME_COMMAND, type AgentEvent, type RuntimeCommand, type CortxContributionHostContext } from '@cortx-ai/sdk';
import type {
  ContributionBinding,
  DeclarativePlugin,
  DeclarativePluginContext,
} from '@nerax-ai/plugin';

export const TUI_RENDERER = 'tui.renderer' as const;
export const TUI_VIEW = 'tui.view' as const;

export const TUI_CONTRIBUTION_TYPES = [RUNTIME_COMMAND, TUI_RENDERER, TUI_VIEW] as const;
export type TuiContributionType = (typeof TUI_CONTRIBUTION_TYPES)[number];

export interface RendererDef {
  eventType: string;
  toolName?: string;
  render(event: AgentEvent): ReactNode | undefined;
}

export interface TuiView {
  title: string;
  kind: 'view' | 'panel' | 'settings';
  scope: 'application' | 'session';
  render(context: { state: Readonly<import('./tui-state.js').TuiState>; configure(configuration: import('@cortx-ai/sdk').JsonObject): Promise<void> }): ReactNode;
}

export interface TuiContributionMap {
  [RUNTIME_COMMAND]: RuntimeCommand;
  [TUI_RENDERER]: RendererDef;
  [TUI_VIEW]: TuiView;
}

export type TuiContributionHostContext<TValue = unknown> = CortxContributionHostContext<TValue>;

export type TuiContributionBinding<TType extends TuiContributionType> = ContributionBinding<
  TType,
  TuiContributionMap[TType],
  TuiContributionHostContext<TuiContributionMap[TType]>
>;

export type TuiPluginContext = Omit<DeclarativePluginContext, 'bind'> & {
  bind<TType extends TuiContributionType>(binding: TuiContributionBinding<TType>): void;
};

export type TuiPlugin = DeclarativePlugin;

export function defineTuiContributionBinding<TType extends TuiContributionType>(
  type: TType,
  id: string,
  factory: TuiContributionBinding<TType>['factory'],
): TuiContributionBinding<TType> {
  return { type, id, factory };
}

export function isTuiContributionType(value: string): value is TuiContributionType {
  return (TUI_CONTRIBUTION_TYPES as readonly string[]).includes(value);
}
