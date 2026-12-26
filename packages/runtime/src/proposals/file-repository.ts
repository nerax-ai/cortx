import { mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ACTION_PROPOSAL_SCHEMA_VERSION, type PortableActionProposal } from '@cortx-ai/sdk';
import { isNodeError, writeAtomicJson } from '../durable/files.js';
import { ActionProposalError } from './errors.js';
import { cloneProposal } from './memory-repository.js';
import type { ActionProposalCasExpectation, ActionProposalRepository } from './types.js';

export class FileActionProposalRepository implements ActionProposalRepository {
  readonly #root: string;
  readonly #locks = new Map<string, Promise<void>>();

  constructor(root: string) {
    this.#root = resolve(root);
  }

  async create(proposal: PortableActionProposal): Promise<PortableActionProposal> {
    return this.#withLock(proposal.proposalId, () =>
      this.#withFileLock(proposal.proposalId, async () => {
        if (await this.#read(proposal.proposalId)) {
          throw new ActionProposalError('proposal_conflict', 'Action proposal already exists', proposal.proposalId);
        }
        await writeAtomicJson(this.#path(proposal.proposalId), proposal);
        return cloneProposal(proposal);
      }),
    );
  }

  async get(proposalId: string): Promise<PortableActionProposal | undefined> {
    const proposal = await this.#read(proposalId);
    return proposal ? cloneProposal(proposal) : undefined;
  }

  async list(): Promise<PortableActionProposal[]> {
    const directory = join(this.#root, 'action-proposals');
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return [];
      throw error;
    }
    const proposals: PortableActionProposal[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const encoded = entry.name.slice(0, -'.json'.length);
      const proposalId = Buffer.from(encoded, 'base64url').toString('utf8');
      if (!proposalId || Buffer.from(proposalId).toString('base64url') !== encoded) {
        throw new Error(`Unsupported Action Proposal filename: ${entry.name}`);
      }
      const proposal = await this.#read(proposalId);
      if (proposal) proposals.push(cloneProposal(proposal));
    }
    return proposals.sort((left, right) => left.proposalId.localeCompare(right.proposalId));
  }

  async compareAndSwap(
    proposalId: string,
    expected: ActionProposalCasExpectation,
    next: PortableActionProposal,
  ): Promise<{ applied: boolean; proposal: PortableActionProposal }> {
    return this.#withLock(proposalId, () =>
      this.#withFileLock(proposalId, async () => {
        const current = await this.#read(proposalId);
        if (!current) throw new ActionProposalError('proposal_not_found', 'Action proposal does not exist', proposalId);
        if (current.revision !== expected.revision || current.state !== expected.state) {
          return { applied: false, proposal: cloneProposal(current) };
        }
        await writeAtomicJson(this.#path(proposalId), next);
        return { applied: true, proposal: cloneProposal(next) };
      }),
    );
  }

  async #read(proposalId: string): Promise<PortableActionProposal | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.#path(proposalId), 'utf8')) as PortableActionProposal;
      if (
        parsed.schemaVersion !== ACTION_PROPOSAL_SCHEMA_VERSION ||
        parsed.proposalId !== proposalId ||
        typeof parsed.revision !== 'number'
      ) {
        throw new Error(`Unsupported or invalid Action Proposal record: ${proposalId}`);
      }
      return parsed;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  #path(proposalId: string): string {
    return join(this.#root, 'action-proposals', `${Buffer.from(proposalId).toString('base64url')}.json`);
  }

  #lockPath(proposalId: string): string {
    return join(this.#root, 'action-proposals', '.locks', `${Buffer.from(proposalId).toString('base64url')}.lock`);
  }

  async #withFileLock<T>(proposalId: string, action: () => Promise<T>): Promise<T> {
    const path = this.#lockPath(proposalId);
    await mkdir(dirname(path), { recursive: true });
    const deadline = Date.now() + 5_000;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    while (!handle) {
      try {
        handle = await open(path, 'wx', 0o600);
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) {
          throw new ActionProposalError(
            'proposal_conflict',
            'Timed out acquiring Action Proposal CAS lock',
            proposalId,
          );
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      }
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
      return await action();
    } finally {
      await handle.close();
      await rm(path, { force: true });
    }
  }

  async #withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = previous.then(() => current);
    this.#locks.set(key, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    }
  }
}
