import { removeLastCharacter } from '../text-input.js';
import { translate, useDisplayLocale } from '../display-locale.js';
/**
 * Agent picker overlay.
 *
 * Selects an installed Markdown Agent without starting a run.
 */

import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { TuiAgentInfo } from '../runtime-session.js';

export function filterAgents(specs: TuiAgentInfo[], filter: string): TuiAgentInfo[] {
  const needle = filter.trim().toLowerCase();
  if (!needle) return specs;
  return specs.filter((spec) =>
    [
      spec.name,
      spec.plugin,
      spec.id,
      spec.description,
      spec.model,
    ]
      .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle)),
  );
}

export function moveAgentSelection(currentIndex: number, direction: 'up' | 'down', itemCount: number): number {
  if (itemCount === 0) return -1;
  if (direction === 'up') return currentIndex <= 0 ? itemCount - 1 : currentIndex - 1;
  return currentIndex >= itemCount - 1 ? 0 : currentIndex + 1;
}

export function truncateAgentText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function agentModeLabel(spec: TuiAgentInfo, locale: import('../display-locale.js').DisplayLocale = 'en'): string {
  return spec.model ?? translate(locale, 'picker.hostModel');
}

export function agentVisibleWindow(
  itemCount: number,
  selectedIndex: number,
  maxRows = 10,
): { start: number; selected: number } {
  if (itemCount === 0) return { start: 0, selected: -1 };
  const safeIndex = Math.min(Math.max(0, selectedIndex), itemCount - 1);
  const rowCount = Math.max(1, maxRows);
  const start = safeIndex >= rowCount ? safeIndex - rowCount + 1 : 0;
  return { start, selected: safeIndex - start };
}

export interface AgentPickerProps {
  specs: TuiAgentInfo[];
  loading?: boolean;
  error?: string | null;
  onSelect: (spec: TuiAgentInfo) => void;
  onClose: () => void;
}

export function AgentPicker({
  specs,
  loading = false,
  error = null,
  onSelect,
  onClose,
}: AgentPickerProps) {
  const locale = useDisplayLocale();
  const [filter, setFilter] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const filtered = filterAgents(specs, filter);
  const safeIndex = filtered.length === 0 ? -1 : Math.min(Math.max(0, selectedIndex), filtered.length - 1);
  const listMaxRows = 10;
  const visibleWindow = agentVisibleWindow(filtered.length, safeIndex, listMaxRows);
  const scrollStart = visibleWindow.start;
  const visibleSpecs = filtered.slice(scrollStart, scrollStart + listMaxRows);
  const visibleSelectedIndex = visibleWindow.selected;

  useInput((input, key) => {
    if (key.escape) {
      onClose();
      return;
    }

    if (key.return) {
      if (!loading && !error && safeIndex >= 0) onSelect(filtered[safeIndex]);
      return;
    }

    if (key.upArrow) {
      setSelectedIndex(moveAgentSelection(safeIndex, 'up', filtered.length));
      return;
    }

    if (key.downArrow) {
      setSelectedIndex(moveAgentSelection(safeIndex, 'down', filtered.length));
      return;
    }

    if (key.backspace || key.delete) {
      setFilter((prev) => removeLastCharacter(prev));
      return;
    }

    if (input && !key.ctrl && !key.meta) {
      setFilter((prev) => prev + input);
    }
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
      <Box>
        <Text bold color="cyan">{translate(locale, 'picker.title')}</Text>
      </Box>

      <Box marginTop={1}>
        <Text bold color="cyan">{'> '}</Text>
        <Text>{filter}</Text>
        <Text dimColor>_</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {loading ? (
          <Text dimColor>{translate(locale, 'picker.loading')}</Text>
        ) : error ? (
          <Text color="red">{error}</Text>
        ) : visibleSpecs.length === 0 ? (
          <Text dimColor>{translate(locale, 'picker.empty')}</Text>
        ) : (
          visibleSpecs.map((spec, index) => {
            const selected = index === visibleSelectedIndex;
            return (
              <Box key={`${spec.plugin}/${spec.id}`} flexDirection="column">
                <Box>
                  <Text bold color={selected ? 'cyan' : undefined}>{selected ? '> ' : '  '}</Text>
                  <Text bold={selected} color={selected ? 'green' : undefined}>{spec.name}</Text>
                  <Text dimColor>{` - ${spec.plugin}/${spec.id}`}</Text>
                  <Text dimColor>{` (${agentModeLabel(spec, locale)})`}</Text>
                </Box>
                <Box paddingLeft={2}>
                  <Text dimColor>{truncateAgentText(spec.description ?? '', 96)}</Text>
                </Box>
              </Box>
            );
          })
        )}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>{translate(locale, 'picker.help')}</Text>
      </Box>
    </Box>
  );
}
