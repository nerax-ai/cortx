import type {
  PortableActionDescriptor,
  PortableActorEnvelope,
  PortableCommandEnvelope,
  PortableEffectFact,
  PortableEgressPolicy,
  PortableJsonValue,
} from '@cortx-ai/sdk';
import { actorHasCapabilities, isAuthenticatedHuman } from '../actors/index.js';
import { egressPolicyIsSubset, normalizeEgressPolicy } from './egress.js';

export type AdmissionDeniedCode =
  | 'use_case_mismatch'
  | 'scope_not_applicable'
  | 'missing_scope'
  | 'duplicate_scope'
  | 'missing_scope_revision'
  | 'revision_mismatch'
  | 'version_fence_mismatch'
  | 'effect_expanded'
  | 'egress_required'
  | 'egress_expanded'
  | 'capability_missing'
  | 'authenticated_human_required';

export type ActionAdmissionDecision =
  | { kind: 'direct'; effects: PortableEffectFact[]; egress: PortableEgressPolicy }
  | { kind: 'proposal-required'; reason: string; effects: PortableEffectFact[]; egress: PortableEgressPolicy }
  | { kind: 'human-only'; reason: string }
  | { kind: 'attention-required'; reason: string }
  | { kind: 'denied'; code: AdmissionDeniedCode; reason: string };

export interface ActionAdmissionRequest<TInput extends PortableJsonValue = PortableJsonValue> {
  actor: PortableActorEnvelope;
  descriptor: PortableActionDescriptor;
  command: PortableCommandEnvelope<TInput>;
  requestedEffects?: PortableEffectFact[];
  requestedEgress?: PortableEgressPolicy;
  unattended?: boolean;
}

const FULL_ACCESS_EFFECTS = new Set(['workspace.read', 'workspace.write', 'process.spawn', 'process.signal']);

export class ActionAdmissionBoundary {
  admit<TInput extends PortableJsonValue>(request: ActionAdmissionRequest<TInput>): ActionAdmissionDecision {
    const { actor, command, descriptor } = request;
    if (command.useCaseId !== descriptor.useCaseId) {
      return denied('use_case_mismatch', 'Command use case does not match its local action descriptor');
    }

    const scopeDecision = validateScopes(command, descriptor);
    if (scopeDecision) return scopeDecision;

    const effects = normalizeEffects(request.requestedEffects ?? descriptor.effects);
    if (!effectsAreSubset(effects, descriptor.effects)) {
      return denied('effect_expanded', 'Requested effects exceed the action descriptor');
    }
    let egress: PortableEgressPolicy;
    try {
      egress = normalizeEgressPolicy(request.requestedEgress ?? descriptor.egress);
    } catch {
      return denied('egress_expanded', 'Requested egress contains an invalid or unreviewed destination');
    }
    if (effects.some((effect) => effect.kind === 'external.write') && egress.destinations.length === 0) {
      return denied('egress_required', 'External writes require a reviewed destination');
    }
    if (!egressPolicyIsSubset(egress, descriptor.egress)) {
      return denied('egress_expanded', 'Requested destinations or data classes exceed the reviewed egress policy');
    }
    if (!actorHasCapabilities(actor, descriptor.requiredCapabilities)) {
      return denied('capability_missing', 'Actor lacks one or more required capabilities');
    }

    const unattended = request.unattended === true || actor.kind === 'automation';
    if (unattended && descriptor.unattendedEligibility !== 'allowed') {
      return { kind: 'attention-required', reason: 'Unattended work requires authenticated human attention' };
    }
    if (effects.some((effect) => effect.kind === 'secret.submit') && !isAuthenticatedHuman(actor)) {
      return denied('authenticated_human_required', 'Secret submission requires an authenticated human actor');
    }
    if (descriptor.agentClass === 'human-only' && !isAuthenticatedHuman(actor)) {
      return { kind: 'human-only', reason: 'This action may only be executed by an authenticated human' };
    }
    if (descriptor.approvalPolicy === 'authenticated-human' && actor.kind === 'human' && !actor.authenticated) {
      return denied('authenticated_human_required', 'This action requires an authenticated human channel');
    }

    if (descriptor.agentClass === 'proposal' && !isAuthenticatedHuman(actor)) {
      const sessionScoped = command.scopes.some((scope) => scope.type === 'session');
      if (
        actor.executionProfile === 'full-access' &&
        sessionScoped &&
        effects.every((effect) => FULL_ACCESS_EFFECTS.has(effect.kind))
      ) {
        return { kind: 'direct', effects, egress };
      }
      return { kind: 'proposal-required', reason: 'The action requires authenticated human review', effects, egress };
    }
    return { kind: 'direct', effects, egress };
  }
}

function validateScopes(
  command: PortableCommandEnvelope,
  descriptor: PortableActionDescriptor,
): Extract<ActionAdmissionDecision, { kind: 'denied' }> | undefined {
  const requirements = new Map(descriptor.applicableScopes.map((scope) => [scope.kind, scope]));
  const seen = new Set<string>();
  for (const scope of command.scopes) {
    if (!requirements.has(scope.type)) return denied('scope_not_applicable', `Scope ${scope.type} is not applicable`);
    if (seen.has(scope.type)) return denied('duplicate_scope', `Scope ${scope.type} is duplicated`);
    seen.add(scope.type);
    if (requirements.get(scope.type)?.revision === 'required' && !scope.revision) {
      return denied('missing_scope_revision', `Scope ${scope.type} requires its actual aggregate revision`);
    }
  }
  for (const requirement of descriptor.applicableScopes) {
    if (requirement.presence === 'required' && !seen.has(requirement.kind)) {
      return denied('missing_scope', `Required scope ${requirement.kind} is absent`);
    }
  }

  if (descriptor.versionFence.kind === 'runtime-incarnation') {
    if (command.expected.kind !== 'runtime-incarnation') {
      return denied('version_fence_mismatch', 'Command requires a Runtime incarnation fence');
    }
    return undefined;
  }
  if (command.expected.kind !== 'resource-revision') {
    return denied('version_fence_mismatch', 'Command requires a resource revision fence');
  }
  const targetScope = descriptor.versionFence.scope;
  const target = command.scopes.find((scope) => scope.type === targetScope);
  if (!target?.revision) {
    return denied('missing_scope_revision', `Scope ${targetScope} requires its actual aggregate revision`);
  }
  if (target.revision !== command.expected.value) {
    return denied('revision_mismatch', 'Command expected revision does not match its target scope revision');
  }
  return undefined;
}

function effectsAreSubset(requested: PortableEffectFact[], reviewed: PortableEffectFact[]): boolean {
  const allowed = new Set(normalizeEffects(reviewed).map(effectKey));
  return requested.every((effect) => allowed.has(effectKey(effect)));
}

function normalizeEffects(effects: readonly PortableEffectFact[]): PortableEffectFact[] {
  const entries = new Map(effects.map((effect) => [effectKey(effect), structuredClone(effect)]));
  return [...entries.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, effect]) => effect);
}

function effectKey(effect: PortableEffectFact): string {
  return `${effect.kind}:${effect.target ? JSON.stringify(effect.target) : ''}`;
}

function denied(code: AdmissionDeniedCode, reason: string): Extract<ActionAdmissionDecision, { kind: 'denied' }> {
  return { kind: 'denied', code, reason };
}
