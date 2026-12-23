import type { Logger } from '@nerax-ai/logger';
import {
  isValidPluginId,
  type ContributionBinding,
  type ContributionFactory,
  type ContributionHostContext,
  type ContributionLease,
  type DeclarativePlugin,
  type DeclarativePluginContext,
  type EffectScope,
  type JsonObject,
  type PluginStorage,
} from '@nerax-ai/plugin';
import type {
  LanguageMessage,
  SynaxContributionMap,
  SynaxContributionType,
} from '@synax-ai/sdk';
import type { AgentEvent } from './events.js';
import type { AgentLifecycleContribution } from './lifecycle.js';
import type { Tool } from './tools.js';
import { WEB_EXTENSION, type WebExtensionContribution, type InteractionPort } from './ui.js';
import {
  WORKSPACE_PROVIDER_CONTRIBUTION,
  type WorkspaceCapabilityProvider,
  type WorkspaceProviderBoundary,
} from './workspace-provider.js';

export const AGENT_TOOL = 'agent.tool' as const;
export const AGENT_SYSTEM_TRANSFORM = 'agent.systemTransform' as const;
export const AGENT_MESSAGES_TRANSFORM = 'agent.messagesTransform' as const;
export const AGENT_EVENT_OBSERVER = 'agent.eventObserver' as const;
export const AGENT_LIFECYCLE = 'agent.lifecycle' as const;
export const RUNTIME_TOOL_PROFILE = 'runtime.toolProfile' as const;
export const RUNTIME_COMMAND = 'runtime.command' as const;

export const AGENT_EXTENSION_TYPES = [
  AGENT_TOOL,
  AGENT_SYSTEM_TRANSFORM,
  AGENT_MESSAGES_TRANSFORM,
  AGENT_EVENT_OBSERVER,
  AGENT_LIFECYCLE,
] as const;

export const CORTX_EXECUTABLE_CONTRIBUTION_TYPES = [...AGENT_EXTENSION_TYPES, RUNTIME_COMMAND, WEB_EXTENSION, WORKSPACE_PROVIDER_CONTRIBUTION] as const;
export const CORTX_CONTRIBUTION_TYPES = [...CORTX_EXECUTABLE_CONTRIBUTION_TYPES, RUNTIME_TOOL_PROFILE] as const;
export const PROJECT_CONTRIBUTION_TYPES = [
  ...CORTX_CONTRIBUTION_TYPES,
  'provider',
  'dispatcher',
  'endpoint',
  'api',
  'tui.renderer',
  'tui.view',
] as const;

export type AgentExtensionType = (typeof AGENT_EXTENSION_TYPES)[number];
export type CortxContributionType = (typeof CORTX_CONTRIBUTION_TYPES)[number];
export type CortxExecutableContributionType = (typeof CORTX_EXECUTABLE_CONTRIBUTION_TYPES)[number];
export type ProjectContributionType = (typeof PROJECT_CONTRIBUTION_TYPES)[number];

export interface AgentSystemTransformInput {
  system: string;
}

export interface AgentSystemTransformResult {
  system: string;
}

export interface AgentSystemTransformContribution {
  transformSystem(input: AgentSystemTransformInput): AgentSystemTransformResult | Promise<AgentSystemTransformResult>;
}

export interface AgentMessagesTransformInput {
  messages: LanguageMessage[];
}

export interface AgentMessagesTransformResult {
  messages: LanguageMessage[];
}

export interface AgentMessagesTransformContribution {
  transformMessages(
    input: AgentMessagesTransformInput,
  ): AgentMessagesTransformResult | Promise<AgentMessagesTransformResult>;
}

export interface AgentEventObserverContribution {
  readonly signal?: AbortSignal;
  onAgentEvent(event: Readonly<AgentEvent>): void | Promise<void>;
}

/** Trusted Extension command, not a declarative Agent Plugin Markdown command. */
export interface RuntimeCommandContext {
  readonly signal?: AbortSignal;
  abort(): void;
}

