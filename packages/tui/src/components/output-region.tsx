import { formatNumber, translate, useDisplayLocale, type DisplayLocale } from '../display-locale.js';
import { useSyncExternalStore, useCallback } from 'react';
import { Box, Text } from 'ink';
import type { TuiStore } from '../store.js';
import type { TuiState, TurnEntry } from '../types/tui-state.js';
import { parseMarkdown } from './markdown.js';
import { colors } from '../theme.js';
import type { TuiRegistry } from '../tui-registry.js';
import { ContributionContent } from './contribution-content.js';

const selectMessages = (s: TuiState) => s.messages;
const selectStatus = (s: TuiState) => s.status;
const selectError = (s: TuiState) => s.error;

export interface OutputRegionProps {
  store: TuiStore;
  setupPath?: string;
  registry?: TuiRegistry;
}

export function shouldShowThinking(currentThinking: string, currentText: string): boolean {
  return currentThinking.trim().length > 0 && currentText.trim().length === 0;
}

export function compactToolContent(content: string, maxLines = 3, locale: DisplayLocale = 'en'): string[] {
  const lines = content.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, maxLines), translate(locale, 'output.moreLines', { count: formatNumber(locale, lines.length - maxLines) })];
}

export interface OutputLine {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
}

function markdownLines(text: string): string[] {
  const lines: string[] = [];
  for (const block of parseMarkdown(text)) {
    switch (block.type) {
      case 'heading':
        lines.push(block.text);
        break;
      case 'code_block':
        if (block.language) lines.push(`\`\`\` ${block.language}`);
        lines.push(...block.code.split('\n').map((line) => `  ${line}`));
        if (block.language) lines.push('```');
        break;
      case 'unclosed_fence':
        lines.push(block.fence);
        if (block.content) lines.push(...block.content.split('\n'));
        break;
      case 'paragraph':
        lines.push(...block.text.split('\n'));
        break;
      case 'thematic_break':
        lines.push('─'.repeat(40));
        break;
      case 'unordered_list':
        lines.push(...block.items.map((item) => `  • ${item}`));
        break;
      case 'ordered_list':
        lines.push(...block.items.map((item, index) => `  ${block.startNumber + index}. ${item}`));
        break;
      case 'blockquote':
        lines.push(...block.text.split('\n').map((line) => `│ ${line}`));
        break;
    }
  }
  return lines;
}

function labelForRole(role: string, locale: DisplayLocale): { label: string; color: string | undefined } {
  if (role === 'user') return { label: translate(locale, 'output.you'), color: colors.userMessage };
  if (role === 'tool') return { label: translate(locale, 'output.tool'), color: colors.muted };
  return { label: 'cortx', color: colors.prompt };
}

export function turnToLines(turn: TurnEntry, locale: DisplayLocale = 'en'): OutputLine[] {
  const label = labelForRole(turn.role, locale);
  const duration = turn.duration && turn.duration > 0.1 ? ` ${new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(turn.duration)}s` : '';
  const lines: OutputLine[] = [{ text: `${label.label}${duration}`, color: label.color, bold: true }];

  if (turn.role === 'tool') {
    lines.push(...compactToolContent(turn.content, 3, locale).map((line) => ({ text: `  ${line}`, dim: true })));
    return lines;
  }

  const contentLines = turn.role === 'assistant' ? markdownLines(turn.content) : turn.content.split('\n');
  lines.push(...contentLines.map((line) => ({ text: `  ${line}` })));
  return lines;
}

export function buildOutputLines(input: {
  turns: TurnEntry[];
  showThinking: boolean;
  currentText: string;
  locale?: DisplayLocale;
}): OutputLine[] {
  const lines: OutputLine[] = [];
  for (const turn of input.turns) {
    if (lines.length > 0) lines.push({ text: '' });
    lines.push(...turnToLines(turn, input.locale));
  }
  if (input.showThinking) {
    if (lines.length > 0) lines.push({ text: '' });
    lines.push({ text: translate(input.locale, 'output.thinking'), color: colors.thinking, dim: true });
  }
  if (input.currentText) {
    if (lines.length > 0) lines.push({ text: '' });
    lines.push({ text: 'cortx', color: colors.prompt, bold: true });
    lines.push(...markdownLines(input.currentText).map((line) => ({ text: `  ${line}` })));
  }
  return lines;
}

export function OutputRegion({ store, registry, setupPath }: OutputRegionProps) {
  const locale = useDisplayLocale();
  const messages = useSyncExternalStore(
    useCallback((listener) => store.select(selectMessages).subscribe(listener), [store]),
    useCallback(() => store.select(selectMessages).get(), [store]),
  );
  const status = useSyncExternalStore(
    useCallback((listener) => store.select(selectStatus).subscribe(listener), [store]),
    useCallback(() => store.select(selectStatus).get(), [store]),
  );
  const error = useSyncExternalStore(
    useCallback(listener => store.select(selectError).subscribe(listener), [store]),
    useCallback(() => store.select(selectError).get(), [store]),
  );
  const showThinking = shouldShowThinking(messages.currentThinking, messages.currentText);
  const hasContent = messages.turns.length > 0 || showThinking || messages.currentText || status === 'running' || error;

  if (!hasContent) {
    return (
      <Box paddingX={1} marginTop={1}>
        <Text dimColor>{setupPath ? translate(locale, 'setup.hint', { path: setupPath }) : translate(locale, 'output.empty')}</Text>
      </Box>
    );
  }

  const allLines = buildOutputLines({
    turns: [],
    showThinking,
    currentText: '',
    locale,
  });

  return (
    <Box flexDirection="column" paddingX={1} flexShrink={0}>
      {error && <Text color={colors.toolError}>{error}</Text>}
      {messages.turns.map((turn, index) => {
        const fallback = <Box flexDirection="column">{turnToLines(turn, locale).map((line, lineIndex) => <Text key={lineIndex} color={line.color} dimColor={line.dim} bold={line.bold}>{line.text || ' '}</Text>)}</Box>;
        return <Box key={index} flexDirection="column" marginBottom={1}>{turn.role === 'assistant'
          ? <ContributionContent registry={registry} event={{ type: 'text', content: turn.content }} fallback={fallback} />
          : fallback}</Box>;
      })}
      {allLines.map((line, index) => (
        <Text key={index} color={line.color} dimColor={line.dim} bold={line.bold}>
          {line.text || ' '}
        </Text>
      ))}
      {messages.currentText && <ContributionContent registry={registry} event={{ type: 'text', content: messages.currentText }} fallback={
        <Box flexDirection="column">{markdownLines(messages.currentText).map((line, index) => <Text key={index}>{line}</Text>)}</Box>
      } />}
    </Box>
  );
}
