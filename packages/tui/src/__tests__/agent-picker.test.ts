import { describe, expect, test } from 'bun:test';
import type { TuiAgentInfo } from '../runtime-session.js';
import {
  agentModeLabel,
  agentVisibleWindow,
  filterAgents,
  moveAgentSelection,
  truncateAgentText,
} from '../components/agent-picker.js';

const specs: TuiAgentInfo[] = [
  {
    name: 'reviewer',
    id: 'review:agent:reviewer',
    plugin: 'review',
    description: 'Review current changes for correctness',
    model: 'review-model',
  },
  {
    name: 'builder',
    id: 'build:agent:builder',
    plugin: 'build-plugins',
    description: 'Implement the requested feature',
    model: 'coding-model',
  },
];

describe('Agent picker helpers', () => {
  test('empty filter returns all Agents', () => {
    expect(filterAgents(specs, '')).toEqual(specs);
  });

  test('filters by name, installation, resource ID, description and model preference', () => {
    expect(filterAgents(specs, 'reviewer').map((spec) => spec.name)).toEqual(['reviewer']);
    expect(filterAgents(specs, 'plugins').map((spec) => spec.name)).toEqual(['builder']);
    expect(filterAgents(specs, 'correctness').map((spec) => spec.name)).toEqual(['reviewer']);
    expect(filterAgents(specs, 'coding').map((spec) => spec.name)).toEqual(['builder']);
    expect(filterAgents(specs, 'build:agent:builder').map((spec) => spec.name)).toEqual(['builder']);
  });

  test('filter is case-insensitive and trims whitespace', () => {
    expect(filterAgents(specs, '  REVIEW  ').map((spec) => spec.name)).toEqual(['reviewer']);
  });

  test('returns empty array when no Agents match', () => {
    expect(filterAgents(specs, 'nonexistent')).toEqual([]);
  });

  test('selection movement wraps and handles empty lists', () => {
    expect(moveAgentSelection(0, 'down', 2)).toBe(1);
    expect(moveAgentSelection(1, 'down', 2)).toBe(0);
    expect(moveAgentSelection(0, 'up', 2)).toBe(1);
    expect(moveAgentSelection(0, 'down', 0)).toBe(-1);
  });

  test('visible window keeps the selected Agent inside the rendered rows', () => {
    expect(agentVisibleWindow(20, 0, 10)).toEqual({ start: 0, selected: 0 });
    expect(agentVisibleWindow(20, 9, 10)).toEqual({ start: 0, selected: 9 });
    expect(agentVisibleWindow(20, 10, 10)).toEqual({ start: 1, selected: 9 });
    expect(agentVisibleWindow(20, 19, 10)).toEqual({ start: 10, selected: 9 });
    expect(agentVisibleWindow(20, -1, 10)).toEqual({ start: 0, selected: 0 });
    expect(agentVisibleWindow(0, 0, 10)).toEqual({ start: 0, selected: -1 });
  });

  test('mode label falls back when a spec has default controls', () => {
    expect(agentModeLabel(specs[0])).toBe('review-model');
    expect(agentModeLabel({ ...specs[0], model: undefined })).toBe('host model');
  });

  test('truncateAgentText keeps short text and truncates long text', () => {
    expect(truncateAgentText('short', 10)).toBe('short');
    expect(truncateAgentText('abcdefghijklmnop', 10)).toBe('abcdefg...');
  });
});
