import { describe, test, expect } from 'bun:test';
import { RUNTIME_COMMAND, defineContributionBinding, type RuntimeCommand } from '@cortx/sdk';
import {
  filterCommands,
  moveSelection,
  formatHelpText,
} from '../components/command-palette.js';
import {
  type TuiPluginContext,
} from '../types/tui-plugin.js';
import { sessionInfo } from './helpers/session-info.js';
import { TuiRegistry } from '../tui-registry.js';
import { commandPlugin, formatAgentList, formatRuntimeSessionList, formatAgentPluginList, parseAgentPluginSessionIds } from '../plugins/command-plugin.js';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const sampleCommands: RuntimeCommand[] = [
  {
    name: '/exit',
    description: 'Exit the TUI application',
    handler: async () => {},
  },
  {
    name: '/clear',
    description: 'Clear the output and reset conversation state',
    handler: async () => {},
  },
  {
    name: '/config',
    description: 'Show current configuration',
    handler: async () => {},
  },
  {
    name: '/help',
    description: 'List all available commands',
    handler: async () => {},
  },
  {
    name: '/resume',
    description: 'Resume a previous session',
    handler: async () => {},
  },
];

// ---------------------------------------------------------------------------
// filterCommands
// ---------------------------------------------------------------------------

describe('filterCommands', () => {
  test('empty filter returns all commands', async () => {
    const result = filterCommands(sampleCommands, '');
    expect(result).toEqual(sampleCommands);
  });

  test('filters by name substring (case-insensitive)', async () => {
    const result = filterCommands(sampleCommands, 'ex');
    expect(result.length).toBe(1);
    expect(result[0].name).toBe('/exit');
  });

  test('filters by description substring (case-insensitive)', async () => {
    const result = filterCommands(sampleCommands, 'configuration');
    expect(result.length).toBe(1);
    expect(result[0].name).toBe('/config');
  });

  test('filters by partial name match', async () => {
    const result = filterCommands(sampleCommands, '/c');
    expect(result.length).toBe(2);
    const names = result.map((c) => c.name).sort();
    expect(names).toEqual(['/clear', '/config']);
  });

  test('returns empty array when no commands match', async () => {
    const result = filterCommands(sampleCommands, 'xyznonexistent');
    expect(result).toEqual([]);
  });

  test('returns empty array when filtering empty commands', async () => {
    const result = filterCommands([], 'test');
    expect(result).toEqual([]);
  });

  test('returns all commands when filtering empty commands with empty filter', async () => {
    const result = filterCommands([], '');
    expect(result).toEqual([]);
  });

  test('case-insensitive matching', async () => {
    const result1 = filterCommands(sampleCommands, 'EXIT');
    expect(result1.length).toBe(1);
    expect(result1[0].name).toBe('/exit');

    const result2 = filterCommands(sampleCommands, 'Clear');
    expect(result2.length).toBe(1);
    expect(result2[0].name).toBe('/clear');
  });

  test('matches against description', async () => {
    const result = filterCommands(sampleCommands, 'session');
    expect(result.length).toBe(1);
    expect(result[0].name).toBe('/resume');
  });

  test('slash prefix matches all commands', async () => {
    const result = filterCommands(sampleCommands, '/');
    expect(result.length).toBe(sampleCommands.length);
  });
});

// ---------------------------------------------------------------------------
// moveSelection
// ---------------------------------------------------------------------------

