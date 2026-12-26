import { snapshotAgentData } from '@cortx-ai/sdk';
import type { AgentLanguageClient as LanguageClient } from '@cortx-ai/sdk';
import type { AgentEvent, AgentController, CortxConfig } from './types.js';
import type { AgentCompaction, AgentRunCheckpoint, LanguageMessage, Tool } from '@cortx-ai/sdk';
import { AGENT_RUN_CHECKPOINT_SCHEMA_VERSION, createEmptyAgentRuntimeExtensions } from '@cortx-ai/sdk';
import { AgentLoopController } from './types.js';
import { agentLoop } from './loop.js';
import { emit } from './loop/events.js';
import { noopLogger } from '@cortx-ai/sdk';
import { cancellableStream } from './stream-control.js';
import { validateCompaction } from './context.js';
import { claimCheckpointOwnership, loadAgentCheckpoint } from './loop/pipeline.js';

type ResumeCheckpointResult =
  | { kind: 'none' }
  | { kind: 'checkpoint'; checkpoint: AgentRunCheckpoint }
  | { kind: 'unsupported_schema'; schemaVersion: number };

export class Cortx {
  private readonly language: LanguageClient;
  private readonly config: CortxConfig;
  private readonly tools = new Map<string, Tool>();
  private _messages: LanguageMessage[] = [];
  private _compaction?: AgentCompaction;
  private contextRevision = 0;
  private resumeCheckpointInvalidated = false;
  private readonly _sessionId: string;
  private _runId: number | undefined;
  private _controller: AgentLoopController;
  onAgentEvent?: (event: AgentEvent) => void;

