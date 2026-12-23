import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

export type DiscoveredActionKind =
  'agent-tool' | 'plugin-admin-action' | 'server-route' | 'web-api' | 'web-controller' | 'web-route' | 'web-ui';

export interface DiscoveredAction {
  key: string;
  kind: DiscoveredActionKind;
  source: string;
}

const UI_EVENT_ATTRIBUTES = new Set([
  'onChange',
  'onClick',
  'onKeyDown',
  'onMouseDown',
  'onOpenChange',
  'onScroll',
  'onSubmit',
  'onValueChange',
]);

export function discoverCurrentActions(repositoryRoot = resolve(import.meta.dir, '..')): DiscoveredAction[] {
  return [
    ...discoverServerRoutes(repositoryRoot),
    ...discoverClassMethods(repositoryRoot, 'packages/client/src/session/api-client.ts', 'CortxApiClient', 'web-api'),
    ...discoverClassMethods(
      repositoryRoot,
      'packages/client/src/session/controller.ts',
      'SessionController',
      'web-controller',
    ),
    ...discoverWebUiActions(repositoryRoot),
    ...discoverAgentTools(repositoryRoot),
    ...discoverPluginAdminActions(repositoryRoot),
    {
      key: 'web-route:GET:/*',
      kind: 'web-route' as const,
      source: 'packages/web/index.html',
    },
  ].sort((left, right) => left.key.localeCompare(right.key));
}

function discoverServerRoutes(repositoryRoot: string): DiscoveredAction[] {
  const root = join(repositoryRoot, 'packages/server/src');
  const actions: DiscoveredAction[] = [];
  for (const path of walk(root).filter((candidate) => candidate.endsWith('.ts'))) {
    const source = readFileSync(path, 'utf8');
    for (const match of source.matchAll(/app\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g)) {
      actions.push({
        key: `server:${match[1]!.toUpperCase()}:${match[2]}`,
        kind: 'server-route',
        source: relative(repositoryRoot, path),
      });
    }
  }
  return actions;
}

function discoverClassMethods(
  repositoryRoot: string,
  sourcePath: string,
  className: string,
  kind: 'web-api' | 'web-controller',
): DiscoveredAction[] {
  const path = join(repositoryRoot, sourcePath);
  const sourceFile = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const actions: DiscoveredAction[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name?.text === className) {
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !member.name || !ts.isIdentifier(member.name)) continue;
        if (member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword)) continue;
        actions.push({
          key: `${kind}:${className}.${member.name.text}`,
          kind,
          source: sourcePath,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return actions;
}

function discoverWebUiActions(repositoryRoot: string): DiscoveredAction[] {
  const root = join(repositoryRoot, 'packages/web/src');
  const actions: DiscoveredAction[] = [];
  const occurrences = new Map<string, number>();
  for (const path of walk(root).filter((candidate) => candidate.endsWith('.tsx'))) {
    const sourceFile = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const sourcePath = relative(repositoryRoot, path);
    const visit = (node: ts.Node): void => {
      if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && UI_EVENT_ATTRIBUTES.has(node.name.text)) {
        const opening = node.parent.parent;
        const tag =
          ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening)
            ? opening.tagName.getText(sourceFile)
            : 'unknown';
        const expression = normalizeSource(node.initializer?.getText(sourceFile) ?? 'boolean');
        const signature = `${sourcePath}\0${tag}\0${node.name.text}\0${expression}`;
        const digest = createHash('sha256').update(signature).digest('hex').slice(0, 12);
        const occurrenceBase = `web-ui:${sourcePath}:${tag}:${node.name.text}:${digest}`;
        const occurrence = (occurrences.get(occurrenceBase) ?? 0) + 1;
        occurrences.set(occurrenceBase, occurrence);
        actions.push({
          key: `${occurrenceBase}:${occurrence}`,
          kind: 'web-ui',
          source: sourcePath,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return actions;
}

function discoverAgentTools(repositoryRoot: string): DiscoveredAction[] {
  const sourcePaths = [
    'packages/runtime/src/capabilities/skills/tool.ts',
    'packages/runtime/src/capabilities/sub-agent/tool.ts',
    '../cortx-plugins/workspace-tools/src/bash.ts',
    '../cortx-plugins/workspace-tools/src/edit.ts',
    '../cortx-plugins/workspace-tools/src/find.ts',
    '../cortx-plugins/workspace-tools/src/grep.ts',
    '../cortx-plugins/workspace-tools/src/ls.ts',
    '../cortx-plugins/workspace-tools/src/read.ts',
    '../cortx-plugins/workspace-tools/src/write.ts',
  ];
  const actions: DiscoveredAction[] = [];
  for (const sourcePath of sourcePaths) {
    const path = resolve(repositoryRoot, sourcePath);
    if (!existsSync(path)) continue;
    const name = readFileSync(path, 'utf8').match(/\bname:\s*['"]([^'"]+)['"]/)?.[1];
    if (name) actions.push({ key: `agent-tool:${name}`, kind: 'agent-tool', source: sourcePath });
  }
  return actions;
}

function discoverPluginAdminActions(repositoryRoot: string): DiscoveredAction[] {
  const sourcePath = '../synax/packages/sdk/src/common/plugin-admin.ts';
  const path = resolve(repositoryRoot, sourcePath);
  if (!existsSync(path)) return [];
  const source = readFileSync(path, 'utf8');
  const union = source.match(/export type PluginAdminAction\s*=([\s\S]*?);\n/)?.[1] ?? '';
  return [...union.matchAll(/type:\s*['"]([^'"]+)['"]/g)].map((match) => ({
    key: `plugin-admin:${match[1]}`,
    kind: 'plugin-admin-action' as const,
    source: sourcePath,
  }));
}

function walk(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function normalizeSource(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

if (import.meta.main) {
  for (const action of discoverCurrentActions()) console.log(`${action.key}\t${action.source}`);
}
