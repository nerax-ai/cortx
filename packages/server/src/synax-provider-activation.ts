import { randomUUID } from 'node:crypto';
import type { SecretRef } from '@nerax-ai/plugin';
import type { Synax, SynaxSecretResolutionRequest } from '@synax-ai/core';
import type { GroupConfig, Provider, ProviderConfig } from '@synax-ai/sdk';
import { AdminDomainError, type PreparedAdminProvider, type ProviderValidationResult, type SynaxProviderConfiguration } from '@cortx-ai/runtime';

const TRANSIENT_SECRET_BACKEND = 'cortx-admin-transient';

interface PendingProviderSecret {
  canonicalId: string;
  instanceId: string;
  field: 'apiKey';
  name: string;
  plaintext: string;
}

/**
 * Adapts the Admin domain's in-memory validation credential to Synax's
 * SecretRef-only contribution contract without persisting or logging it.
 */
export class SynaxProviderActivationBridge {
  readonly #pending = new Map<string, PendingProviderSecret>();
  // Ownership receipts only. Synax remains the sole routing/catalog source.
  readonly #ownedGroups = new WeakMap<Synax, Map<string, GroupConfig>>();

  readonly resolveSecret = async (
    ref: SecretRef,
    request: SynaxSecretResolutionRequest,
  ): Promise<string | undefined> => {
    if (ref.backend !== TRANSIENT_SECRET_BACKEND) return undefined;
    const pending = this.#pending.get(ref.revision);
    if (
      !pending
      || ref.name !== pending.name
      || request.type !== 'provider'
      || request.canonicalId !== pending.canonicalId
      || request.instanceId !== pending.instanceId
      || request.field !== pending.field
    ) return undefined;
    return pending.plaintext;
  };

  async activate(synax: Synax, configuration: SynaxProviderConfiguration): Promise<void> {
    const prepared = await this.prepare(synax, configuration);
    await prepared.commit();
  }

  async remove(synax: Synax, id: string): Promise<void> {
    const owned = this.#ownedGroups.get(synax)?.get(id);
    if (owned && synax.getGroup(id) === owned) synax.markGroupRemoved(id);
    this.#ownedGroups.get(synax)?.delete(id);
    const status = await synax.markProviderRemoved(id);
    if (status.health === 'degraded') throw failure('Provider was withdrawn but cleanup failed; retry removal');
  }

