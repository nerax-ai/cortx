import type { AgentInputDelivery, AgentFollowUpSource, DeliveryMode } from '@cortx-ai/core';
import { RuntimeError } from '../errors.js';
import type { RuntimeFollowUpAdmission } from '../session.js';

const MAX_FOLLOW_UP_ADMISSIONS = 256;

export class RuntimeInputSource implements AgentFollowUpSource {
  readonly #admissions = new Map<string, RuntimeFollowUpAdmission>();
  readonly #claimed = new Set<string>();

  constructor(admissions: Iterable<RuntimeFollowUpAdmission> = []) {
    for (const admission of admissions) this.#admissions.set(admission.inputId, { ...admission });
  }

  get hasFollowUps(): boolean {
    return this.#nextQueued() !== undefined;
  }

  get hasSteering(): boolean {
    return this.#nextQueued('steer') !== undefined;
  }

  promote(inputId: string, runId: number): void {
    const item = this.#admissions.get(inputId);
    if (!item || item.runId !== runId || item.state !== 'queued' || this.#claimed.has(inputId))
      throw new RuntimeError('conflict', 'Input is no longer available in the active run');
    item.mode = 'steer';
  }

  included(ids: string[], iteration: number): void {
    for (const id of ids) {
      const item = this.#admissions.get(id);
      if (item?.delivery === 'submitted') {
        item.delivery = 'included';
        item.iteration = iteration;
      }
    }
  }

  get size(): number {
    return this.#admissions.size;
  }

  admit(
    inputId: string,
    message: string,
    admissionSequence: number,
    acceptedAt = Date.now(),
    runId?: number,
    mode: 'steer' | 'follow_up' = 'follow_up',
  ): RuntimeFollowUpAdmission {
    const existing = this.#admissions.get(inputId);
    if (existing) {
      if (existing.message !== message || existing.runId !== runId || (existing.mode ?? 'follow_up') !== mode) {
        throw new RuntimeError('invalid_request', 'Follow-up input id was already used with a different payload', {
          inputId,
        });
      }
      return { ...existing };
    }

    this.#makeCapacity();
    const admission: RuntimeFollowUpAdmission = {
      inputId,
      message,
      acceptedAt,
      admissionSequence,
      state: 'queued', delivery: 'accepted', runId, mode,
    };
    this.#admissions.set(inputId, admission);
    return { ...admission };
  }

  get(inputId: string): RuntimeFollowUpAdmission | undefined {
    const admission = this.#admissions.get(inputId);
    return admission ? { ...admission } : undefined;
  }

  values(): RuntimeFollowUpAdmission[] {
    return [...this.#admissions.values()].map((admission) => ({ ...admission }));
  }

  replace(admissions: Iterable<RuntimeFollowUpAdmission>): void {
    this.#admissions.clear();
    this.#claimed.clear();
    for (const admission of admissions) this.#admissions.set(admission.inputId, { ...admission });
  }

  visible(): RuntimeFollowUpAdmission[] {
    return this.values().filter(item => !item.dismissed && item.mode !== 'steer' && (item.state === 'queued' || item.state === 'interrupted'));
  }

  removeUndelivered(): void {
    this.interruptQueued();
    for (const item of this.#admissions.values()) {
      if (item.state === 'interrupted') item.dismissed = true;
    }
  }

  interruptQueued(): void {
    for (const [inputId, admission] of this.#admissions) {
      if (admission.state === 'queued') this.#admissions.set(inputId, { ...admission, state: 'interrupted', delivery: 'interrupted' });
    }
    this.#claimed.clear();
  }

  acknowledge(inputId: string, rejected = false): boolean {
    const admission = this.#admissions.get(inputId);
    if (!admission || admission.state !== 'queued' || !this.#claimed.has(inputId)) return false;
    this.#claimed.delete(inputId);
    this.#admissions.set(inputId, { ...admission, state: 'delivered', delivery: rejected ? 'rejected' : 'submitted' });
    return true;
  }

  cancel(inputId: string): RuntimeFollowUpAdmission | undefined {
    const admission = this.#admissions.get(inputId);
    if (!admission) return undefined;
    if (admission.state === 'delivered' || admission.state === 'cancelled' || admission.dismissed) return undefined;
    if (this.#claimed.has(inputId)) {
      throw new RuntimeError('conflict', 'Follow-up is already being delivered and can no longer be cancelled', {
        inputId,
      });
    }
    this.#admissions.set(inputId, { ...admission, state: 'cancelled', delivery: 'cancelled' });
    return { ...admission };
  }

  consumeFollowUps(mode: DeliveryMode): AgentInputDelivery[] {
    return this.#consume('follow_up', mode);
  }

  consumeSteering(mode: DeliveryMode): AgentInputDelivery[] {
    return this.#consume('steer', mode);
  }

  #consume(kind: 'steer' | 'follow_up', mode: DeliveryMode): AgentInputDelivery[] {
    const queued = [...this.#admissions.entries()].filter(
      ([inputId, admission]) => (admission.mode ?? 'follow_up') === kind && admission.state === 'queued' && !this.#claimed.has(inputId),
    );
    const selected = mode === 'one-at-a-time' ? queued.slice(0, 1) : queued;
    return selected.map(([inputId, admission]) => {
      this.#claimed.add(inputId);
      return {
        inputId,
        message: { role: 'user', content: [{ type: 'text', text: admission.message }] },
      } satisfies AgentInputDelivery;
    });
  }

  #nextQueued(kind: 'steer' | 'follow_up' = 'follow_up'): RuntimeFollowUpAdmission | undefined {
    return [...this.#admissions.values()].find(
      (admission) => (admission.mode ?? 'follow_up') === kind && admission.state === 'queued' && !this.#claimed.has(admission.inputId),
    );
  }

  #makeCapacity(): void {
    if (this.#admissions.size < MAX_FOLLOW_UP_ADMISSIONS) return;
    const delivered = [...this.#admissions.entries()].find(([, admission]) => admission.state === 'delivered'
      || admission.state === 'cancelled' || admission.dismissed);
    if (delivered) {
      this.#admissions.delete(delivered[0]);
      return;
    }
    throw new RuntimeError('capacity_exceeded', 'Maximum queued follow-ups reached', {
      maxQueuedInputs: MAX_FOLLOW_UP_ADMISSIONS,
    });
  }
}
