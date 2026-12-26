import { translate, type DisplayLocale } from '../display-locale.js';
import type { PluginAdminAction, PluginAdminResult } from '@synax-ai/sdk';
import type { JsonObject } from '@cortx-ai/sdk';

export type ExtensionExecutor = (action: PluginAdminAction) => Promise<PluginAdminResult>;

/** Translate one user command into the existing Host contract; own no inventory. */
export async function executeExtensionCommand(input: string, execute: ExtensionExecutor, locale: DisplayLocale = 'en'): Promise<string> {
  const t = (key: string, values?: Record<string, string | number>) => translate(locale, key, values);
  const usage = t('extension.usage');
  let [verb, rest] = splitFirst(input);
  let expectedRevision: number | undefined;
  if (verb === '--revision') {
    const [revision, tail] = splitFirst(rest);
    if (!/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) throw new Error(t('extension.badRevision'));
    expectedRevision = Number(revision);
    [verb, rest] = splitFirst(tail);
  }
  let action: PluginAdminAction;
  switch (verb) {
    case 'list': if (rest) throw new Error(usage); action = { type: 'snapshot.get' }; break;
    case 'inspect': if (!rest) throw new Error(usage); action = { type: 'source.inspect', source: rest }; break;
    case 'install': if (!rest) throw new Error(usage); action = { type: 'plugin.install', source: rest, enabled: true }; break;
    case 'enable': case 'disable': case 'refresh': case 'retry': case 'uninstall':
      if (!rest || /\s/.test(rest)) throw new Error(usage);
      action = { type: `plugin.${verb}`, pluginId: rest }; break;
    case 'configure': {
      const [pluginId, json] = splitFirst(rest);
      let configuration: unknown;
      try { configuration = JSON.parse(json); } catch { throw new Error(t('extension.badConfig')); }
      if (!pluginId || !configuration || typeof configuration !== 'object' || Array.isArray(configuration)) throw new Error(t('extension.badConfig'));
      action = { type: 'plugin.configure', pluginId, configuration: configuration as JsonObject }; break;
    }
    case 'operation': {
      const [operation, operationId] = splitFirst(rest);
      if (!operationId || /\s/.test(operationId)) throw new Error(usage);
      if (operation === 'query' || operation === 'cancel') action = { type: `operation.${operation}`, operationId };
      else if (operation === 'wait') action = { type: 'operation.wait', operationId, timeoutMs: 1000 };
      else throw new Error(usage);
      break;
    }
    default: throw new Error(usage);
  }
  if (action.type.startsWith('plugin.')) {
    if (expectedRevision === undefined) {
      const snapshot = await execute({ type: 'snapshot.get' });
      if (!snapshot.ok) throw new Error(`${snapshot.error.code}: ${snapshot.error.message}`);
      if (snapshot.action !== 'snapshot.get' || !('watermark' in snapshot.data)) throw new Error(t('extension.invalidSnapshot'));
      expectedRevision = snapshot.data.desiredRevision;
    }
    action = { ...action, expectedRevision } as PluginAdminAction;
  } else if (expectedRevision !== undefined) throw new Error(t('extension.revisionOnly'));
  const result = await execute(action);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  if (result.action !== action.type) throw new Error(t('extension.unexpectedAction'));
  const data = result.data;
  if ('accepted' in data) {
    if (!data.accepted) throw new Error(t('extension.conflict', { revision: data.currentRevision }));
    return t('extension.accepted', { id: data.operationId, revision: data.desiredRevision });
  }
  if ('watermark' in data) {
    return [t('extension.list', { revision: data.desiredRevision }), ...Object.values(data.plugins).map(plugin =>
      `  ${plugin.id} · ${plugin.state}${plugin.degraded ? t('extension.degraded') : ''}${plugin.diagnostic ? ` · ${plugin.diagnostic.code}: ${plugin.diagnostic.message}` : ''}`)].join('\n');
  }
  if ('status' in data) return t('extension.operation', { id: data.id, status: data.status }) + (data.diagnostic ? ` · ${data.diagnostic.code}: ${data.diagnostic.message}` : '');
  if ('descriptors' in data) return t('extension.source', { id: data.id, name: data.name, version: data.version }) + '\n' + data.descriptors.map(item => `  ${item.canonicalId} · ${item.type}`).join('\n');
  if ('cancelled' in data) return t('extension.cancelled', { cancelled: String(data.cancelled) });
  throw new Error(t('extension.unexpectedResponse'));
}

function splitFirst(input: string): [string, string] {
  const trimmed = input.trim();
  const index = trimmed.search(/\s/);
  return index < 0 ? [trimmed, ''] : [trimmed.slice(0, index), trimmed.slice(index).trim()];
}
