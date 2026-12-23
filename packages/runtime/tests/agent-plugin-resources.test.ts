import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveAgentPlugin } from '../src/assets/agent-plugin.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function put(root: string, path: string, value: string | object) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
}
async function fixture(manifest = '.claude-plugin/plugin.json', fields: object = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cortx-resources-')));
  roots.push(root);
  await put(root, manifest, { name: 'fixture', version: '1.0.0', ...fields });
  return root;
}

describe('external Plugin resource discovery', () => {
  test('the published basic example uses only current Plugin and Markdown Agent resources', async () => {
    const plugin = await resolveAgentPlugin(join(import.meta.dir, '../../../examples/agent-plugins/basic'));
    expect(plugin.name).toBe('basic');
    expect(plugin.resources.map(({ id }) => id).sort()).toEqual(['basic:agent:reviewer', 'basic:skill:review']);
    expect(plugin.diagnostics).toEqual([]);
    expect(plugin.resources.find(({ kind }) => kind === 'agent')).toMatchObject({
      systemPrompt: expect.stringContaining('correctness'),
      model: 'inherit',
      skills: ['review'],
    });
  });

  test('pinned upstream Codex manifest and skill frontmatter load as resource data', async () => {
    const plugin = await resolveAgentPlugin(join(import.meta.dir, 'fixtures/agent-plugins/codex'));
    expect(plugin).toMatchObject({ name: 'compound-engineering', version: '3.28.2', format: 'codex' });
    expect(plugin.resources).toHaveLength(1);
    expect(plugin.resources[0]).toMatchObject({ id: 'compound-engineering:skill:ce-brainstorm' });
    expect(plugin.diagnostics.map((item) => item.field)).toEqual(['argument-hint']);
  });

  for (const manifest of ['plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json']) {
    test(`${manifest} discovers all five resource kinds without execution`, async () => {
      const root = await fixture(manifest);
      await put(root, 'skills/review/SKILL.md', '---\nname: review\ndescription: Review code\n---\nInspect the diff.');
      await put(root, 'commands/check.md', '---\ndescription: Check inputs\n---\nCheck $ARGUMENTS.');
      await put(
        root,
        'agents/security.md',
        '---\nname: security\nmodel: inherit\ntools: Read, Grep\n---\nYou are a security reviewer.',
      );
      await put(root, 'hooks/hooks.json', {
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'must-never-run' }] }] },
      });
      await put(root, '.mcp.json', {
        mcpServers: { docs: { command: 'must-never-run', args: ['--secret-not-for-diagnostics'] } },
      });
      const plugin = await resolveAgentPlugin(root);
      expect(plugin.name).toBe('fixture');
      expect(plugin.resources.map((resource) => resource.kind).sort()).toEqual([
        'agent',
        'command',
        'hook',
        'mcp',
        'skill',
      ]);
      const agent = plugin.resources.find((resource) => resource.kind === 'agent');
      expect(agent).toMatchObject({
        id: 'fixture:agent:security',
        systemPrompt: 'You are a security reviewer.',
        model: 'inherit',
        requestedTools: ['Read', 'Grep'],
      });
      expect(agent).not.toHaveProperty('prompt');
      expect(JSON.stringify(plugin.diagnostics)).not.toContain('--secret-not-for-diagnostics');
    });
  }

  test('Claude custom skills add to defaults, commands and agents replace defaults', async () => {
    const root = await fixture('.claude-plugin/plugin.json', {
      skills: './extra-skills',
      commands: './extra/check.md',
      agents: './extra/reviewer.md',
    });
    await put(root, 'skills/base/SKILL.md', 'Base skill');
    await put(root, 'extra-skills/extra/SKILL.md', 'Extra skill');
    await put(root, 'commands/ignored.md', 'Ignored command');
    await put(root, 'agents/ignored.md', 'Ignored agent');
    await put(root, 'extra/check.md', 'Custom command');
    await put(root, 'extra/reviewer.md', 'Custom role');
    const plugin = await resolveAgentPlugin(root);
    expect(plugin.resources.map((resource) => resource.id).sort()).toEqual([
      'fixture:agent:reviewer',
      'fixture:command:check',
      'fixture:skill:base',
      'fixture:skill:extra',
    ]);
    expect(plugin.diagnostics.some((diagnostic) => diagnostic.code === 'default_overridden')).toBe(true);
  });

  test('root SKILL.md fallback and stable frontmatter name', async () => {
    const root = await fixture('plugin.json');
    await put(root, 'SKILL.md', '---\nname: stable\n---\nSingle skill');
    expect((await resolveAgentPlugin(root)).resources[0]?.id).toBe('fixture:skill:stable');
  });

  test('empty frontmatter and CRLF preserve the prompt body', async () => {
    const root = await fixture();
    const body = '\n  Keep indentation.\r\n\r\n';
    await put(root, 'commands/check.md', `---\r\n---\r\n${body}`);
    expect((await resolveAgentPlugin(root)).resources[0]).toMatchObject({ body });
    await put(root, 'commands/check.md', `---\n---\n${body}`);
    expect((await resolveAgentPlugin(root)).resources[0]).toMatchObject({ body });
    await put(root, 'commands/check.md', body);
    expect((await resolveAgentPlugin(root)).resources[0]).toMatchObject({ body });
  });

  test('frontmatter delimiter prefixes inside a YAML block are not delimiters', async () => {
    const root = await fixture();
    await put(root, 'commands/check.md', '---\ndescription: |\n  ---literal\n  Explain\n---\nBody');
    expect((await resolveAgentPlugin(root)).resources[0]).toMatchObject({
      description: '---literal\nExplain',
      body: 'Body',
    });
  });

  test('anonymous root skills use the plugin identity, not the checkout directory', async () => {
    const root = await fixture();
    await put(root, 'SKILL.md', 'Root skill');
    expect((await resolveAgentPlugin(root)).resources[0]?.id).toBe('fixture:skill:fixture');
  });

  test('unrelated hook events do not renumber existing hook resource identities', async () => {
    const root = await fixture();
    const stop = [{ hooks: [{ type: 'command', command: 'never-run' }] }];
    await put(root, 'hooks/hooks.json', { hooks: { Stop: stop } });
    const id = (await resolveAgentPlugin(root)).resources[0]?.id;
    await put(root, 'hooks/hooks.json', { hooks: { SessionStart: stop, Stop: stop } });
    expect(
      (await resolveAgentPlugin(root)).resources.find((item) => item.kind === 'hook' && item.event === 'Stop')?.id,
    ).toBe(id);
  });

  for (const declaration of [
    { type: 'command' },
    { type: 'command', command: 42 },
    { type: 'command', command: 'never-run', args: [1] },
    { type: 'command', command: 'never-run', timeout: -1 },
    { type: 'command', command: 'never-run', async: 'yes' },
    { type: 'prompt', prompt: '' },
    { type: 'http', url: 42 },
  ]) {
    test(`invalid known hook declarations fail: ${JSON.stringify(declaration)}`, async () => {
      const root = await fixture('plugin.json', { hooks: { hooks: { Stop: [{ hooks: [declaration] }] } } });
      await expect(resolveAgentPlugin(root)).rejects.toThrow('Hook');
    });
  }

  for (const declaration of [
    { type: 'stdio' },
    { command: 42 },
    { command: 'never-run', args: [1] },
    { command: 'never-run', env: { TOKEN: 42 } },
    { type: 'http', url: 42 },
    { url: 'https://example.test', headers: { Authorization: false } },
    { command: 'never-run', url: 'https://example.test' },
  ]) {
    test(`invalid known MCP declarations fail: ${JSON.stringify(declaration)}`, async () => {
      const root = await fixture('plugin.json', { mcpServers: { docs: declaration } });
      await expect(resolveAgentPlugin(root)).rejects.toThrow('MCP');
    });
  }

  test('unknown declaration fields are diagnosed without expanding variables or exposing values', async () => {
    const root = await fixture('plugin.json', {
      hooks: {
        hooks: { Stop: [{ hooks: [{ type: 'command', command: '${CLAUDE_PLUGIN_ROOT}/stop.sh', future: 'secret' }] }] },
      },
      mcpServers: { docs: { command: '${CLAUDE_PLUGIN_ROOT}/server', env: { KEY: '${TOKEN}' }, future: 'secret' } },
    });
    const plugin = await resolveAgentPlugin(root);
    expect(plugin.diagnostics.filter((item) => item.field === 'future')).toHaveLength(2);
    expect(JSON.stringify(plugin.diagnostics)).not.toContain('secret');
    expect(plugin.resources.find((item) => item.kind === 'mcp')).toMatchObject({
      declaration: { env: { KEY: '${TOKEN}' } },
    });
  });

  test('nested agents preserve namespacing and a declared file has its own scope', async () => {
    const root = await fixture();
    await put(root, 'agents/review/security.md', '---\nname: audit\n---\nReview security');
    expect((await resolveAgentPlugin(root)).resources[0]?.id).toBe('fixture:agent:review:audit');
  });

  test('overlapping resource roots and aliases have order-independent identities', async () => {
    const root = await fixture('plugin.json', { agents: ['agents', 'agents/review'] });
    await put(root, 'agents/review/security.md', 'Review');
    await symlink(join(root, 'agents'), join(root, 'alias'));
    const ids = (await resolveAgentPlugin(root)).resources.map((item) => item.id);
    await put(root, 'plugin.json', { name: 'fixture', agents: ['agents/review', 'alias', 'agents'] });
    expect((await resolveAgentPlugin(root)).resources.map((item) => item.id)).toEqual(ids);
    expect(ids).toEqual(['fixture:agent:review:security']);
  });

  test('hook identity follows its source and does not rebind on config order changes', async () => {
    const root = await fixture('plugin.json', { hooks: ['one.json', 'two.json'] });
    for (const path of ['one.json', 'two.json'])
      await put(root, path, { hooks: { Stop: [{ hooks: [{ type: 'command', command: path }] }] } });
    const identities = (plugin: Awaited<ReturnType<typeof resolveAgentPlugin>>) =>
      plugin.resources
        .filter((item) => item.kind === 'hook')
        .map((item) => ({ id: item.id, command: item.declaration.command }));
    const before = identities(await resolveAgentPlugin(root));
    await put(root, 'plugin.json', { name: 'fixture', hooks: ['two.json', 'one.json'] });
    expect(identities(await resolveAgentPlugin(root))).toEqual(before);
  });

  test('unsafe Agent controls and unknown fields are diagnosed, never session options', async () => {
    const root = await fixture();
    await put(
      root,
      'agents/review.md',
      '---\nname: reviewer\nworkingDirectory: /secret\npermissionMode: bypassPermissions\napprovalMode: full-access\napiKey: do-not-print\nfutureControl: true\ndisallowedTools: [Write, Bash]\n---\nReview only.',
    );
    const plugin = await resolveAgentPlugin(root);
    const agent = plugin.resources[0]!;
    for (const key of ['workingDirectory', 'permissionMode', 'approvalMode', 'apiKey', 'futureControl'])
      expect(agent).not.toHaveProperty(key);
    expect(plugin.diagnostics.map((diagnostic) => diagnostic.field)).toEqual(
      expect.arrayContaining(['workingDirectory', 'permissionMode', 'approvalMode', 'apiKey', 'futureControl']),
    );
    expect(JSON.stringify(plugin.diagnostics)).not.toContain('do-not-print');
    expect(agent).toMatchObject({ disallowedTools: ['Write', 'Bash'] });
  });

  test('unsupported Hook types and MCP transports remain visible but not executable', async () => {
    const root = await fixture('plugin.json', {
      hooks: { hooks: { FutureEvent: [{ hooks: [{ type: 'future', token: 'do-not-print' }] }] } },
      mcpServers: { future: { type: 'future', token: 'do-not-print' } },
      lspServers: { future: {} },
    });
    const plugin = await resolveAgentPlugin(root);
    expect(plugin.diagnostics.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        'unsupported_hook_event',
        'unsupported_hook_type',
        'unsupported_mcp_transport',
        'unsupported_field',
      ]),
    );
    expect(JSON.stringify(plugin.diagnostics)).not.toContain('do-not-print');
  });

  test('malformed YAML and duplicate identity are explicit failures', async () => {
    const root = await fixture();
    await put(root, 'agents/first.md', '---\nname: [invalid\n---\nBody');
    await expect(resolveAgentPlugin(root)).rejects.toThrow('frontmatter');
    await put(root, 'agents/first.md', '---\nname: collision\n---\nFirst');
    await put(root, 'agents/second.md', '---\nname: collision\n---\nSecond');
    await expect(resolveAgentPlugin(root)).rejects.toThrow('Duplicate');
  });

  test('shared config paths deduplicate, distinct conflicting MCP servers fail', async () => {
    const root = await fixture('.claude-plugin/plugin.json', {
      hooks: ['./hooks/hooks.json', './hooks/hooks.json'],
      mcpServers: ['./.mcp.json', './extra.json'],
    });
    await put(root, 'hooks/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'never-run' }] }] } });
    await put(root, '.mcp.json', { mcpServers: { docs: { command: 'never-run' } } });
    await put(root, 'extra.json', { mcpServers: { other: { command: 'never-run' } } });
    const plugin = await resolveAgentPlugin(root);
    expect(plugin.resources.filter((item) => item.kind === 'hook')).toHaveLength(1);
    expect(plugin.resources.filter((item) => item.kind === 'mcp')).toHaveLength(2);
    await put(root, 'extra.json', { mcpServers: { docs: { command: 'different' } } });
    await expect(resolveAgentPlugin(root)).rejects.toThrow('Duplicate');
  });

  test('multiple manifests have deterministic precedence and visible diagnosis', async () => {
    const root = await fixture('plugin.json');
    await put(root, '.codex-plugin/plugin.json', { name: 'other' });
    const plugin = await resolveAgentPlugin(root);
    expect(plugin.format).toBe('portable');
    expect(plugin.diagnostics.some((item) => item.code === 'shadowed_manifest')).toBe(true);
  });

  test('old SkillPack manifests are not accepted as Plugins', async () => {
    const root = await fixture('skill-pack.json');
    await expect(resolveAgentPlugin(root)).rejects.toThrow('Plugin manifest');
  });
});

