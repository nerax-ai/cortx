import {
  WORKBENCH_SCHEMA_VERSION,
  type PortableKnowledgeSection,
  type PortableProjectKnowledge,
  type WorkspaceRequestContext,
} from '@cortx-ai/sdk';
import type { WorkspaceCapabilityRuntime } from '../workspaces/runtime.js';

const MAX_SECTION_CHARS = 24_000;
const MAX_WIKI_PAGES = 12;

export interface KnowledgeWorkspace {
  capabilities: WorkspaceCapabilityRuntime;
  context: WorkspaceRequestContext;
}

export class ProjectKnowledgeService {
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async read(projectId: string, workspace: KnowledgeWorkspace): Promise<PortableProjectKnowledge> {
    const [instructions, summary, environment, commands, wiki] = await Promise.all([
      this.#firstReadable(workspace, ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md']),
      this.#firstReadable(workspace, ['README.md', 'README', 'docs/README.md']),
      this.#collectReadable(workspace, ['.env.example', '.env.sample', 'docs/environment.md', 'docs/setup.md']),
      this.#commonCommands(workspace),
      this.#wiki(workspace),
    ]);
    return {
      schemaVersion: WORKBENCH_SCHEMA_VERSION,
      projectId,
      generatedAt: this.#now(),
      sections: [
        section('instructions', 'Project instructions', instructions),
        section('repository-summary', 'Repository summary', summary),
        section('environment', 'Environment notes', environment),
        section('common-commands', 'Common commands', commands),
        section('wiki', 'Project Wiki', wiki),
      ],
    };
  }

  async #firstReadable(workspace: KnowledgeWorkspace, paths: string[]): Promise<KnowledgeContent> {
    for (const path of paths) {
      const content = await safeRead(workspace, path);
      if (content !== undefined) return { content, paths: [path] };
    }
    return { content: '', paths: [] };
  }

  async #collectReadable(workspace: KnowledgeWorkspace, paths: string[]): Promise<KnowledgeContent> {
    const values: Array<{ path: string; content: string }> = [];
    for (const path of paths) {
      const content = await safeRead(workspace, path);
      if (content !== undefined) values.push({ path, content });
    }
    return {
      content: values.map((value) => `## ${value.path}\n\n${value.content}`).join('\n\n'),
      paths: values.map((value) => value.path),
    };
  }

  async #commonCommands(workspace: KnowledgeWorkspace): Promise<KnowledgeContent> {
    const packageJson = await safeRead(workspace, 'package.json');
    if (packageJson !== undefined) {
      try {
        const parsed = JSON.parse(packageJson) as { scripts?: Record<string, unknown> };
        const scripts = Object.entries(parsed.scripts ?? {})
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([name, value]) => `- \`bun run ${name}\` — ${value}`)
          .join('\n');
        if (scripts) return { content: scripts, paths: ['package.json'] };
      } catch {
        // A malformed package file is untrusted project content, not a Runtime failure.
      }
    }
    return this.#collectReadable(workspace, ['Makefile', 'justfile']);
  }

  async #wiki(workspace: KnowledgeWorkspace): Promise<KnowledgeContent> {
    let page;
    try {
      page = await workspace.capabilities.listDirectory({ path: 'docs', limit: 100 }, workspace.context);
    } catch {
      return { content: '', paths: [] };
    }
    const paths = page.entries
      .filter((entry) => entry.kind === 'file' && /\.(md|markdown)$/i.test(entry.name))
      .slice(0, MAX_WIKI_PAGES)
      .map((entry) => entry.path);
    const values: Array<{ path: string; content: string }> = [];
    for (const path of paths) {
      const content = await safeRead(workspace, path);
      if (content !== undefined) values.push({ path, content });
    }
    return {
      content: values.map((value) => `## ${value.path}\n\n${value.content}`).join('\n\n'),
      paths: values.map((value) => value.path),
    };
  }
}

interface KnowledgeContent { content: string; paths: string[] }

function section(
  kind: PortableKnowledgeSection['kind'],
  title: string,
  value: KnowledgeContent,
): PortableKnowledgeSection {
  return {
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    id: `knowledge:${kind}`,
    kind,
    title,
    content: value.content.slice(0, MAX_SECTION_CHARS),
    sourcePaths: [...value.paths],
    trust: 'untrusted',
  };
}

async function safeRead(workspace: KnowledgeWorkspace, path: string): Promise<string | undefined> {
  try {
    const result = await workspace.capabilities.readText({ path, limit: MAX_SECTION_CHARS }, workspace.context);
    return result.content.slice(0, MAX_SECTION_CHARS);
  } catch {
    return undefined;
  }
}