  async prepare(
    synax: Synax,
    configuration: SynaxProviderConfiguration,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<PreparedAdminProvider> {
    const model = upstreamModel(synax, configuration);
    const previousGroup = synax.getGroup(configuration.id);
    const owned = this.#ownedGroups.get(synax)?.get(configuration.id);
    const reusable = previousGroup?.members.length === 1 && previousGroup.members[0]?.provider === configuration.id
      && (previousGroup.members[0].model ?? previousGroup.members[0].default) === model;
    if (previousGroup && previousGroup !== owned && !reusable) {
      throw failure('Provider ID conflicts with an existing model group; choose a different Provider ID');
    }
    const revision = randomUUID();
    const name = `provider:${configuration.id}:apiKey`;
    const ref: SecretRef = { backend: TRANSIENT_SECRET_BACKEND, name, revision };
    this.#pending.set(revision, {
      canonicalId: configuration.use,
      instanceId: configuration.id,
      field: 'apiKey',
      name,
      plaintext: configuration.options.apiKey,
    });
    const { upstreamModel: _model, ...providerConfiguration } = configuration;
    const durable: ProviderConfig = {
      ...providerConfiguration,
      options: {
        ...configuration.options,
        apiKey: { backend: ref.backend, name: ref.name, revision: ref.revision },
      },
    };
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    let allowPublication!: () => void;
    const gate = new Promise<void>((resolve) => { allowPublication = resolve; });
    let ready!: (health: ProviderValidationResult) => void;
    let notReady!: (error: unknown) => void;
    const prepared = new Promise<ProviderValidationResult>((resolve, reject) => { ready = resolve; notReady = reject; });
    let mode: 'prepared' | 'committed' | 'aborted' = 'prepared';
    let validatedLanguage: Provider['language'];
    let validationScope: AbortSignal | undefined;
    const mutation = synax.updateProvider(durable, {
      signal,
      timeoutMs: options.timeoutMs,
      validate: async (candidate, candidateSignal) => {
        if (!candidate.language) throw failure('Provider has no language capability');
        validatedLanguage = candidate.language;
        validationScope = candidateSignal;
        await validatedLanguage.generate({
          model,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK.' }] }],
          maxOutputTokens: 1,
          abortSignal: candidateSignal,
        });
        candidateSignal.throwIfAborted();
        ready({ status: 'healthy', checkedAt: Date.now(), models: [{ id: model, name: model }] });
        // Synax owns the deadline, cancellation, generation check and candidate cleanup.
        // Releasing this gate does not bypass its final ownership check.
        await gate;
        candidateSignal.throwIfAborted();
      },
    });
    // Observe immediately: a timeout may occur while Admin is persisting its intent.
    const outcome = mutation.then(() => ({ ok: true as const }), () => ({ ok: false as const }));
    void outcome.then((result) => {
      this.#pending.delete(revision);
      allowPublication();
      if (!result.ok) notReady(failure('Provider probe failed, timed out or was cancelled; check the credential, destination and upstream model'));
    });
    const ensureCleanup = async () => {
      try { await synax.retryProviderCleanup(configuration.id); }
      catch { throw failure('Provider candidate cleanup failed; retry the operation'); }
    };
    let health: ProviderValidationResult;
    try { health = await prepared; }
    catch (error) { await ensureCleanup(); throw error; }
    let committed: Promise<void> | undefined;
    return {
      health,
      commit: () => committed ??= (async () => {
        if (mode === 'aborted') throw failure('Provider preparation was aborted');
        if (mode === 'prepared' && synax.getGroup(configuration.id) !== previousGroup) {
          controller.abort();
          allowPublication();
          await outcome;
          await ensureCleanup();
          throw failure('Provider model group changed during preparation; retry');
        }
        mode = 'committed';
        allowPublication();
        if (!(await outcome).ok) {
          await ensureCleanup();
          throw failure('Provider publication failed or its preparation expired; retry the operation');
        }
        const status = synax.listProviderStatuses().find((entry) => entry.id === configuration.id);
        // Synax may wrap the candidate to provide a local model catalog.
        // The capability we actually probed and its generation must still be live.
        const published = synax.getProvider(configuration.id);
        if (!validatedLanguage || !validationScope || validationScope.aborted ||
          published?.id !== configuration.id || published.language !== validatedLanguage || status?.health !== 'healthy') {
          throw failure('Provider publication or previous instance cleanup did not complete successfully');
        }
        if (!previousGroup || previousGroup === owned) {
          if (synax.getGroup(configuration.id) !== previousGroup) {
            throw failure('Provider model group changed during publication; retry without overwriting that group');
          }
          const group: GroupConfig = { id: configuration.id, members: [{ provider: configuration.id, model }] };
          synax.addGroup(group);
          let groups = this.#ownedGroups.get(synax);
          if (!groups) this.#ownedGroups.set(synax, groups = new Map());
          groups.set(configuration.id, group);
        }
      })(),
      abort: async () => {
        if (mode === 'committed') throw failure('A committed Provider cannot be aborted');
        mode = 'aborted';
        controller.abort();
        allowPublication();
        await outcome;
        await ensureCleanup();
      },
    };
  }
}

function upstreamModel(synax: Synax, configuration: SynaxProviderConfiguration): string {
  if (configuration.upstreamModel?.trim()) return configuration.upstreamModel.trim();
  const members = synax.listGroups().flatMap((group) => group.members)
    .filter((member) => member.provider === configuration.id);
  const models = [...new Set(members.flatMap((member) => member.model?.trim() ? [member.model.trim()] : member.default?.trim() ? [member.default.trim()] : []))];
  if (models.length === 1) return models[0]!;
  throw failure('Specify an upstream model ID; existing Provider groups do not identify a unique upstream model');
}

function failure(message: string): AdminDomainError {
  return new AdminDomainError('validation_failed', message);
}
