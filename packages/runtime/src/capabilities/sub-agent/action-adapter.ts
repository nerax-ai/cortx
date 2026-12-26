import {
  PORTABLE_ENVELOPE_PROTOCOL_VERSION,
  type PortableActorEnvelope,
  type PortableChildSessionCreationResult,
  type PortableCommandEnvelope,
  type PortableJsonValue,
  type PortableProjectSession,
} from '@cortx-ai/sdk';
import type { ChildAgentDomainService } from './service.js';

export class ChildAgentActionAdapter {
  readonly #service: ChildAgentDomainService;
  readonly #actor: PortableActorEnvelope;

  constructor(service: ChildAgentDomainService, actor: PortableActorEnvelope) {
    this.#service = service;
    this.#actor = structuredClone(actor);
  }

  createChildSession(input: {
    commandId: string;
    projectId: string;
    parentSessionId: string;
    expectedParentRevision: number;
    title: string;
    prompt: string;
    delegation: Record<string, PortableJsonValue>;
    budget?: Record<string, PortableJsonValue>;
  }): Promise<PortableChildSessionCreationResult> {
    const envelope: PortableCommandEnvelope = {
      kind: 'command',
      protocolVersion: PORTABLE_ENVELOPE_PROTOCOL_VERSION,
      commandId: input.commandId,
      useCaseId: 'uc.child-session.create',
      actor: { principalId: this.#actor.principalId, delegationChain: this.#actor.delegationChain.map((hop) => hop.actorId) },
      scopes: [
        { type: 'project', id: input.projectId },
        { type: 'session', id: input.parentSessionId, revision: String(input.expectedParentRevision) },
      ],
      expected: { kind: 'resource-revision', value: String(input.expectedParentRevision) },
      input: {
        title: input.title,
        prompt: input.prompt,
        delegation: input.delegation,
        ...(input.budget ? { budget: input.budget } : {}),
      },
    };
    return this.#service.executeCommand(envelope, this.#actor, 'agent-tool') as Promise<PortableChildSessionCreationResult>;
  }

  messageChild(input: { commandId: string; parentSessionId: string; childSessionId: string; expectedRevision: number; message: string }): Promise<PortableProjectSession> {
    return this.#service.messageChild({ actor: this.#actor, ...input });
  }

  interruptChild(input: { commandId: string; parentSessionId: string; childSessionId: string; expectedRevision: number; reason?: string }): Promise<PortableProjectSession> {
    return this.#service.interruptChild({ actor: this.#actor, ...input });
  }
}
