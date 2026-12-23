export class ConnectionLimiter {
  readonly #byPrincipal = new Map<string, number>();
  readonly #byScope = new Map<string, number>();
  #total = 0;

  constructor(
    readonly maxGlobal: number,
    readonly maxPerPrincipal: number,
    readonly maxPerScope: number,
  ) {
    positiveLimit(maxGlobal, 'maxGlobal');
    positiveLimit(maxPerPrincipal, 'maxPerPrincipal');
    positiveLimit(maxPerScope, 'maxPerScope');
  }

  acquire(principalId: string, scope?: string): (() => void) | undefined {
    const current = this.#byPrincipal.get(principalId) ?? 0;
    const scopeCount = scope ? this.#byScope.get(scope) ?? 0 : 0;
    if (
      this.#total >= this.maxGlobal ||
      current >= this.maxPerPrincipal ||
      (scope !== undefined && scopeCount >= this.maxPerScope)
    ) return undefined;
    this.#total++;
    this.#byPrincipal.set(principalId, current + 1);
    if (scope) this.#byScope.set(scope, scopeCount + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#total--;
      decrement(this.#byPrincipal, principalId);
      if (scope) decrement(this.#byScope, scope);
    };
  }
}

export class BoundedAsyncQueue<T> {
  readonly #items: T[] = [];
  readonly #waiters: Array<(value: T | undefined) => void> = [];
  #closed = false;

  constructor(readonly capacity: number) {
    positiveLimit(capacity, 'capacity');
  }

  get closed(): boolean {
    return this.#closed;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  push(value: T): boolean {
    if (this.#closed) return false;
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(value);
      return true;
    }
    if (this.#items.length >= this.capacity) return false;
    this.#items.push(value);
    return true;
  }

  drain(): T[] {
    return this.#items.splice(0);
  }

  async next(timeoutMs: number): Promise<T | undefined> {
    const value = this.#items.shift();
    if (value !== undefined) return value;
    if (this.#closed) return undefined;
    return new Promise<T | undefined>((resolve) => {
      let settled = false;
      const done = (next: T | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = this.#waiters.indexOf(done);
        if (index >= 0) this.#waiters.splice(index, 1);
        resolve(next);
      };
      const timer = setTimeout(() => done(undefined), timeoutMs);
      this.#waiters.push(done);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter(undefined);
  }
}

function decrement(counts: Map<string, number>, key: string): void {
  const next = (counts.get(key) ?? 1) - 1;
  if (next > 0) counts.set(key, next);
  else counts.delete(key);
}

function positiveLimit(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${field} must be a positive integer`);
}
