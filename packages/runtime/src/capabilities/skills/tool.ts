import type { Tool, ToolContext, ToolResult } from '@cortx-ai/sdk';
import type { SkillInfo } from '@cortx-ai/sdk';
import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

export function createSkillTool(skillMap: Map<string, SkillInfo>, skills: SkillInfo[]): Tool {
  return {
    name: 'skill',
    description: 'Load a skill\'s full instructions by name. Call this only when the user\'s task clearly matches a listed skill description or the user explicitly names that skill. Never call it merely to satisfy a generic request to use any tool; use an ordinary task tool instead.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The skill name to load' },
      },
      required: ['name'],
    },
    async execute(input: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
      if (typeof input.name !== 'string') return { success: false, error: 'Skill name must be a string' };
      const name = input.name;
      const skill = skillMap.get(name);
      if (!skill || skill.modelInvocable === false) {
        const visible = skills.filter((item) => item.modelInvocable !== false);
        const available = visible.length > 20 ? visible.slice(0, 20).map(s => s.name).join(', ') + '...' : visible.map(s => s.name).join(', ');
        return { success: false, error: `Skill "${name}" not found. Available: ${available}` };
      }

      let output = `# Skill: ${skill.name}\n\n${skill.content}`;

      try {
        const companionFiles = await listCompanionFiles(skill.dirPath);
        if (companionFiles.length) {
          output += `\n\n## Companion Files\n${companionFiles.map(f => `- ${f}`).join('\n')}`;
        }
      } catch {
        // Directory may not be accessible
      }

      return { success: true, output };
    },
  };
}

async function listCompanionFiles(dirPath: string, maxFiles = 10): Promise<string[]> {
  const results: string[] = [];
  let count = 0;

  async function walk(dir: string, depth: number) {
    if (depth > 3 || count >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      if (count >= maxFiles) break;
      if (entry.name === 'SKILL.md' || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isFile()) {
        results.push(relative(dirPath, full));
        count++;
      } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
        await walk(full, depth + 1);
      }
    }
  }

  await walk(dirPath, 0);
  return results;
}