describe('Plugin filesystem boundaries', () => {
  for (const path of ['../escape', '/tmp/escape', 'C:\\escape', '..\\escape']) {
    test(`rejects unsafe component path ${path}`, async () => {
      const root = await fixture('plugin.json', { skills: path });
      await expect(resolveAgentPlugin(root)).rejects.toThrow('inside');
    });
  }
  test('manifest, directory and nested resource symlinks cannot escape', async () => {
    const outside = await fixture('plugin.json');
    await put(outside, 'secret.md', 'not-readable');
    const root = await fixture();
    await mkdir(join(root, 'agents'));
    await symlink(join(outside, 'secret.md'), join(root, 'agents', 'secret.md'));
    await expect(resolveAgentPlugin(root)).rejects.toThrow('inside');
    await rm(join(root, 'agents', 'secret.md'));
    await symlink(outside, join(root, 'agents', 'outside'));
    await expect(resolveAgentPlugin(root)).rejects.toThrow('inside');
    await rm(join(root, '.claude-plugin', 'plugin.json'));
    await symlink(join(outside, 'plugin.json'), join(root, '.claude-plugin', 'plugin.json'));
    await expect(resolveAgentPlugin(root)).rejects.toThrow('inside');
    expect(await readFile(join(outside, 'secret.md'), 'utf8')).toBe('not-readable');
  });
  test('internal cycles do not recurse forever', async () => {
    const root = await fixture();
    await put(root, 'agents/good.md', 'Role');
    await symlink(join(root, 'agents'), join(root, 'agents', 'loop'));
    await expect(resolveAgentPlugin(root)).rejects.toThrow('cycle');
  });

  test('oversized and empty resources fail explicitly', async () => {
    const root = await fixture();
    await put(root, 'agents/large.md', 'x'.repeat(1024 * 1024 + 1));
    await expect(resolveAgentPlugin(root)).rejects.toThrow('1 MiB');
    await put(root, 'agents/large.md', ' \n\t');
    await expect(resolveAgentPlugin(root)).rejects.toThrow('Empty');
  });
});
