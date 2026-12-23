export type WorkbenchContributionArea = 'side-pane';

export type WorkbenchContributionContent =
  | { kind: 'extension'; key: string }
  | { kind: 'activity' }
  | { kind: 'context' }
  | { kind: 'files' }
  | { kind: 'artifacts' }
  | { kind: 'knowledge' }
  | { kind: 'search' }
  | { kind: 'changes' }
  | { kind: 'review' }
  | { kind: 'terminal' }
  | { kind: 'jobs' }
  | { kind: 'browser' };

export interface WorkbenchContribution {
  id: string;
  area: WorkbenchContributionArea;
  label: string;
  order: number;
  content: WorkbenchContributionContent;
}

export class WorkbenchContributionRegistry {
  readonly #entries = new Map<string, WorkbenchContribution>();
  readonly #listeners = new Set<() => void>();
  #snapshot: WorkbenchContribution[] = [];

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): WorkbenchContribution[] => this.#snapshot;

  register(contribution: WorkbenchContribution): () => void {
    if (!contribution.id.trim()) throw new Error('Workbench contribution id is required');
    if (this.#entries.has(contribution.id)) {
      throw new Error(`Workbench contribution already registered: ${contribution.id}`);
    }
    this.#entries.set(contribution.id, freezeContribution(contribution));
    this.#publish();
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.#entries.delete(contribution.id);
      this.#publish();
    };
  }

  #publish(): void {
    this.#snapshot = [...this.#entries.values()].sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // One consumer cannot break contribution registration or disposal.
      }
    }
  }
}

export function createDefaultWorkbenchRegistry(): WorkbenchContributionRegistry {
  const registry = new WorkbenchContributionRegistry();
  registry.register({ id: 'activity', area: 'side-pane', label: 'Activity', order: 10, content: { kind: 'activity' } });
  registry.register({ id: 'context', area: 'side-pane', label: 'Context', order: 20, content: { kind: 'context' } });
  registry.register({ id: 'files', area: 'side-pane', label: 'Files', order: 30, content: { kind: 'files' } });
  registry.register({ id: 'artifacts', area: 'side-pane', label: 'Artifacts', order: 40, content: { kind: 'artifacts' } });
  registry.register({ id: 'knowledge', area: 'side-pane', label: 'Knowledge', order: 50, content: { kind: 'knowledge' } });
  registry.register({ id: 'search', area: 'side-pane', label: 'Search', order: 60, content: { kind: 'search' } });
  registry.register({ id: 'changes', area: 'side-pane', label: 'Changes', order: 70, content: { kind: 'changes' } });
  registry.register({ id: 'review', area: 'side-pane', label: 'Review', order: 80, content: { kind: 'review' } });
  registry.register({ id: 'terminal', area: 'side-pane', label: 'Terminal', order: 90, content: { kind: 'terminal' } });
  registry.register({ id: 'jobs', area: 'side-pane', label: 'Jobs', order: 100, content: { kind: 'jobs' } });
  registry.register({ id: 'browser', area: 'side-pane', label: 'Browser', order: 110, content: { kind: 'browser' } });
  return registry;
}

function freezeContribution(contribution: WorkbenchContribution): WorkbenchContribution {
  return Object.freeze({ ...contribution, content: Object.freeze({ ...contribution.content }) });
}
