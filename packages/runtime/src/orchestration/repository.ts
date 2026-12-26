import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type {
  PortableAutomation,
  PortableGoal,
  PortablePlan,
  PortableTemplate,
  PortableTodo,
  PortableWorkflowDefinition,
  PortableWorkflowRun,
} from '@cortx-ai/sdk';
import type { AggregateCommitInput } from '../commit-log/index.js';
import { isNodeError, writeAtomicJson } from '../durable/files.js';
import { recoverAgentPresetContainer } from '../product-sessions/preset.js';

export const ORCHESTRATION_STORE_SCHEMA_VERSION = 2 as const;

export interface OrchestrationCommandReceipt {
  commandId: string;
  useCaseId: string;
  payloadHash: string;
  result: unknown;
}

export interface OrchestrationStoreSnapshot {
  schemaVersion: typeof ORCHESTRATION_STORE_SCHEMA_VERSION;
  generation: number;
  goals: PortableGoal[];
  plans: PortablePlan[];
  todos: PortableTodo[];
  templates: PortableTemplate[];
  workflows: PortableWorkflowDefinition[];
  workflowRuns: PortableWorkflowRun[];
  automations: PortableAutomation[];
  commands: OrchestrationCommandReceipt[];
  pendingCommits: AggregateCommitInput[];
}

export interface OrchestrationRepository {
  load(): Promise<OrchestrationStoreSnapshot>;
  compareAndSwap(expectedGeneration: number, next: OrchestrationStoreSnapshot): Promise<boolean>;
}

export class MemoryOrchestrationRepository implements OrchestrationRepository {
  #snapshot = emptyOrchestrationSnapshot();
  async load(): Promise<OrchestrationStoreSnapshot> { return structuredClone(this.#snapshot); }
  async compareAndSwap(expectedGeneration: number, next: OrchestrationStoreSnapshot): Promise<boolean> {
    if (this.#snapshot.generation !== expectedGeneration) return false;
    this.#snapshot = structuredClone(next);
    return true;
  }
}

export class FileOrchestrationRepository implements OrchestrationRepository {
  readonly #path: string;
  constructor(root: string) { this.#path = join(resolve(root), 'orchestration', 'state.json'); }

  async load(): Promise<OrchestrationStoreSnapshot> {
    try {
      return parseSnapshot(JSON.parse(await readFile(this.#path, 'utf8')));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return emptyOrchestrationSnapshot();
      if (error instanceof SyntaxError) throw new Error(`Invalid orchestration JSON: ${this.#path}`, { cause: error });
      throw error;
    }
  }

  async compareAndSwap(expectedGeneration: number, next: OrchestrationStoreSnapshot): Promise<boolean> {
    return this.#withLock(async () => {
      const current = await this.load();
      if (current.generation !== expectedGeneration) return false;
      await writeAtomicJson(this.#path, { ...next, schemaVersion: ORCHESTRATION_STORE_SCHEMA_VERSION });
      return true;
    });
  }

  async #withLock<T>(action: () => Promise<T>): Promise<T> {
    const path = `${this.#path}.lock`;
    await mkdir(dirname(path), { recursive: true });
    const deadline = Date.now() + 5_000;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    while (!handle) {
      try {
        handle = await open(path, 'wx', 0o600);
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'EEXIST') throw error;
        await this.#recoverStaleLock(path);
        if (Date.now() >= deadline) throw new Error('Timed out acquiring orchestration CAS lock');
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

  async #recoverStaleLock(path: string): Promise<void> {
    const recoveryPath = `${path}.recovery`;
    let recoveryHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      recoveryHandle = await open(recoveryPath, 'wx', 0o600);
    } catch (error) {
      if (isNodeError(error) && error.code === 'EEXIST') {
        if (await staleLock(recoveryPath)) await rm(recoveryPath, { force: true });
        return;
      }
      throw error;
    }
    try {
      await recoveryHandle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
      if (await staleLock(path)) await rm(path, { force: true });
    } finally {
      await recoveryHandle.close();
      await rm(recoveryPath, { force: true });
    }
  }
}

async function staleLock(path: string): Promise<boolean> {
  try {
    const [raw, metadata] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    let record: { pid?: unknown } | undefined;
    try { record = JSON.parse(raw) as { pid?: unknown }; } catch {}
    if (typeof record?.pid === 'number' && Number.isSafeInteger(record.pid) && record.pid > 0) return !processIsAlive(record.pid);
    return Date.now() - metadata.mtimeMs > 30_000;
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(isNodeError(error) && error.code === 'ESRCH');
  }
}

export function emptyOrchestrationSnapshot(): OrchestrationStoreSnapshot {
  return {
    schemaVersion: ORCHESTRATION_STORE_SCHEMA_VERSION,
    generation: 0,
    goals: [],
    plans: [],
    todos: [],
    templates: [],
    workflows: [],
    workflowRuns: [],
    automations: [],
    commands: [],
    pendingCommits: [],
  };
}

function parseSnapshot(value: unknown): OrchestrationStoreSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unsupported orchestration record');
  const record = value as Omit<Partial<OrchestrationStoreSnapshot>, 'schemaVersion'> & { schemaVersion?: number };
  const arrays: Array<keyof OrchestrationStoreSnapshot> = [
    'goals', 'plans', 'todos', 'templates', 'workflows', 'workflowRuns', 'automations', 'commands', 'pendingCommits',
  ];
  if (
    (record.schemaVersion !== 1 && record.schemaVersion !== ORCHESTRATION_STORE_SCHEMA_VERSION) ||
    !Number.isSafeInteger(record.generation) ||
    arrays.some((field) => !Array.isArray(record[field]))
  ) throw new Error('Unsupported orchestration record');
  const snapshot = structuredClone({ ...record, schemaVersion: ORCHESTRATION_STORE_SCHEMA_VERSION } as OrchestrationStoreSnapshot);
  snapshot.templates = snapshot.templates.map(recoverTemplate);
  snapshot.commands = snapshot.commands.map(receipt => {
    if (!receipt.result || typeof receipt.result !== 'object') return receipt;
    if (['uc.template.create', 'uc.template.update'].includes(receipt.useCaseId) && 'templateId' in receipt.result) {
      return { ...receipt, result: recoverTemplate(receipt.result as PortableTemplate) };
    }
    if (receipt.useCaseId === 'uc.template.apply') {
      const result = receipt.result as { template?: PortableTemplate; session?: { effectiveConfiguration: unknown } };
      return { ...receipt, result: { ...result,
        ...(result.template ? { template: recoverTemplate(result.template) } : {}),
        ...(result.session ? { session: { ...result.session, effectiveConfiguration: recoverAgentPresetContainer(result.session.effectiveConfiguration) } } : {}),
      } };
    }
    return receipt;
  });
  // Do not rewrite append-only history or pending payloads already fingerprinted by the commit log.
  return snapshot;
}

function recoverTemplate(template: PortableTemplate): PortableTemplate {
  return { ...template, body: recoverAgentPresetContainer(template.body) };
}
