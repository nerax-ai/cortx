import {
  createEmptyAgentRuntimeExtensions,
  type AgentRuntimeExtensions,
  type LanguageMessage,
  type SkillInfo,
} from '@cortx-ai/sdk';
import { parseInvocation, substituteArgs } from './substitute.js';
import { renderSkillSummary } from './render.js';
import { createSkillTool } from './tool.js';

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'object' && part !== null && 'type' in part && part.type === 'text' && typeof part.text === 'string') {
        return part.text;
      }
    }
  }
  return '';
}

function replaceLastMessage(messages: LanguageMessage[], lastIdx: number, last: Extract<LanguageMessage, { role: 'user' }>, newContent: string): LanguageMessage[] {
  let replaced = false;
  const content = Array.isArray(last.content) ? last.content.map((part) => {
    if (part.type !== 'text' || replaced) return part;
    replaced = true;
    return { ...part, text: newContent };
  }) : [{ type: 'text' as const, text: newContent }];
  return [...messages.slice(0, lastIdx), { ...last, content }];
}

export function createSkillExtensions(skills: SkillInfo[]): AgentRuntimeExtensions {
  const skillMap = new Map(skills.map(s => [s.name, s]));
  if (skillMap.size !== skills.length) throw new Error('Duplicate prompt resource invocation name');
  const extensions = createEmptyAgentRuntimeExtensions();
  extensions.tools.push(createSkillTool(skillMap, skills));
  extensions.systemTransforms.push({
    transformSystem(input) {
      const summary = renderSkillSummary(skills);
      if (!summary) return { system: input.system };
      return { system: input.system ? `${input.system}\n\n${summary}` : summary };
    },
  });
  extensions.messagesTransforms.push({
    async transformMessages(input) {
      const messages = input.messages;
      const lastIdx = messages.length - 1;
      const last = messages[lastIdx];
      if (!last || last.role !== 'user') return { messages };

      const content = extractTextContent(last.content);
      const parsed = parseInvocation(content);
      if (!parsed) return { messages };

      const skill = skillMap.get(parsed.skillName);
      if (!skill) {
        const visible = skills.filter((item) => item.userInvocable !== false);
        const available = visible.length > 20 ? visible.slice(0, 20).map(s => s.name).join(', ') + '...' : visible.map(s => s.name).join(', ');
        return {
          messages: replaceLastMessage(messages, lastIdx, last, `[Skill Error] Skill "${parsed.skillName}" not found. Available skills: ${available || 'none'}`),
        };
      }

      if (skill.userInvocable === false) {
        return { messages: replaceLastMessage(messages, lastIdx, last, `[Skill Error] Skill "${parsed.skillName}" is not user-invocable`) };
      }

      const expanded = substituteArgs(skill.content, parsed.argsString, parsed.positionalArgs);
      return { messages: replaceLastMessage(messages, lastIdx, last, expanded) };
    },
  });
  return extensions;
}