/** Host-independent: UI effects, if needed, are supplied by the host's factory closure. */
export interface RuntimeCommand {
  readonly name: string;
  readonly description: string;
  handler(args: string, context: RuntimeCommandContext): void | Promise<void>;
}

export interface AgentRuntimeExtensions {
  tools: Tool[];
  systemTransforms: AgentSystemTransformContribution[];
  messagesTransforms: AgentMessagesTransformContribution[];
  eventObservers: AgentEventObserverContribution[];
  lifecycle: AgentLifecycleContribution[];
}

export type AgentRuntimeExtensionBucket = keyof AgentRuntimeExtensions;

export const AGENT_EXTENSION_BUCKETS = {
  [AGENT_TOOL]: 'tools',
  [AGENT_SYSTEM_TRANSFORM]: 'systemTransforms',
  [AGENT_MESSAGES_TRANSFORM]: 'messagesTransforms',
  [AGENT_EVENT_OBSERVER]: 'eventObservers',
  [AGENT_LIFECYCLE]: 'lifecycle',
} as const satisfies Record<AgentExtensionType, AgentRuntimeExtensionBucket>;

export type AgentRuntimeExtensionValue<T extends AgentExtensionType> =
  AgentRuntimeExtensions[(typeof AGENT_EXTENSION_BUCKETS)[T]][number];

export interface CortxContributionMap {
  [AGENT_TOOL]: Tool;
  [AGENT_SYSTEM_TRANSFORM]: AgentSystemTransformContribution;
  [AGENT_MESSAGES_TRANSFORM]: AgentMessagesTransformContribution;
  [AGENT_EVENT_OBSERVER]: AgentEventObserverContribution;
  [AGENT_LIFECYCLE]: AgentLifecycleContribution;
  [RUNTIME_COMMAND]: RuntimeCommand;
  [WEB_EXTENSION]: WebExtensionContribution;
  [WORKSPACE_PROVIDER_CONTRIBUTION]: WorkspaceCapabilityProvider;
  [RUNTIME_TOOL_PROFILE]: never;
}

export type ProjectContributionMap = CortxContributionMap & SynaxContributionMap;

export type CortxHostScopeKind =
  | 'application'
  | 'session'
  | 'run'
  | 'foreground-child'
  | 'background-child'
  | 'tui';

export interface CortxContributionHostContext<TValue = unknown> extends ContributionHostContext<TValue>, Pick<EffectScope, 'defer' | 'acquire'> {
  readonly instanceId: string;
  readonly scopeKind: CortxHostScopeKind;
  readonly sessionId?: string;
  readonly runId?: number;
  readonly workingDirectory?: string;
  readonly workspace?: WorkspaceProviderBoundary;
  readonly logger: Logger;
  readonly storage?: PluginStorage;
  readonly ui?: InteractionPort;
}

export type CortxContributionFactory<TType extends CortxExecutableContributionType> = ContributionFactory<
  CortxContributionMap[TType],
  CortxContributionHostContext<CortxContributionMap[TType]>
>;

export type CortxContributionBinding<TType extends CortxExecutableContributionType> = ContributionBinding<
  TType,
  CortxContributionMap[TType],
  CortxContributionHostContext<CortxContributionMap[TType]>
>;

export type CortxContributionLease<TType extends CortxExecutableContributionType> = ContributionLease<
  CortxContributionMap[TType],
  CortxContributionHostContext<CortxContributionMap[TType]>
>;

export type CortxPluginContext = Omit<DeclarativePluginContext, 'bind'> & {
  bind<TType extends CortxExecutableContributionType>(binding: CortxContributionBinding<TType>): void;
};

export interface CortxPlugin extends Omit<DeclarativePlugin, 'setup'> {
  setup(ctx: CortxPluginContext): ReturnType<DeclarativePlugin['setup']>;
}

export interface CortxContributionReference {
  pluginId: string;
  contributionId: string;
  canonicalId: string;
}

export interface CortxContributionConfig {
  use: string;
  options?: JsonObject;
}

