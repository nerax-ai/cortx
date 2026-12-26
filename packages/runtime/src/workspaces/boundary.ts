import type { WorkspaceProviderBoundary } from '@cortx-ai/sdk';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { RuntimeError } from '../errors.js';

export interface CreateWorkspaceBoundaryOptions {
  root: string;
  deniedPaths?: string[];
  network?: WorkspaceProviderBoundary['network'];
  environment?: WorkspaceProviderBoundary['environment'];
}

export async function createWorkspaceBoundary(options: CreateWorkspaceBoundaryOptions): Promise<WorkspaceProviderBoundary> {
  const root = resolve(options.root);
  const realRoot = await realpathRequired(root, 'workspace root');
  const deniedInputs = options.deniedPaths ?? [join(root, '.cortx')];
  const deniedPaths: string[] = [];
  for (const input of deniedInputs) {
    const lexical = resolve(root, input);
    if (outside(root, lexical)) throw new RuntimeError('invalid_workspace', `Denied path is outside the workspace: ${input}`);
    const canonical = await canonicalizeExistingAncestor(lexical);
    if (outside(realRoot, canonical)) throw new RuntimeError('invalid_workspace', `Denied path escapes the workspace: ${input}`);
    deniedPaths.push(canonical);
  }
  return {
    root,
    realRoot,
    deniedPaths: [...new Set(deniedPaths)],
    network: options.network ?? { mode: 'deny' },
    environment: options.environment ?? { allow: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'] },
  };
}

export async function authorizeWorkspaceProviderPath(
  boundary: WorkspaceProviderBoundary,
  input: string,
): Promise<string> {
  const lexical = resolve(boundary.root, input);
  if (outside(boundary.root, lexical)) {
    throw new RuntimeError('invalid_workspace', `Path escapes the workspace: ${input}`);
  }
  const canonical = await canonicalizeExistingAncestor(lexical);
  if (outside(boundary.realRoot, canonical)) {
    throw new RuntimeError('invalid_workspace', `Path escapes the workspace through a symlink: ${input}`);
  }
  if (boundary.deniedPaths.some((denied) => !outside(denied, canonical))) {
    throw new RuntimeError('permission_denied', `Path is reserved for product storage: ${input}`);
  }
  return canonical;
}

async function canonicalizeExistingAncestor(target: string): Promise<string> {
  let cursor = target;
  const suffix: string[] = [];
  while (true) {
    try {
      await lstat(cursor);
      return resolve(await realpath(cursor), ...suffix.reverse());
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      const parent = resolve(cursor, '..');
      if (parent === cursor) throw error;
      suffix.push(relative(parent, cursor));
      cursor = parent;
    }
  }
}

async function realpathRequired(path: string, label: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    throw new RuntimeError('invalid_workspace', `${label} is not accessible: ${path}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function outside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}
