import { basename, dirname, extname, relative, sep } from 'node:path';
import { stat } from 'node:fs/promises';
import { PluginFiles } from './plugin-files.js';
import { hookDeclarationProblems } from './hook-protocol.js';
import {
  diagnoseFields,
  identifier,
  optionalText,
  parsePluginMarkdown,
  record,
  stringList,
  type PluginDiagnostic,
} from './plugin-markdown.js';

export type { PluginDiagnostic } from './plugin-markdown.js';
export type AgentPluginFormat = 'portable' | 'codex' | 'claude';
interface ResourceIdentity {
  id: string;
  name: string;
  path: string;
}
export interface PluginPromptResource extends ResourceIdentity {
  kind: 'skill' | 'command';
  body: string;
  description?: string;
  requestedTools?: string[];
  modelInvocable: boolean;
  userInvocable: boolean;
}
export interface PluginAgentResource extends ResourceIdentity {
  kind: 'agent';
  systemPrompt: string;
  description?: string;
  model?: string;
  requestedTools?: string[];
  disallowedTools?: string[];
  skills?: string[];
  maxTurns?: number;
}
export interface PluginHookResource extends ResourceIdentity {
  kind: 'hook';
  event: string;
  /** Declaration order, independent of the stable resource identity. */
  order: number;
  matcher?: string;
  /** Parser support only, never execution authorization or installation trust. */
  executable: boolean;
  declaration: Record<string, unknown>;
}
export interface PluginMcpResource extends ResourceIdentity {
  kind: 'mcp';
  declaration: Record<string, unknown>;
}
export type AgentPluginResource = PluginPromptResource | PluginAgentResource | PluginHookResource | PluginMcpResource;
export interface AgentPlugin {
  name: string;
  version?: string;
  description?: string;
  path: string;
  manifestPath: string;
  format: AgentPluginFormat;
  resources: AgentPluginResource[];
  diagnostics: PluginDiagnostic[];
}

const manifests = [
  ['plugin.json', 'portable'],
  ['.codex-plugin/plugin.json', 'codex'],
  ['.claude-plugin/plugin.json', 'claude'],
] as const;
const hookEvents = new Set([
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
]);
const hookTypes = new Set(['command', 'http', 'prompt', 'agent', 'mcp_tool']);

