import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';

/** Bounds discovery; it is not a sandbox for executing plugin code. */
export class PluginFiles {
  private entries = 0;
  private constructor(readonly root: string) {}

  static async open(directory: string): Promise<PluginFiles> {
    const root = await realpath(resolve(directory));
    if (!(await stat(root)).isDirectory()) throw new Error('Plugin source must be a directory');
    return new PluginFiles(root);
  }

  private contained(path: string): boolean {
    const child = relative(this.root, path);
    return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
  }

  private lexical(path: string): string {
    if (!path.trim() || path.includes('\\') || path.includes('\0') || isAbsolute(path) || win32.isAbsolute(path)) {
      throw new Error('Plugin resource paths must stay inside the plugin root');
    }
    const result = resolve(this.root, path);
    if (!this.contained(result)) throw new Error('Plugin resource paths must stay inside the plugin root');
    return result;
  }

  async exists(path: string): Promise<boolean> {
    try {
      await lstat(this.lexical(path));
      return true;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
  }

  async path(path: string): Promise<string> {
    const result = await realpath(this.lexical(path));
    if (!this.contained(result)) throw new Error('Plugin resource paths must stay inside the plugin root');
    return result;
  }

  async text(path: string): Promise<string> {
    const safe = await this.path(path);
    const info = await stat(safe);
    if (!info.isFile()) throw new Error(`Plugin resource is not a regular file: ${path}`);
    if (info.size > 1024 * 1024) throw new Error(`Plugin resource exceeds 1 MiB: ${path}`);
    const data = await readFile(safe);
    if (data.length > 1024 * 1024) throw new Error(`Plugin resource exceeds 1 MiB: ${path}`);
    return data.toString('utf8').replace(/^\uFEFF/, '');
  }

  async json(path: string): Promise<unknown> {
    const text = await this.text(path);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`Invalid Plugin JSON: ${path}`);
    }
  }

  async files(path: string, accept: (path: string) => boolean): Promise<string[]> {
    const result: string[] = [];
    const visit = async (current: string, ancestors: Set<string>, depth: number): Promise<void> => {
      if (++this.entries > 10_000 || depth > 16) throw new Error('Plugin resource discovery limit exceeded');
      const safe = await this.path(current);
      const info = await stat(safe);
      if (info.isFile()) {
        if (accept(current)) result.push(current);
        return;
      }
      if (!info.isDirectory()) throw new Error(`Unsupported Plugin resource file: ${current}`);
      if (ancestors.has(safe)) throw new Error(`Plugin directory cycle: ${current}`);
      const next = new Set(ancestors).add(safe);
      for (const entry of (await readdir(safe)).sort()) {
        if (['.git', 'node_modules', 'dist', 'build'].includes(entry)) continue;
        await visit(join(current, entry), next, depth + 1);
      }
    };
    await visit(path, new Set(), 0);
    return result;
  }
}
