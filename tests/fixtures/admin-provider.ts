import type { AdminProviderAdapter, ProviderValidationResult, SynaxProviderConfiguration } from '../../packages/runtime/src/admin/service';

/** Deliberate in-memory adapter for domain tests; no upstream requests. */
export function adminProviderFixture(probe: (configuration: SynaxProviderConfiguration) => Promise<ProviderValidationResult>): AdminProviderAdapter {
  const live = new Map<string, SynaxProviderConfiguration>();
  return {
    async prepare(configuration) {
      const health = await probe(configuration);
      let aborted = false;
      return {
        health,
        async commit() {
          if (aborted) throw Error('fixture preparation aborted');
          live.set(configuration.id, configuration);
        },
        async abort() { aborted = true; },
      };
    },
    async remove(id) { live.delete(id); },
  };
}
