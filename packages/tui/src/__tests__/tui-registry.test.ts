import { describe, expect, mock, test } from 'bun:test';
import { TuiRegistry } from '../tui-registry.js';
import { RUNTIME_COMMAND, defineContributionBinding, type RuntimeCommand } from '@cortx-ai/sdk';
import {
  TUI_RENDERER,
  defineTuiContributionBinding,
  type RendererDef,
  type TuiPlugin,
  type TuiPluginContext,
} from '../types/tui-plugin.js';

function commandPlugin(id: string, command: RuntimeCommand): TuiPlugin {
  return {
    manifest: {
      manifestVersion: 1,
      id,
      name: id,
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: {
        [RUNTIME_COMMAND]: [({
          id: 'command',
          displayName: command.name,
          description: command.description,
          executable: true,
        })],
      },
    },
    setup(ctx: TuiPluginContext) {
      ctx.bind(defineContributionBinding(RUNTIME_COMMAND, 'command', () => command));
    },
  };
}

function rendererPlugin(id: string, renderer: RendererDef): TuiPlugin {
  return {
    manifest: {
      manifestVersion: 1,
      id,
      name: id,
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: {
        [TUI_RENDERER]: [({
          id: 'renderer',
          displayName: renderer.eventType,
          executable: true,
        })],
      },
    },
    setup(ctx: TuiPluginContext) {
      ctx.bind(defineTuiContributionBinding(TUI_RENDERER, 'renderer', () => renderer));
    },
  };
}

describe('TuiRegistry declarative runtime', () => {
  test('uninstall removes the command and invalidates a previously retained handler', async () => {
    const handler = mock(() => {});
    const registry = new TuiRegistry();
    try {
      await registry.registerPlugin(commandPlugin('removed', { name: '/removed', description: '', handler }));
      const command = registry.getCommands()[0]!;
      await registry.unregisterPlugin('removed');
      expect(registry.getCommands()).toEqual([]);
      expect(await registry.executeCommand('/removed', '', { abort() {} })).toBe(false);
      await expect(Promise.resolve().then(() => command.handler('', { abort() {} }))).rejects.toThrow();
      expect(handler).not.toHaveBeenCalled();
    } finally { await registry.close(); }
  });

  test('same-name contributions report both canonical sources and neither wins by installation order', async () => {
    const registry = new TuiRegistry();
    try {
      await registry.registerPlugin(commandPlugin('one', { name: '/same', description: '', handler() {} }));
      await expect(registry.registerPlugin(commandPlugin('two', { name: '/same', description: '', handler() {} })))
        .rejects.toThrow('Duplicate command /same: one/command, two/command');
      expect(registry.getCommands()).toHaveLength(0);
      await registry.unregisterPlugin('two');
      expect(await registry.executeCommand('/same', '', { abort() {} })).toBe(true);
    } finally { await registry.close(); }
  });

  test('activates commands through Manifest descriptors and ctx.bind', async () => {
    const handler = mock(async () => {});
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin('test-command', {
      name: '/test',
      description: 'test command',
      handler,
    }));

    expect(registry.getCommands().map((command) => command.name)).toEqual(['/test']);
    expect(await registry.executeCommand('/test', 'value', { abort() {} })).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    await registry.close();
  });

  test('filters renderer snapshots by event type', async () => {
    const registry = new TuiRegistry();
    await registry.registerPlugin(rendererPlugin('text-renderer', { eventType: 'text_delta', render: () => undefined }));
    await registry.registerPlugin(rendererPlugin('tool-renderer', { eventType: 'tool_use', render: () => undefined }));

    expect(registry.getRenderers()).toHaveLength(2);
    expect(registry.getRenderers('text_delta')).toHaveLength(1);
    await registry.close();
  });

  test('rejects dormant contribution types before plugin setup', async () => {
    const registry = new TuiRegistry();
    await expect(registry.registerPlugin({
      manifest: {
        manifestVersion: 1,
        id: 'unsupported',
        name: 'unsupported',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: { 'tui.region': [{ id: 'output', executable: true }] },
      },
      setup() {},
    })).rejects.toThrow('Unsupported TUI contribution type: tui.region');
    await registry.close();
  });

  test('keeps the active snapshot when a new plugin setup fails', async () => {
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin('stable', { name: '/stable', description: 'stable', handler() {} }));
    const snapshot = registry.getCommands();

    await expect(registry.registerPlugin({
      manifest: {
        manifestVersion: 1,
        id: 'broken',
        name: 'broken',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: { [RUNTIME_COMMAND]: [{ id: 'broken', executable: true }] },
      },
      setup() { throw new Error('setup exploded'); },
    })).rejects.toThrow();

    expect(registry.getCommands()).toBe(snapshot);
    expect(registry.getCommands().map((command) => command.name)).toEqual(['/stable']);
    await registry.close();
  });

  test('captures command handler failures without taking down the TUI', async () => {
    const registry = new TuiRegistry();
    await registry.registerPlugin(commandPlugin('broken-handler', {
      name: '/boom',
      description: 'boom',
      handler() { throw new Error('kaboom'); },
    }));

    expect(await registry.executeCommand('/boom', '', { abort() {} })).toBe(true);
    expect(registry.getErrors().at(-1)?.error.message).toBe('kaboom');
    await registry.close();
  });
});

test('extensions cannot shadow host commands or reuse the legacy built-in identity', async () => {
  const registry = new TuiRegistry();
  try {
    await registry.registerBuiltinCommands({});
    const cmd = { name: '/exit', description: '', handler() {} };
    await expect(registry.registerPlugin(commandPlugin('@cortx/tui-commands', cmd))).rejects.toThrow('reserved');
    await expect(registry.registerPlugin(commandPlugin('other', cmd))).rejects.toThrow('Duplicate command /exit: TUI built-in, other/command');
    expect(registry.getCommands().some(item => item.name === '/exit')).toBe(false);
    await registry.unregisterPlugin('other');
    expect(registry.getCommands().some(item => item.name === '/exit')).toBe(true);
  } finally { await registry.close(); }
});
