import type { AgentEvent, RuntimeUserRequest } from './events.js';

export const WEB_EXTENSION = 'web.extension' as const;
export type UiScope = 'application' | 'session';
interface UiItemBase {
  id: string;
  title: string;
  scope: UiScope;
  order?: number;
}
/** Serializable descriptions only. DOM and framework values belong to host leaves. */
export type UiItem = UiItemBase & (
  | { kind: 'view' | 'panel' | 'settings' }
  | { kind: 'message'; match: 'user' | 'assistant' | 'tool' }
  | { kind: 'tool'; match: string }
);
export interface WebExtensionContribution {
  /** Identifier from the host's explicit asset grant, never a path or URL. */
  entry: string;
  items: UiItem[];
}
export interface UiAsset {
  id: string;
  path: string;
  sha256: string;
  bytes: number;
  mediaType: string;
}
export interface WebExtensionDescriptor {
  owner: string;
  contributionId: string;
  generation: number;
  entry: string;
  assets: UiAsset[];
  items: UiItem[];
  /**
   * Declared renderer IDs withheld by host-global conflicts. These factories may
   * register, but cannot mount. Disjoint from items; combined declarations <=100.
   * Absence means no suppressed items. Contains no competing-owner identity.
   * @maxItems 100
   * @uniqueItems true
   */
  suppressedItemIds?: string[];
}
export interface UiDirectory {
  extensions: WebExtensionDescriptor[];
  commands: Array<{ owner: string; contributionId: string; generation: number; name: string; description: string }>;
  diagnostics: Array<{ owner: string; contributionId: string; message: string }>;
}
export interface UiProjection {
  sessionId?: string;
  event?: AgentEvent;
}

export type InteractionInput =
  | { kind: 'confirm'; prompt: string }
  | { kind: 'select'; prompt: string; options: Array<{ id: string; label: string }> }
  | { kind: 'input'; prompt: string; maxLength?: number }
  | { kind: 'notify'; prompt: string; level?: 'info' | 'warning' | 'error' };
export type InteractionResult =
  | { status: 'answered'; value: boolean | string | null }
  | { status: 'cancelled' | 'unavailable' | 'aborted' | 'timeout' }
  | { status: 'failed'; message: string };
export type InteractionAnswer = { status: 'answered'; value: boolean | string | null } | { status: 'cancelled' };
export interface InteractionOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface InteractionPort {
  readonly hasUI: boolean;
  interact(input: InteractionInput, options?: InteractionOptions): Promise<InteractionResult>;
}
export interface InteractionRequest extends RuntimeUserRequest {
  kind: 'interaction';
  interaction: InteractionInput;
  context: NonNullable<RuntimeUserRequest['context']> & { sessionId: string; runId?: number; owner?: string; generation?: number };
}

export function validateUiItems(value: unknown): asserts value is UiItem[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error('UI items must be a bounded array');
  const ids = new Set<string>();
  const matches = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || !validUiId(item.id) || ids.has(item.id) ||
        typeof item.title !== 'string' || !item.title.trim() || item.title.length > 160 ||
        !['application', 'session'].includes(item.scope) ||
        (item.order !== undefined && (!Number.isFinite(item.order) || Math.abs(item.order) > 1e6))) {
      throw new Error('Invalid or duplicate UI item');
    }
    ids.add(item.id);
    if (item.kind === 'message' || item.kind === 'tool') {
      if (typeof item.match !== 'string' || !item.match || item.match.length > 160 ||
          (item.kind === 'message' && !['user', 'assistant', 'tool'].includes(item.match))) throw new Error('Renderer requires a valid match');
      const key = `${item.kind}:${item.match}`;
      if (matches.has(key)) throw new Error('Conflicting UI renderer match');
      matches.add(key);
    } else if (!['view', 'panel', 'settings'].includes(item.kind) || item.match !== undefined) {
      throw new Error('Invalid UI item kind or match');
    }
  }
}

export function validUiId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value);
}

/** Host-owned canonical routes only; no URL/percent decoding or credential redirection. */
export function validateUiHostPath(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length > 2048 || value.trim() !== value || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/.test(value) ||
      value.split('/').some(segment => segment === '.' || segment === '..')) throw new Error('Invalid UI host path');
}

export function validateInteraction(input: InteractionInput): void {
  if (!input || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 8192) throw new Error('Invalid interaction prompt');
  if (input.kind === 'select') {
    if (!Array.isArray(input.options) || input.options.length < 1 || input.options.length > 100 ||
        new Set(input.options.map(option => option.id)).size !== input.options.length ||
        input.options.some(option => !validUiId(option.id) || typeof option.label !== 'string' || !option.label || option.label.length > 256)) throw new Error('Invalid interaction options');
  } else if (input.kind === 'input') {
    if (input.maxLength !== undefined && (!Number.isInteger(input.maxLength) || input.maxLength < 1 || input.maxLength > 65_536)) throw new Error('Invalid input limit');
  } else if (input.kind === 'notify') {
    if (input.level !== undefined && !['info', 'warning', 'error'].includes(input.level)) throw new Error('Invalid notification level');
  } else if (input.kind !== 'confirm') throw new Error('Unsupported interaction');
}

export function validInteractionAnswer(input: InteractionInput, answer: InteractionAnswer): boolean {
  if (!answer || typeof answer !== 'object') return false;
  if (answer.status === 'cancelled') return Object.keys(answer).length === 1;
  if (answer.status !== 'answered') return false;
  if (Object.keys(answer).some(key => key !== 'status' && key !== 'value')) return false;
  switch (input.kind) {
    case 'confirm': return typeof answer.value === 'boolean';
    case 'select': return typeof answer.value === 'string' && input.options.some(option => option.id === answer.value);
    case 'input': return typeof answer.value === 'string' && answer.value.length <= (input.maxLength ?? 8192);
    case 'notify': return answer.value === null;
  }
}