export function parseCortxContributionReference(reference: string): CortxContributionReference {
  const separator = reference.lastIndexOf('/');
  if (separator <= 0 || separator === reference.length - 1) {
    throw new Error(`Cortx contribution reference must be canonical: ${reference}`);
  }
  const pluginId = reference.slice(0, separator);
  const contributionId = reference.slice(separator + 1);
  if (
    pluginId !== pluginId.trim() ||
    pluginId.includes('..') ||
    pluginId.includes('\\') ||
    pluginId.includes(':') ||
    !isValidPluginId(pluginId) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(contributionId)
  ) {
    throw new Error(`Cortx contribution reference must be canonical: ${reference}`);
  }
  return { pluginId, contributionId, canonicalId: reference };
}

export function isAgentExtensionType(value: string): value is AgentExtensionType {
  return (AGENT_EXTENSION_TYPES as readonly string[]).includes(value);
}

export function isProjectContributionType(value: string): value is ProjectContributionType {
  return (PROJECT_CONTRIBUTION_TYPES as readonly string[]).includes(value);
}

export function createEmptyAgentRuntimeExtensions(): AgentRuntimeExtensions {
  return {
    tools: [],
    systemTransforms: [],
    messagesTransforms: [],
    eventObservers: [],
    lifecycle: [],
  };
}

export function appendAgentRuntimeExtension<T extends AgentExtensionType>(
  extensions: AgentRuntimeExtensions,
  type: T,
  value: AgentRuntimeExtensionValue<T>,
): void {
  extensions[AGENT_EXTENSION_BUCKETS[type]].push(value as never);
}

export function mergeAgentRuntimeExtensions(
  ...sets: Array<AgentRuntimeExtensions | null | undefined>
): AgentRuntimeExtensions {
  const merged = createEmptyAgentRuntimeExtensions();
  for (const set of sets) {
    if (!set) continue;
    merged.tools.push(...set.tools);
    merged.systemTransforms.push(...set.systemTransforms);
    merged.messagesTransforms.push(...set.messagesTransforms);
    merged.eventObservers.push(...set.eventObservers);
    merged.lifecycle.push(...set.lifecycle);
  }
  return merged;
}

export function defineCortxPlugin<T extends CortxPlugin>(plugin: T): T & DeclarativePlugin {
  return plugin as T & DeclarativePlugin;
}

export function defineContributionFactory<TType extends CortxExecutableContributionType>(
  _type: TType,
  factory: CortxContributionFactory<TType>,
): CortxContributionFactory<TType> {
  return factory;
}

export function defineContributionBinding<TType extends CortxExecutableContributionType>(
  type: TType,
  id: string,
  factory: CortxContributionFactory<TType>,
): CortxContributionBinding<TType> {
  return { type, id, factory };
}

export function defineToolFactory<T extends CortxContributionFactory<typeof AGENT_TOOL>>(factory: T): T {
  return factory;
}

export function defineWorkspaceProviderFactory<T extends CortxContributionFactory<typeof WORKSPACE_PROVIDER_CONTRIBUTION>>(
  factory: T,
): T {
  return factory;
}

export function defineLifecycleFactory<T extends CortxContributionFactory<typeof AGENT_LIFECYCLE>>(factory: T): T {
  return factory;
}

export function defineEventObserverFactory<T extends CortxContributionFactory<typeof AGENT_EVENT_OBSERVER>>(factory: T): T {
  return factory;
}

export function defineSystemTransform<T extends AgentSystemTransformContribution>(contribution: T): T {
  return contribution;
}

export function defineMessagesTransform<T extends AgentMessagesTransformContribution>(contribution: T): T {
  return contribution;
}

export function defineEventObserver<T extends AgentEventObserverContribution>(contribution: T): T {
  return contribution;
}

export function defineLifecycle<T extends AgentLifecycleContribution>(contribution: T): T {
  return contribution;
}

export type { SynaxContributionType };
export type CortxContributionOptions = JsonObject;
