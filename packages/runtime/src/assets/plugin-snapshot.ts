import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export type PluginSource = { kind: 'local'; path: string } | { kind: 'git'; url: string; revision?: string; commit?: string };
export interface SourceOptions { signal?: AbortSignal; timeoutMs?: number; maxOutputBytes?: number; allowLocalGit?: boolean }
const omitted = new Set(['.git', '.cortx', '.config', '.context', 'node_modules', 'dist', 'build']);

export function installedFingerprint(content: string, source: PluginSource | undefined): string {
  return source?.kind === 'git'
    ? `sha256:${createHash('sha256').update(JSON.stringify([content, source.commit])).digest('hex')}`
    : content;
}

/** Ordinary files only. No links, devices, install scripts or executable configuration. */
export async function snapshotFiles(root: string, destination?: string, omitSourceControls = false): Promise<string> {
  const hash = createHash('sha256');
  let count = 0;
  let bytes = 0;
  async function visit(path: string, relative: string, depth: number): Promise<void> {
    if (++count > 10_000 || depth > 16) throw new Error('Plugin snapshot entry limit exceeded');
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error('Plugin snapshot does not accept symlinks');
    if (info.isDirectory()) {
      if (destination) await mkdir(join(destination, relative), { recursive: true });
      for (const entry of (await readdir(path)).sort()) {
        if (!omitSourceControls || !omitted.has(entry)) await visit(join(path, entry), relative ? `${relative}/${entry}` : entry, depth + 1);
      }
    } else if (info.isFile()) {
      if (info.size > 16 * 1024 * 1024 || (bytes += info.size) > 64 * 1024 * 1024) throw new Error('Plugin snapshot size limit exceeded');
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await file.stat();
        if (before.ino !== info.ino || before.dev !== info.dev) throw new Error('Plugin source changed during snapshot');
        const data = await file.readFile();
        const after = await file.stat();
        if (data.length !== info.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
          throw new Error('Plugin source changed during snapshot');
        hash.update(JSON.stringify([relative, data.length])).update('\0').update(data);
        if (destination) await writeFile(join(destination, relative), data, { flag: 'wx', mode: info.mode & 0o111 ? 0o700 : 0o600 });
      } finally { await file.close(); }
    } else throw new Error('Plugin snapshot accepts only ordinary files');
  }
  await visit(root, '', 0);
  return `sha256:${hash.digest('hex')}`;
}

export function validateGitSource(source: Extract<PluginSource, { kind: 'git' }>, allowLocal = false): void {
  if (source.revision !== undefined && !/^(?:[a-fA-F0-9]{7,40}|[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199})$/.test(source.revision))
    throw new Error('Invalid Git revision');
  if (source.revision?.includes('..') || source.revision?.endsWith('/') || source.revision?.includes('//')) throw new Error('Invalid Git revision');
  if (allowLocal && source.url.startsWith('/')) return;
  let url: URL;
  try { url = new URL(source.url); } catch { throw new Error('Git source requires an HTTPS URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /[\s\x00-\x1f]/.test(source.url))
    throw new Error('Git source requires HTTPS without embedded credentials, query or fragment');
}

/** Scrub all Git configuration/environment. Errors never echo a URL, credential or process output. */
export async function runPluginGit(args: string[], cwd: string, options: SourceOptions = {}): Promise<string> {
  if (options.signal?.aborted) throw new Error('Git acquisition cancelled');
  const timeoutMs = options.timeoutMs ?? 30_000;
  // A zero-delay timer can lose to a fast child and allow side effects.
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Git acquisition timed out');
  return new Promise((resolveResult, reject) => {
    const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'protocol.allow=never',
      '-c', 'protocol.https.allow=always', ...(options.allowLocalGit ? ['-c', 'protocol.file.allow=always'] : []),
      '-c', 'http.followRedirects=false', '-c', 'submodule.recurse=false', ...args], {
      cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: cwd, XDG_CONFIG_HOME: cwd, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_REPLACE_OBJECTS: '1' },
    });
    let output = '';
    let size = 0;
    let failure: Error | undefined;
    const terminate = (message: string) => {
      failure ??= new Error(message);
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* Already exited. */ }
    };
    const cancelled = () => terminate('Git acquisition cancelled');
    const timer = setTimeout(() => terminate('Git acquisition timed out'), timeoutMs);
    options.signal?.addEventListener('abort', cancelled, { once: true });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data: Buffer) => {
      size += data.length;
      if (size > (options.maxOutputBytes ?? 1024 * 1024)) terminate('Git acquisition output limit exceeded');
      else if (stream === child.stdout) output += data.toString('utf8');
    });
    child.on('error', () => { failure = new Error('Git acquisition could not start'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancelled);
      if (failure || code !== 0) reject(failure ?? new Error('Git acquisition failed'));
      else resolveResult(output.trim());
    });
    if (options.signal?.aborted) cancelled();
  });
}

export async function acquirePluginSource(source: PluginSource, stage: string, options: SourceOptions = {}): Promise<{ source: PluginSource; fingerprint: string }> {
  let directory: string;
  if (source.kind === 'local') {
    directory = await realpath(resolve(source.path));
    const nested = relative(directory, stage);
    if (!isAbsolute(nested) && !nested.startsWith(`..${sep}`) && !omitted.has(nested.split(sep)[0]!))
      throw new Error('Plugin source must not contain its managed inventory or staging directory');
    source = { kind: 'local', path: directory };
  } else {
    validateGitSource(source, options.allowLocalGit);
    directory = join(stage, 'repository');
    await mkdir(directory);
    await runPluginGit(['init', '--template=', '.'], directory, options);
    await runPluginGit(['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', source.url, source.revision ?? 'HEAD'], directory, options);
    const commit = await runPluginGit(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], directory, options);
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Git revision did not resolve to a commit');
    await runPluginGit(['checkout', '--detach', '--force', commit, '--'], directory, options);
    source = { ...source, commit };
  }
  const fingerprint = await snapshotFiles(directory, join(stage, 'files'), true);
  if (await snapshotFiles(directory, undefined, true) !== fingerprint) throw new Error('Plugin source changed during snapshot');
  return { source, fingerprint: installedFingerprint(fingerprint, source) };
}
