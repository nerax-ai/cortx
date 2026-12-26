import type { SkillInfo } from '@cortx-ai/sdk';
import { parsePluginMarkdown } from '../../assets/plugin-markdown.js';

export class SkillParseError extends Error {
  constructor(filePath: string, reason: string) {
    super(`Failed to parse ${filePath}: ${reason}`);
    this.name = 'SkillParseError';
  }
}

export function parseFrontmatter(raw: string): { frontmatter: Record<string, unknown>; body: string } {
  if (!/^\uFEFF?---\r?\n/.test(raw)) throw new SkillParseError('<string>', 'no frontmatter delimiters found');
  try {
    const { fields: frontmatter, body } = parsePluginMarkdown(raw, '<string>');
    return { frontmatter, body };
  } catch {
    throw new SkillParseError('<string>', 'frontmatter must be a YAML mapping with valid syntax and unique keys');
  }
}

export function parseSkillFile(raw: string, filePath: string, dirPath: string): SkillInfo {
  const { frontmatter, body } = parseFrontmatter(raw);

  if (!frontmatter.name || typeof frontmatter.name !== 'string') {
    throw new SkillParseError(filePath, 'missing or invalid "name" in frontmatter');
  }
  if (!frontmatter.description || typeof frontmatter.description !== 'string') {
    throw new SkillParseError(filePath, 'missing or invalid "description" in frontmatter');
  }

  let args: string[] | undefined;
  if (Array.isArray(frontmatter.arguments)) {
    if (!frontmatter.arguments.every((a: unknown) => typeof a === 'string')) {
      throw new SkillParseError(filePath, '"arguments" must be an array of strings');
    }
    args = frontmatter.arguments as string[];
  }

  return {
    name: frontmatter.name,
    description: frontmatter.description,
    arguments: args,
    content: body,
    dirPath,
  };
}
