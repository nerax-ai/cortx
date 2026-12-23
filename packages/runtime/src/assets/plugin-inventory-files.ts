import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export async function inventoryPath(path: string): Promise<string> {
  const absolute = resolve(path);
  await mkdir(dirname(absolute), { recursive: true });
  const canonical = join(await realpath(dirname(absolute)), basename(absolute));
  try { if (!(await lstat(canonical)).isFile()) throw new Error('Plugin inventory must be a regular file, not a symlink'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return canonical;
}

/** Local-filesystem bakery lock. Unique candidates make dead-owner cleanup safe to race. */
export async function inventoryTransaction<T>(path: string, action: (path: string) => Promise<T>, timeoutMs = 5_000, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  path = await inventoryPath(path);
  const root = `${path}.writers`;
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink()) throw new Error('Plugin writer directory must not be a symlink');
  const key = `${process.pid}-${randomUUID()}`;
  const mine = join(root, key);
  await mkdir(mine, { mode: 0o700 }); // Visible choosing=true before reading other tickets.
  const until = Date.now() + timeoutMs;
  const readTicket = async (candidate: string) => {
    if (!/^\d+-[a-f0-9-]{36}$/.test(candidate)) throw new Error('Invalid Plugin writer candidate');
    const directory = join(root, candidate);
    try {
      if ((await lstat(directory)).isSymbolicLink()) throw new Error('Plugin writer candidate must not be a symlink');
      try { process.kill(Number(candidate.split('-')[0]), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') { await rm(directory, { recursive: true, force: true }); return undefined; }
      }
      try {
        const ticket = Number(await readFile(join(directory, 'ticket'), 'utf8'));
        if (!Number.isSafeInteger(ticket) || ticket < 1) throw new Error('Invalid Plugin writer ticket');
        return ticket;
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  };
  try {
    let maximum = 0;
    for (const candidate of await readdir(root)) if (candidate !== key) maximum = Math.max(maximum, await readTicket(candidate) ?? 0);
    const ticket = maximum + 1;
    await writeFile(join(mine, 'ticket.tmp'), String(ticket), { flag: 'wx', mode: 0o600 });
    await rename(join(mine, 'ticket.tmp'), join(mine, 'ticket'));
    for (const candidate of await readdir(root)) {
      if (candidate === key) continue;
      for (;;) {
        signal?.throwIfAborted();
        const other = await readTicket(candidate);
        if (other === undefined || other > ticket || (other === ticket && candidate > key)) break;
        if (Date.now() >= until) throw new Error('Plugin inventory is locked by a live or uncertain writer');
        await new Promise((resume) => setTimeout(resume, 10));
      }
    }
    signal?.throwIfAborted();
    return await action(path);
  } finally { await rm(mine, { recursive: true, force: true }); }
}

export async function atomicInventoryWrite(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export async function contentRoot(path: string): Promise<string> {
  const root = join(dirname(await inventoryPath(path)), `${basename(path)}.content`);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink() || await realpath(root) !== root) throw new Error('Plugin content root must not be a symlink');
  return root;
}

export async function ownedContent(path: string, key: string, id: string, allowMissingFiles = false): Promise<string> {
  if (!/^[a-f0-9-]{36}$/.test(key)) throw new Error('Invalid managed Plugin content identity');
  const directory = join(await contentRoot(path), key);
  if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== directory) throw new Error('Invalid managed Plugin content path');
  const owner = JSON.parse(await readFile(join(directory, 'owner.json'), 'utf8'));
  if (owner.id !== id || owner.key !== key) throw new Error('Managed Plugin content ownership mismatch');
  const files = join(directory, 'files');
  try { if ((await lstat(files)).isSymbolicLink() || await realpath(files) !== files) throw new Error('Invalid managed Plugin files path'); }
  catch (error) { if (!allowMissingFiles || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return directory;
}
