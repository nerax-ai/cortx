import { EffectScope } from '@nerax-ai/plugin';
import type { CortxHostScopeKind } from '@cortx-ai/sdk';

/** Cortx adds business scope identity; resource ownership stays in EffectScope. */
export class CortxHostScope extends EffectScope {
  constructor(
    name: string,
    readonly kind: CortxHostScopeKind,
    parentSignal?: AbortSignal,
    private readonly cleanupTimeoutMs = 10_000,
  ) {
    super({ name, signal: parentSignal, cleanupTimeoutMs });
  }

  child(name: string, kind: CortxHostScopeKind, cleanupTimeoutMs = this.cleanupTimeoutMs): CortxHostScope {
    return this.ownChild(new CortxHostScope(name, kind, this.signal, cleanupTimeoutMs));
  }
}

/** Bound uncooperative contribution factories; ownership/cleanup remains in EffectScope. */
export function awaitHostOperation<T>(pending: Promise<T>, signal: AbortSignal, timeoutMs = 10_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort); complete();
    };
    const abort = () => finish(() => reject(signal.reason ?? new Error('Host scope revoked')));
    const timer = setTimeout(() => finish(() => reject(new Error('Contribution factory timed out'))), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    pending.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
  });
}