describe('moveSelection', () => {
  test('moves down from first to second item', async () => {
    expect(moveSelection(0, 'down', 5)).toBe(1);
  });

  test('moves up from second to first item', async () => {
    expect(moveSelection(1, 'up', 5)).toBe(0);
  });

  test('wraps down from last to first', async () => {
    expect(moveSelection(4, 'down', 5)).toBe(0);
  });

  test('wraps up from first to last', async () => {
    expect(moveSelection(0, 'up', 5)).toBe(4);
  });

  test('returns -1 for empty list', async () => {
    expect(moveSelection(0, 'down', 0)).toBe(-1);
    expect(moveSelection(0, 'up', 0)).toBe(-1);
  });

  test('single item: wraps in both directions', async () => {
    expect(moveSelection(0, 'down', 1)).toBe(0);
    expect(moveSelection(0, 'up', 1)).toBe(0);
  });

  test('handles any valid index within range', async () => {
    expect(moveSelection(2, 'down', 5)).toBe(3);
    expect(moveSelection(2, 'up', 5)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// formatHelpText
// ---------------------------------------------------------------------------

describe('formatHelpText', () => {
  test('formats all commands sorted by name', async () => {
    const result = formatHelpText(sampleCommands);
    expect(result).toContain('Available commands:');
    expect(result).toContain('/clear');
    expect(result).toContain('/config');
    expect(result).toContain('/exit');
    expect(result).toContain('/help');
    expect(result).toContain('/resume');
  });

  test('includes descriptions', async () => {
    const result = formatHelpText(sampleCommands);
    expect(result).toContain('Exit the TUI application');
    expect(result).toContain('Clear the output and reset conversation state');
    expect(result).toContain('Show current configuration');
  });

  test('pads names to same width', async () => {
    const result = formatHelpText(sampleCommands);
    // All command lines should have the same indentation
    const lines = result.split('\n').slice(1); // skip header
    const positions = lines.map((line) => line.indexOf(' - '));
    // All positions should be the same
    const first = positions[0];
    expect(positions.every((p) => p === first)).toBe(true);
  });

  test('handles empty commands', async () => {
    const result = formatHelpText([]);
    expect(result).toBe('No commands available.');
  });

  test('single command', async () => {
    const commands: RuntimeCommand[] = [
      { name: '/test', description: 'Test command', handler: async () => {} },
    ];
    const result = formatHelpText(commands);
    expect(result).toContain('/test');
    expect(result).toContain('Test command');
  });
});

describe('formatAgentList', () => {
  test('formats discovered Agent assets with launch identifiers', () => {
    const text = formatAgentList([
      {
        name: 'reviewer',
        id: 'review:agent:reviewer',
        plugin: 'review-installed',
        description: 'Review current changes',
      },
    ]);

    expect(text).toContain('Available agents:');
    expect(text).toContain('reviewer');
    expect(text).toContain('review-installed/review:agent:reviewer');
    expect(text).toContain('Review current changes');
  });

  test('formats an empty Agent list', () => {
    expect(formatAgentList([])).toBe('No Agents found in this workspace.');
  });
});

describe('AgentPlugin command helpers', () => {
  test('formats installed AgentPlugins', () => {
    const text = formatAgentPluginList([
      {
        id: 'review-pack',
        name: 'Review Pack',
        installedAt: 1,
        status: 'available', trusted: false, selection: [], diagnostics: [{ code: 'unsupported-hook', message: 'Hook is not executable' }],
        resources: [{ id: 'review:skill:review', kind: 'skill', name: 'review' }, { id: 'review:agent:reviewer', kind: 'agent', name: 'reviewer' }],
      },
    ]);

    expect(text).toContain('Installed AgentPlugins:');
    expect(text).toContain('review-pack');
    expect(text).toContain('Review Pack');
    expect(text).toContain('1 skills, 1 agents');
    expect(text).toContain('not trusted');
    expect(text).toContain('selected: none');
    expect(text).toContain('unsupported-hook: Hook is not executable');
    expect(text).toContain('not execution health');
  });

  test('formats empty installed AgentPlugins', () => {
    expect(formatAgentPluginList([])).toBe('No AgentPlugins installed.');
  });

  test('parses comma-separated session ids', () => {
    expect(parseAgentPluginSessionIds('review-pack, support-pack')).toEqual(['review-pack', 'support-pack']);
    expect(parseAgentPluginSessionIds('')).toEqual([]);
  });
});

describe('Runtime session command helpers', () => {
  test('formats remote runtime sessions by recent activity', () => {
    const text = formatRuntimeSessionList([
      sessionInfo({
        id: 'sess_old',
        createdAt: 1,
        lastActivityAt: 2,
        workingDirectory: '/repo/old',
        model: 'default',
        toolMode: 'read-only',
        toolProfile: '@cortx-ai/workspace-tools/read-only',
        approvalMode: 'deny',
        capabilities: { skills: true, subAgents: true, approval: true },
        isRunning: false,
        eventCount: 1,
      }),
      sessionInfo({
        id: 'sess_running_long_identifier',
        createdAt: 1,
        lastActivityAt: 3,
        workingDirectory: '/repo/new',
        model: 'default',
        toolMode: 'all',
        toolProfile: '@cortx-ai/workspace-tools/all',
        approvalMode: 'interactive',
        capabilities: { skills: true, subAgents: true, approval: true },
        isRunning: true,
        eventCount: 2,
      }),
    ]);

    expect(text).toContain('Runtime sessions:');
    expect(text).toContain('sess_running_long_identifier');
    expect(text.indexOf('sess_running_long_identifier')).toBeLessThan(text.indexOf('sess_old'));
    expect(text).toContain('running · repo/new · all/interactive');
    expect(text).toContain('ready · repo/old · read-only/deny');
  });

  test('formats empty remote runtime sessions', () => {
    expect(formatRuntimeSessionList([])).toBe('No runtime sessions available.');
  });

  test('listed identifiers remain distinct and can be passed directly to /session', async () => {
    const ids = ['sess_1791598626000_alpha', 'sess_1791598626000_beta'];
    const sessions = ids.map((id) => sessionInfo({ id }));
    const notices: string[] = [];
    const switched: string[] = [];
    const registry = new TuiRegistry();
    try {
      await registry.registerPlugin(commandPlugin({
        listSessions: async () => sessions,
        switchSession: async (id) => {
          expect(ids).toContain(id);
          switched.push(id);
        },
        showNotice: (message) => { notices.push(message); },
        showError: (message) => { throw new Error(message); },
      }));
      await registry.executeCommand('/sessions', '', { abort: () => {} });
      const listed = [...notices[0]!.matchAll(/^\s+(sess_\S+)\s+-/gm)].map((match) => match[1]);
      expect(listed).toEqual(ids);
      for (const id of listed) await registry.executeCommand('/session', id!, { abort: () => {} });
      expect(switched).toEqual(ids);
    } finally {
      await registry.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: plugin registers new command -> appears in palette
// ---------------------------------------------------------------------------

describe('Integration: plugin commands in palette', () => {
  test('dynamically registered command appears in filtered results', async () => {
    const registry = new TuiRegistry();
    // Don't call init() — manually register command plugin
    await registry.registerPlugin(commandPlugin({
      exit: () => {},
      clear: () => {},
      getConfig: () => ({}),
      getCommands: () => registry.getCommands(),
    }));

    const builtInCount = registry.getCommands().length;
    // Register an additional plugin command
    await registry.registerPlugin({
      manifest: {
        manifestVersion: 1,
        id: 'custom-plugin',
        name: 'custom-plugin',
        version: '0.0.0',
        runtime: { main: 'inline' },
        contributes: { [RUNTIME_COMMAND]: [({ id: 'custom', displayName: '/custom', executable: true })] },
      },
      setup(ctx: TuiPluginContext) {
        ctx.bind(defineContributionBinding(RUNTIME_COMMAND, 'custom', () => ({
          name: '/custom',
          description: 'A custom plugin command',
          handler: async () => {},
        })));
      },
    });

    const commands = registry.getCommands();
    expect(commands.length).toBe(builtInCount + 1);
    expect(commands.some((c) => c.name === '/custom')).toBe(true);

    // Verify it appears in palette filtering
    const filtered = filterCommands(commands, 'custom');
    expect(filtered.length).toBe(1);
    expect(filtered[0].name).toBe('/custom');
  });

  test('built-in commands appear in palette filtering', async () => {
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin({
      exit: () => {},
      clear: () => {},
      getConfig: () => ({}),
    }));

    const commands = registry.getCommands();
    const filtered = filterCommands(commands, 'clear');
    expect(filtered.length).toBe(1);
    expect(filtered[0].name).toBe('/clear');
  });

  test('/help command with getCommands callback formats output', async () => {
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin({
      exit: () => {},
      clear: () => {},
      getConfig: () => ({}),
      getCommands: () => registry.getCommands(),
    }));

    // The /help command should use getCommands when available
    const commands = registry.getCommands();
    const helpText = formatHelpText(commands);
    expect(helpText).toContain('/exit');
    expect(helpText).toContain('/clear');
    expect(helpText).toContain('/help');
    expect(helpText).toContain('/steer');
    expect(helpText).toContain('/sessions');
    expect(helpText).toContain('/session');
    expect(helpText).toContain('/agents');
    expect(helpText).toContain('/agent');
    expect(helpText).toContain('/plugins');
    expect(helpText).toContain('/plugin');
  });

  test('runtime session commands list, switch and create through injected dependencies', async () => {
    const notices: string[] = [];
    const switches: string[] = [];
    const creates: string[] = [];
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin({
      exit: () => {},
      clear: () => {},
      getConfig: () => ({}),
      listSessions: async () => [
        sessionInfo({
          id: 'sess_remote',
          createdAt: 1,
          lastActivityAt: 2,
          workingDirectory: '/remote/repo',
          model: 'default',
          toolMode: 'all',
          toolProfile: '@cortx-ai/workspace-tools/all',
          approvalMode: 'interactive',
          capabilities: { skills: true, subAgents: true, approval: true },
          isRunning: false,
          eventCount: 0,
        }),
      ],
      switchSession: async (sessionId) => {
        switches.push(sessionId);
      },
      createWorkspaceSession: async (workingDirectory) => {
        creates.push(workingDirectory);
      },
      showNotice: (message) => notices.push(message),
      showError: (message) => notices.push(`ERROR: ${message}`),
    }));

    await registry.executeCommand('/sessions', '', { abort: () => {} });
    await registry.executeCommand('/session', 'sess_remote', { abort: () => {} });
    await registry.executeCommand('/session', 'new /remote/other', { abort: () => {} });

    expect(notices[0]).toContain('Runtime sessions:');
    expect(notices[1]).toBe('Switched to session: sess_remote');
    expect(notices[2]).toBe('Started session for: /remote/other');
    expect(switches).toEqual(['sess_remote']);
    expect(creates).toEqual(['/remote/other']);
  });

  test('/session without dependencies reports a clear command error', async () => {
    const notices: string[] = [];
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin({
      exit: () => {},
      clear: () => {},
      getConfig: () => ({}),
      showNotice: (message) => notices.push(message),
      showError: (message) => notices.push(`ERROR: ${message}`),
    }));

    await registry.executeCommand('/sessions', '', { abort: () => {} });
    await registry.executeCommand('/session', 'sess_remote', { abort: () => {} });
    await registry.executeCommand('/session', 'new /remote/repo', { abort: () => {} });

    expect(notices).toEqual([
      'ERROR: Session listing is not available.',
      'ERROR: Session switching is not available.',
      'ERROR: Session creation is not available.',
    ]);
  });

  test('Agent commands list and launch through injected dependencies', async () => {
    const notices: string[] = [];
    const launches: Array<{ identifier: string; prompt: string }> = [];
    let pickerOpens = 0;
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin({
      exit: () => {},
      clear: () => {},
      getConfig: () => ({}),
      listAgents: async () => [
        {
          name: 'reviewer',
          id: 'review:agent:reviewer', plugin: 'review-installed', description: 'Review current changes',
        },
      ],
      launchAgent: async (identifier, prompt) => {
        launches.push({ identifier, prompt });
      },
      openAgentPicker: () => {
        pickerOpens += 1;
      },
      showNotice: (message) => notices.push(message),
      showError: (message) => notices.push(`ERROR: ${message}`),
    }));

    await registry.executeCommand('/agents', '', { abort: () => {} });
    await registry.executeCommand('/agent', '', { abort: () => {} });
    await registry.executeCommand('/agent', 'reviewer', { abort: () => {} });
    expect(launches).toEqual([]);
    await registry.executeCommand('/agent', 'reviewer review the changes', { abort: () => {} });

    expect(notices[0]).toContain('Available agents:');
    expect(notices[0]).toContain('reviewer');
    expect(notices[1]).toBe('ERROR: Usage: /agent <resource-id-or-name> <task>');
    expect(notices[2]).toBe('Launched Agent: reviewer');
    expect(pickerOpens).toBe(1);
    expect(launches).toEqual([{ identifier: 'reviewer', prompt: 'review the changes' }]);
  });

  test('AgentPlugin commands list, install and create sessions through injected dependencies', async () => {
    const notices: string[] = [];
    const installs: Array<{ path: string; id?: string }> = [];
    const sessions: string[][] = [];
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin({
      exit: () => {},
      clear: () => {},
      getConfig: () => ({}),
      listAgentPlugins: async () => [
        {
          id: 'review-pack',
          name: 'Review Pack',
          installedAt: 1,
          status: 'available', resources: [], diagnostics: [],
        },
      ],
      installAgentPlugin: async (path, id) => {
        installs.push({ path, id });
        return {
          id: id ?? 'review-pack',
          name: 'Review Pack',
          installedAt: 1,
          status: 'available', resources: [], diagnostics: [],
        };
      },
      createAgentPluginSession: async (ids) => {
        sessions.push(ids);
      },
      showNotice: (message) => notices.push(message),
      showError: (message) => notices.push(`ERROR: ${message}`),
    }));

    await registry.executeCommand('/plugins', '', { abort: () => {} });
    await registry.executeCommand('/plugin', 'install review-pack review-pack', { abort: () => {} });
    await registry.executeCommand('/plugin', 'session review-pack,support-pack', { abort: () => {} });

    expect(notices[0]).toContain('Installed AgentPlugins:');
    expect(notices[1]).toBe('Installed AgentPlugin: review-pack');
    expect(notices[2]).toBe('Started session with AgentPlugins: review-pack, support-pack');
    expect(installs).toEqual([{ path: 'review-pack', id: 'review-pack' }]);
    expect(sessions).toEqual([['review-pack', 'support-pack']]);
  });

  test('/agent without picker support reports a clear command error', async () => {
    const notices: string[] = [];
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin({
      exit: () => {},
      clear: () => {},
      getConfig: () => ({}),
      showNotice: (message) => notices.push(message),
      showError: (message) => notices.push(`ERROR: ${message}`),
    }));

    await registry.executeCommand('/agent', '', { abort: () => {} });

    expect(notices).toEqual([
      'ERROR: Agent picker is not available. Usage: /agent <resource-id-or-name> <task>',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Integration: full navigation scenario
// ---------------------------------------------------------------------------

describe('Integration: navigation scenario', () => {
  test('typical palette usage: filter, navigate, select', async () => {
    const commands = sampleCommands;

    // User types '/c' to filter by name prefix
    const filtered = filterCommands(commands, '/c');
    expect(filtered.length).toBe(2); // /clear, /config

    // User navigates down
    let index = 0;
    index = moveSelection(index, 'down', filtered.length);
    expect(index).toBe(1);
    expect(filtered[index].name).toBe('/config');

    // User navigates down again — wraps to 0
    index = moveSelection(index, 'down', filtered.length);
    expect(index).toBe(0);
    expect(filtered[index].name).toBe('/clear');

    // User navigates up — wraps to last
    index = moveSelection(index, 'up', filtered.length);
    expect(index).toBe(1);
    expect(filtered[index].name).toBe('/config');
  });

  test('filter to no results, backspace to widen', async () => {
    // User types something that matches nothing
    let filtered = filterCommands(sampleCommands, 'zzz');
    expect(filtered.length).toBe(0);

    // User backspaces — now filter is 'z'
    filtered = filterCommands(sampleCommands, 'z');
    expect(filtered.length).toBe(0);

    // User backspaces — empty filter shows all
    filtered = filterCommands(sampleCommands, '');
    expect(filtered.length).toBe(sampleCommands.length);
  });

  test('filter then narrow further', async () => {
    // Type '/c'
    const filtered1 = filterCommands(sampleCommands, '/c');
    expect(filtered1.length).toBe(2);

    // Narrow to '/cl'
    const filtered2 = filterCommands(sampleCommands, '/cl');
    expect(filtered2.length).toBe(1);
    expect(filtered2[0].name).toBe('/clear');

    // Narrow to '/co'
    const filtered3 = filterCommands(sampleCommands, '/co');
    expect(filtered3.length).toBe(1);
    expect(filtered3[0].name).toBe('/config');
  });
});
