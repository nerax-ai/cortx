import { describe, expect, test } from 'bun:test';
import { access, readFile, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const root = join(import.meta.dir, '..');

describe('U13 client authority boundary', () => {
  test('@cortx/store is removed and every package imports the React-free client directly', async () => {
    await expect(access(join(root, 'packages/store'))).rejects.toThrow();
    const files = await sourceFiles(join(root, 'packages'));
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      expect(source).not.toContain('@cortx/store');
    }

    const web = JSON.parse(await readFile(join(root, 'packages/web/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(web.dependencies?.['@cortx/store']).toBeUndefined();
    expect(web.dependencies?.['@cortx-ai/client']).toBe('workspace:*');
  });

  test('Server drops store state and TUI depends on the React-free client without duplicate remote reducers', async () => {
    const server = JSON.parse(await readFile(join(root, 'packages/server/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(server.dependencies?.['@cortx/store']).toBeUndefined();

    const tui = JSON.parse(await readFile(join(root, 'packages/tui/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(tui.dependencies?.['@cortx/store']).toBeUndefined();
    expect(tui.dependencies?.['@cortx-ai/client']).toBe('workspace:*');

    const duplicateCandidates = (await sourceFiles(join(root, 'packages')))
      .filter((file) => !file.includes('/packages/client/'));
    for (const file of duplicateCandidates) {
      const source = await readFile(file, 'utf8');
      expect(source).not.toContain('class AgentStore');
      expect(source).not.toContain('function reduceAgentEvent');
      expect(source).not.toContain('class HttpProductTransport');
      expect(source).not.toContain('class SessionController');
    }
  });
});

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => {
      const directories = relative(directory, entry.parentPath).split(sep);
      return entry.isFile()
        && /\.(ts|tsx)$/.test(entry.name)
        && !directories.includes('dist')
        && !directories.includes('node_modules');
    })
    .map((entry) => join(entry.parentPath, entry.name));
}