  constructor(language: LanguageClient, config: CortxConfig) {
    this.language = language;
    this.config = { ...config, responseFormat: snapshotAgentData(config.responseFormat) };
    this._sessionId = config.sessionId ?? `sess_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    this._runId = config.runId;
    this._controller = new AgentLoopController({ followUpSource: config.followUpSource });
    for (const t of config.tools ?? []) this.tools.set(t.name, t);
  }

  get messages(): LanguageMessage[] {
    return snapshotAgentData(this._messages);
  }
  get compaction(): AgentCompaction | undefined {
    return snapshotAgentData(this._compaction);
  }
  get controller(): AgentController {
    return this._controller;
  }

  registerTool(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }

  setRunId(runId: number): void {
    this._runId = runId;
  }

  steer(message: string | LanguageMessage): void {
    this._controller.steer(message);
  }
  followUp(message: string | LanguageMessage): void {
    this._controller.followUp(message);
  }
  abort(reason?: string): void {
    this._controller.abort(reason);
  }

  /** Host-only facts use the same observation contract as loop facts. */
  observe(event: AgentEvent): void {
    void emit(this.config.extensions ?? createEmptyAgentRuntimeExtensions(), event, this.config.logger ?? noopLogger);
  }

  run(userMessage: string | LanguageMessage, inputId?: string): AsyncGenerator<AgentEvent> {
    let preserveHistory = false;
    return cancellableStream(
      this.runEvents(snapshotAgentData(userMessage), inputId, () => preserveHistory),
      () => {
        preserveHistory = !this._controller.isAborted;
        this.abort('Agent iterator closed');
      },
    );
  }

  private async *runEvents(
    userMessage: string | LanguageMessage,
    inputId: string | undefined,
    preserveOnClose: () => boolean,
  ): AsyncGenerator<AgentEvent> {
    this.resetControllerIfAborted();
    const extensions = this.config.extensions ?? createEmptyAgentRuntimeExtensions();
    const revision = ++this.contextRevision;
    const ownership = claimCheckpointOwnership(this.config.durableStore, this._sessionId);
    const isCurrent = () => revision === this.contextRevision && ownership.isCurrent();
    const messages = snapshotAgentData(this._messages);
    messages.push(
      typeof userMessage === 'string'
        ? { role: 'user' as const, content: [{ type: 'text' as const, text: userMessage }] }
        : userMessage,
    );
    let terminal = false;
    let done = false;
    let aborted = false;

    try {
      for await (const event of agentLoop({
        ...this.config,
        extensions,
        language: this.language,
        tools: [...this.tools.values()],
        messages,
        controller: this._controller,
        sessionId: this._sessionId,
        runId: this._runId,
        inputId,
        compaction: this.compaction,
        isContextCurrent: isCurrent,
        onCheckpointCommitted: () => {
          if (isCurrent()) this.resumeCheckpointInvalidated = false;
        },
        onCompaction: (compaction) => {
          if (!isCurrent()) return;
          this._messages = snapshotAgentData(messages);
          this._compaction = snapshotAgentData(compaction);
        },
      })) {
        if (event.type === 'done' && isCurrent()) { this._messages = snapshotAgentData(messages); done = true; }
        if (event.type === 'done' || event.type === 'error') terminal = true;
        if (event.type === 'error' && event.code === 'user_abort') aborted = true;
        yield event;
      }
    } finally {
      if (!done && isCurrent() && (preserveOnClose() || (!aborted && (terminal || !this._controller.isAborted))))
        this._messages = snapshotAgentData(messages);
      ownership.release();
    }
  }

  continue(): AsyncGenerator<AgentEvent> {
    return cancellableStream(this.continueEvents(), () => this.abort('Agent iterator closed'));
  }

  private async *continueEvents(): AsyncGenerator<AgentEvent> {
    this.resetControllerIfAborted();
    const revision = ++this.contextRevision;
    const ownership = claimCheckpointOwnership(this.config.durableStore, this._sessionId);
    const isCurrent = () => revision === this.contextRevision && ownership.isCurrent();
    try {
      const extensions = this.config.extensions ?? createEmptyAgentRuntimeExtensions();
      const resumeCheckpoint = await this.loadResumeCheckpoint();
      if (!isCurrent()) return;
      if (resumeCheckpoint.kind === 'unsupported_schema') {
        yield {
          type: 'error',
          error: new Error(`Unsupported checkpoint schema version: ${resumeCheckpoint.schemaVersion}`),
          code: 'client_error',
        };
        return;
      }
      const checkpoint = resumeCheckpoint.kind === 'checkpoint' ? resumeCheckpoint.checkpoint : undefined;
      const messages = snapshotAgentData(checkpoint?.state.messages ?? this._messages);
      let compaction = snapshotAgentData(checkpoint?.state.compaction ?? this._compaction);
      let terminal = false;
      let done = false;
      let aborted = false;
      try {
        for await (const event of agentLoop({
          ...this.config,
          extensions,
          language: this.language,
          tools: [...this.tools.values()],
          messages,
          controller: this._controller,
          sessionId: this._sessionId,
          runId: this._runId,
          resumeCheckpoint: checkpoint,
          skipInitialLlm: !checkpoint,
          compaction,
          isContextCurrent: isCurrent,
          onCheckpointCommitted: () => {
            if (isCurrent()) this.resumeCheckpointInvalidated = false;
          },
          onCompaction: (value) => {
            compaction = snapshotAgentData(value);
            if (!isCurrent()) return;
            this._messages = snapshotAgentData(messages);
            this._compaction = snapshotAgentData(value);
          },
        })) {
          if (event.type === 'done' && isCurrent()) { this._messages = snapshotAgentData(messages); done = true; }
          if (event.type === 'done' || event.type === 'error') terminal = true;
          if (event.type === 'error' && event.code === 'user_abort') aborted = true;
          yield event;
        }
      } finally {
        if (isCurrent() && !aborted && (terminal || !this._controller.isAborted)) {
          if (!done) this._messages = snapshotAgentData(messages);
          this._compaction = compaction;
        }
      }
    } finally {
      ownership.release();
    }
  }

  async runSimple(userMessage: string): Promise<string> {
    let text = '';
    for await (const event of this.run(userMessage)) {
      if (event.type === 'text') text += event.content;
    }
    return text;
  }

  clearHistory(): void {
    this.replaceMessages([]);
  }
  replaceMessages(messages: LanguageMessage[]): void {
    this.restoreContext({ messages });
    this.resumeCheckpointInvalidated = true;
  }

  /** Restore/copy one history and its optional request projection. Replacement clears the projection. */
  restoreContext(context: { messages: LanguageMessage[]; compaction?: AgentCompaction }): void {
    if (context.compaction) validateCompaction(context.messages, context.compaction);
    this.contextRevision++;
    this.abort('History replaced');
    this._messages = snapshotAgentData(context.messages);
    this._compaction = snapshotAgentData(context.compaction);
    this.resumeCheckpointInvalidated = false;
  }

  private async loadResumeCheckpoint(): Promise<ResumeCheckpointResult> {
    if (this.resumeCheckpointInvalidated) return { kind: 'none' };
    const revision = this.contextRevision;
    const checkpoint = await loadAgentCheckpoint(this.config.durableStore, this._sessionId);
    if (revision !== this.contextRevision || this.resumeCheckpointInvalidated) return { kind: 'none' };
    if (!checkpoint) return { kind: 'none' };
    if (checkpoint.schemaVersion !== AGENT_RUN_CHECKPOINT_SCHEMA_VERSION) {
      return { kind: 'unsupported_schema', schemaVersion: checkpoint.schemaVersion };
    }
    if (checkpoint.state.terminal) return { kind: 'none' };
    if (!checkpoint.state.messages?.length) return { kind: 'none' };
    return { kind: 'checkpoint', checkpoint };
  }

  private resetControllerIfAborted(): void {
    if (this._controller.isAborted) {
      this._controller = new AgentLoopController({ followUpSource: this.config.followUpSource });
    }
  }
}
