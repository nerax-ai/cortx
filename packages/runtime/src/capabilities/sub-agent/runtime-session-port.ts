import { RuntimeError } from '../../errors.js';
import type { CortxRuntime } from '../../runtime.js';
import type { WorkspaceToolMode } from '../../workspace-tool-mode.js';
import type { ChildSessionPort, ChildSessionProjection } from './service.js';

export class RuntimeChildSessionPort implements ChildSessionPort {
  readonly #runtime: CortxRuntime;

  constructor(runtime: CortxRuntime) {
    this.#runtime = runtime;
  }

  async ensureSession(input: Parameters<ChildSessionPort['ensureSession']>[0]): Promise<ChildSessionProjection> {
    try {
      return project(await this.#runtime.createSession({
        id: input.id,
        creatorPrincipalId: input.creatorPrincipalId,
        workingDirectory: input.workingDirectory,
        model: input.model,
        toolMode: input.toolMode as WorkspaceToolMode | undefined,
        approvalMode: input.approvalMode,
        capabilities: input.capabilities,
        plugins: input.plugins,
        metadata: input.metadata,
      }, { inheritResourcesFrom: typeof input.metadata.parentSessionId === 'string' ? input.metadata.parentSessionId : undefined }));
    } catch (error) {
      if (error instanceof RuntimeError && error.kind === 'conflict' && !error.details?.resourceConflict) {
        const existing = this.#runtime.getSession(input.id);
        this.#assertReusable(existing, input);
        return project(existing);
      }
      throw error;
    }
  }

  #assertReusable(
    existing: ReturnType<CortxRuntime['getSession']>,
    input: Parameters<ChildSessionPort['ensureSession']>[0],
  ): void {
    const expectedToolMode = this.#runtime.resolveToolMode(input.toolMode);
    const expectedMetadata = input.metadata;
    const metadataMatches = ['serverProfileId', 'projectId', 'parentSessionId']
      .every((key) => existing.metadata?.[key] === expectedMetadata[key]);
    if (
      existing.creatorPrincipalId !== input.creatorPrincipalId ||
      existing.workingDirectory !== input.workingDirectory ||
      existing.model !== input.model ||
      existing.toolMode !== expectedToolMode ||
      existing.approvalMode !== input.approvalMode ||
      !sameRecord(existing.capabilities, input.capabilities) ||
      !sameStrings(existing.plugins, input.plugins) ||
      !metadataMatches
    ) {
      throw new RuntimeError('conflict', 'Existing Child Session does not match the durable parent Session binding', {
        sessionId: input.id,
        recovery: 'choose_a_new_command_id_or_remove_the_conflicting_session',
      });
    }
  }

  async message(sessionId: string, message: string, commandId: string): Promise<void> {
    const session = this.#runtime.getSession(sessionId);
    const command = { commandId, expectedRuntimeIncarnation: session.runtimeIncarnation };
    if (session.isRunning) {
      await this.#runtime.followUp(sessionId, message, commandId, command);
    } else {
      await this.#runtime.prompt(sessionId, message, command);
    }
  }

  async interrupt(sessionId: string, _reason: string, commandId: string): Promise<void> {
    const session = this.#runtime.getSession(sessionId);
    if (session.isRunning) {
      await this.#runtime.abort(sessionId, { commandId, expectedRuntimeIncarnation: session.runtimeIncarnation });
    }
  }

  read(sessionId: string): ChildSessionProjection {
    return project(this.#runtime.getSession(sessionId));
  }
}

function project(session: ReturnType<CortxRuntime['getSession']>): ChildSessionProjection {
  return {
    id: session.id,
    model: session.model,
    workingDirectory: session.workingDirectory,
    toolMode: session.toolMode,
    plugins: session.plugins ? [...session.plugins] : [],
    runPhase: session.runPhase,
    resumable: session.resumable,
  };
}

function sameRecord(left: object, right: object): boolean {
  return JSON.stringify(sortedRecord(left)) === JSON.stringify(sortedRecord(right));
}

function sortedRecord(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}

function sameStrings(left: string[] | undefined, right: string[] | undefined): boolean {
  return JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort());
}