/** Read declarations only. No installation, trust, process, or runtime activation side effects. */
export async function resolveAgentPlugin(directory: string): Promise<AgentPlugin> {
  const files = await PluginFiles.open(directory);
  const present = [];
  for (const candidate of manifests) if (await files.exists(candidate[0])) present.push(candidate);
  const selected = present[0];
  if (!selected)
    throw new Error(
      'Plugin manifest not found: expected plugin.json, .codex-plugin/plugin.json or .claude-plugin/plugin.json',
    );
  const [manifestFile, format] = selected;
  const manifest = record(await files.json(manifestFile), 'Plugin manifest');
  const name = identifier(optionalText(manifest.name, 'Plugin.name') ?? '', 'Plugin.name');
  const diagnostics: PluginDiagnostic[] = [];
  for (const [path] of present.slice(1))
    diagnostics.push({ code: 'shadowed_manifest', path, message: `Manifest not used; ${manifestFile} has precedence` });
  diagnoseFields(
    manifest,
    [
      'name',
      'version',
      'description',
      'author',
      'homepage',
      'repository',
      'license',
      'keywords',
      'metadata',
      'interface',
      'skills',
      'commands',
      'agents',
      'hooks',
      'mcpServers',
    ],
    manifestFile,
    diagnostics,
  );
  const resources: AgentPluginResource[] = [];
  const identities = new Set<string>();
  const sourceIdentities = new Set<string>();
  function add(resource: AgentPluginResource) {
    if (identities.has(resource.id)) throw new Error(`Duplicate Plugin resource: ${resource.id}`);
    identities.add(resource.id);
    resources.push(resource);
  }

  async function componentPaths(field: 'skills' | 'commands' | 'agents'): Promise<string[]> {
    const value = manifest[field];
    const paths = value === undefined ? [] : typeof value === 'string' ? [value] : value;
    if (!Array.isArray(paths) || !paths.every((item) => typeof item === 'string'))
      throw new Error(`Plugin.${field} must be a path or path array`);
    const hasDefault = await files.exists(field);
    const additive = field === 'skills' && format === 'claude';
    if (
      value !== undefined &&
      hasDefault &&
      !additive &&
      !paths.some((path) => path.replace(/^\.\//, '').startsWith(`${field}/`) || path.replace(/^\.\//, '') === field)
    ) {
      diagnostics.push({
        code: 'default_overridden',
        path: field,
        field,
        message: 'Manifest paths replace the default resource directory',
      });
    }
    const all = (value === undefined || additive) && hasDefault ? [field, ...paths] : paths;
    if (field === 'skills' && value === undefined && !hasDefault && (await files.exists('SKILL.md')))
      all.push('SKILL.md');
    const unique = new Set<string>();
    for (const path of all) unique.add(await files.path(path));
    // Choose the outermost canonical root before discovery. Aliases and array
    // order must not change the namespace assigned to the same file.
    const roots: string[] = [];
    for (const path of [...unique].sort()) {
      if (!roots.some((root) => path.startsWith(`${root}${sep}`))) roots.push(path);
    }
    return roots.map((path) => relative(files.root, path) || '.');
  }

  for (const [field, kind] of [
    ['skills', 'skill'],
    ['commands', 'command'],
    ['agents', 'agent'],
  ] as const) {
    for (const base of await componentPaths(field)) {
      const baseInfo = await stat(await files.path(base));
      const scope = baseInfo.isDirectory() ? base : dirname(base);
      const paths = await files.files(base, (path) =>
        kind === 'skill' ? basename(path) === 'SKILL.md' : extname(path).toLowerCase() === '.md',
      );
      for (const path of paths) {
        const absolute = await files.path(path);
        if (sourceIdentities.has(`${kind}:${absolute}`)) continue;
        sourceIdentities.add(`${kind}:${absolute}`);
        const { fields, body } = parsePluginMarkdown(await files.text(path), path);
        if (!body.trim()) throw new Error(`Empty Plugin resource: ${path}`);
        const relativeName = relative(scope, kind === 'skill' ? dirname(path) : path)
          .split(sep)
          .filter(Boolean);
        if (kind !== 'skill') relativeName[relativeName.length - 1] = basename(path, extname(path));
        const fallback = kind === 'skill' ? basename(dirname(path)) : basename(path, extname(path));
        const leaf = identifier(
          optionalText(fields.name, `${path}.name`) ?? (fallback === '.' ? name : fallback),
          'resource',
        );
        const resourceName = [
          ...relativeName.slice(0, -1).map((part) => identifier(part, 'resource namespace')),
          leaf,
        ].join(':');
        const identity = { id: `${name}:${kind}:${resourceName}`, name: resourceName, path: absolute };
        const description = optionalText(fields.description, `${path}.description`);
        if (kind === 'agent') {
          diagnoseFields(
            fields,
            ['name', 'description', 'model', 'tools', 'disallowedTools', 'skills', 'maxTurns'],
            path,
            diagnostics,
          );
          if (
            fields.maxTurns !== undefined &&
            (!Number.isSafeInteger(fields.maxTurns) || (fields.maxTurns as number) < 1)
          )
            throw new Error(`Invalid Agent maxTurns: ${path}`);
          add({
            ...identity,
            kind,
            systemPrompt: body,
            description,
            model: optionalText(fields.model, `${path}.model`),
            requestedTools: stringList(fields.tools, `${path}.tools`),
            disallowedTools: stringList(fields.disallowedTools, `${path}.disallowedTools`),
            skills: stringList(fields.skills, `${path}.skills`),
            maxTurns: fields.maxTurns as number | undefined,
          });
        } else {
          diagnoseFields(
            fields,
            ['name', 'description', 'allowed-tools', 'disable-model-invocation', 'user-invocable'],
            path,
            diagnostics,
          );
          const boolean = (key: string, fallback: boolean): boolean => {
            if (fields[key] === undefined) return fallback;
            if (typeof fields[key] !== 'boolean') throw new Error(`Invalid Plugin boolean field ${key}: ${path}`);
            return fields[key];
          };
          add({
            ...identity,
            kind,
            body,
            description,
            requestedTools: stringList(fields['allowed-tools'], `${path}.allowed-tools`),
            modelInvocable: !boolean('disable-model-invocation', false),
            userInvocable: boolean('user-invocable', true),
          });
        }
      }
    }
  }

  async function configs(field: 'hooks' | 'mcpServers', defaultFile: string) {
    const values =
      manifest[field] === undefined
        ? []
        : Array.isArray(manifest[field])
          ? (manifest[field] as unknown[])
          : [manifest[field]];
    const hasDefault = await files.exists(defaultFile);
    const overridden = field === 'hooks' && format === 'codex' && manifest[field] !== undefined;
    const defaults = hasDefault && !overridden ? [defaultFile] : [];
    if (hasDefault && overridden)
      diagnostics.push({
        code: 'default_overridden',
        path: defaultFile,
        field,
        message: 'Codex manifest hooks replace automatic default-file discovery',
      });
    const seen = new Set<string>();
    const result: Array<{ path: string; key: string; value: Record<string, unknown> }> = [];
    let inlineIndex = 0;
    for (const value of [...defaults, ...values]) {
      if (typeof value === 'string') {
        const key = await files.path(value);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({
          path: value,
          key: `file:${relative(files.root, key).split(sep).join('/')}`,
          value: record(await files.json(value), `Plugin ${field}`),
        });
      } else {
        if (field === 'hooks' && format === 'claude' && Object.hasOwn(record(value, `Plugin ${field}`), 'hooks'))
          diagnostics.push({
            code: 'nonstandard_hook_shape',
            path: manifestFile,
            field,
            message: 'Legacy wrapped Claude inline hooks are accepted; migrate to the direct event map',
          });
        result.push({
          path: manifestFile,
          key: `inline:${manifestFile}:${inlineIndex++}`,
          value:
            field === 'hooks' && format === 'claude' && !Object.hasOwn(record(value, `Plugin ${field}`), 'hooks')
              ? { hooks: record(value, `Plugin ${field}`) }
              : record(value, `Plugin ${field}`),
        });
      }
    }
    return result;
  }

  let hookOrder = 0;
  for (const config of await configs('hooks', 'hooks/hooks.json')) {
    diagnoseFields(config.value, ['hooks', '$schema'], config.path, diagnostics);
    const events = record(config.value.hooks, 'Plugin hooks.hooks');
    for (const [event, matchers] of Object.entries(events)) {
      if (!hookEvents.has(event))
        diagnostics.push({
          code: 'unsupported_hook_event',
          path: config.path,
          field: event,
          message: 'Hook event has no declared Cortx runtime mapping',
        });
      if (!Array.isArray(matchers)) throw new Error(`Hook event must contain matchers: ${event}`);
      for (const [matcherIndex, value] of matchers.entries()) {
        const match = record(value, 'Hook matcher');
        diagnoseFields(match, ['matcher', 'hooks'], config.path, diagnostics);
        const matcher = optionalText(match.matcher, 'Hook matcher');
        if (!Array.isArray(match.hooks)) throw new Error('Hook matcher.hooks must be an array');
        for (const [hookIndex, raw] of match.hooks.entries()) {
          const declaration = record(raw, 'Hook declaration');
          const type = optionalText(declaration.type, 'Hook type');
          if (!type || !hookTypes.has(type))
            diagnostics.push({
              code: 'unsupported_hook_type',
              path: config.path,
              field: 'type',
              message: 'Hook type has no declared Cortx executor',
            });
          else validateHook(declaration, type, config.path, diagnostics);
          const problems = hookDeclarationProblems(event, declaration, matcher);
          const unknownMatcherFields = Object.keys(match).filter((key) => key !== 'matcher' && key !== 'hooks');
          const unknownConfigFields = Object.keys(config.value).filter((key) => key !== 'hooks' && key !== '$schema');
          for (const field of [...problems, ...unknownMatcherFields, ...unknownConfigFields]) {
            const diagnostic = {
              code: 'unsupported_hook_control',
              path: config.path,
              field,
              message: 'Hook is non-executable because this control has no supported runtime semantics',
            };
            const existing = diagnostics.find((d) => d.path === config.path && d.field === field);
            if (existing?.code === 'unsupported_field') Object.assign(existing, diagnostic);
            else if (existing) continue; // Preserve the established, more specific type/event diagnostic.
            else diagnostics.push(diagnostic);
          }
          const hookName = `${event}:${encodeURIComponent(config.key)}:${matcherIndex}:${hookIndex}`;
          add({
            kind: 'hook',
            id: `${name}:hook:${hookName}`,
            name: hookName,
            path: await files.path(config.path),
            event,
            order: hookOrder++,
            matcher,
            executable: problems.length === 0 && unknownMatcherFields.length === 0 && unknownConfigFields.length === 0,
            declaration,
          });
        }
      }
    }
  }

  for (const config of await configs('mcpServers', '.mcp.json')) {
    const servers = 'mcpServers' in config.value ? record(config.value.mcpServers, 'MCP servers') : config.value;
    for (const [serverName, raw] of Object.entries(servers)) {
      identifier(serverName, 'MCP server');
      const declaration = record(raw, 'MCP server');
      const type = declaration.type ?? (declaration.command ? 'stdio' : declaration.url ? 'http' : undefined);
      if (!['stdio', 'http', 'sse'].includes(type as string))
        diagnostics.push({
          code: 'unsupported_mcp_transport',
          path: config.path,
          field: 'type',
          message: 'MCP transport is not supported',
        });
      else validateMcp(declaration, type as string, config.path, diagnostics);
      add({
        kind: 'mcp',
        id: `${name}:mcp:${serverName}`,
        name: serverName,
        path: await files.path(config.path),
        declaration,
      });
    }
  }
  return {
    name,
    version: optionalText(manifest.version, 'Plugin.version'),
    description: optionalText(manifest.description, 'Plugin.description'),
    path: files.root,
    manifestPath: await files.path(manifestFile),
    format,
    resources: resources.sort((a, b) => a.id.localeCompare(b.id)),
    diagnostics,
  };
}

function requiredText(value: unknown, label: string): void {
  if (optionalText(value, label) === undefined) throw new Error(`${label} is required`);
}

function stringArray(value: unknown, label: string): void {
  if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) {
    throw new Error(`${label} must be an array of strings`);
  }
}

function stringMap(value: unknown, label: string): void {
  if (value !== undefined && Object.values(record(value, label)).some((item) => typeof item !== 'string')) {
    throw new Error(`${label} must contain string values`);
  }
}

function validateHook(
  declaration: Record<string, unknown>,
  type: string,
  path: string,
  diagnostics: PluginDiagnostic[],
): void {
  const common = ['type', 'timeout', 'statusMessage', 'once'];
  const fields: Record<string, string[]> = {
    command: ['command', 'args', 'async'],
    http: ['url', 'headers', 'allowedEnvVars'],
    prompt: ['prompt', 'model'],
    agent: ['prompt', 'model'],
    mcp_tool: ['server', 'tool', 'input'],
  };
  diagnoseFields(declaration, [...common, ...fields[type]!], path, diagnostics);
  for (const key of ['async', 'once']) {
    if (declaration[key] !== undefined && typeof declaration[key] !== 'boolean')
      throw new Error(`Hook.${key} must be a boolean`);
  }
  if (
    declaration.timeout !== undefined &&
    (typeof declaration.timeout !== 'number' || !Number.isFinite(declaration.timeout) || declaration.timeout <= 0)
  ) {
    throw new Error('Hook.timeout must be a positive finite number');
  }
  optionalText(declaration.statusMessage, 'Hook.statusMessage');
  optionalText(declaration.model, 'Hook.model');
  if (type === 'command') {
    requiredText(declaration.command, 'Hook.command');
    stringArray(declaration.args, 'Hook.args');
  } else if (type === 'http') {
    requiredText(declaration.url, 'Hook.url');
    stringMap(declaration.headers, 'Hook.headers');
    stringArray(declaration.allowedEnvVars, 'Hook.allowedEnvVars');
  } else if (type === 'mcp_tool') {
    requiredText(declaration.server, 'Hook.server');
    requiredText(declaration.tool, 'Hook.tool');
    if (declaration.input !== undefined) record(declaration.input, 'Hook.input');
  } else requiredText(declaration.prompt, 'Hook.prompt');
}

function validateMcp(
  declaration: Record<string, unknown>,
  type: string,
  path: string,
  diagnostics: PluginDiagnostic[],
): void {
  const fields = type === 'stdio' ? ['command', 'args', 'env'] : ['url', 'headers'];
  diagnoseFields(declaration, ['type', ...fields], path, diagnostics);
  if (type === 'stdio') {
    requiredText(declaration.command, 'MCP.command');
    if (declaration.url !== undefined) throw new Error('MCP stdio cannot also declare a URL');
    stringArray(declaration.args, 'MCP.args');
    stringMap(declaration.env, 'MCP.env');
  } else {
    requiredText(declaration.url, 'MCP.url');
    if (declaration.command !== undefined) throw new Error('MCP remote transport cannot also declare a command');
    stringMap(declaration.headers, 'MCP.headers');
  }
}
