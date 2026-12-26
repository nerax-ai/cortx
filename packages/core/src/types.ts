import type { LanguageMessage } from '@synax-ai/sdk';
import { validateInteraction, validInteractionAnswer, type InteractionRequest, type InteractionAnswer, type InteractionOptions, type InteractionResult } from '@cortx-ai/sdk';
import type {
  AgentDurableRunStore,
  AgentRunLimits,
  AgentRunRecorder,
  AgentTracer,
  Logger,
  AgentEvent,
  AgentDoneUsage,
  Tool,
  ErrorCode,
} from '@cortx-ai/sdk';

export type { AgentDoneUsage, AgentEvent, ErrorCode };

export type DeliveryMode = 'all' | 'one-at-a-time';

export interface AgentInputDelivery {
  message: LanguageMessage;
  inputId?: string;
}

export interface AgentFollowUpSource {
  readonly hasSteering?: boolean;
  consumeSteering?(mode: DeliveryMode): AgentInputDelivery[];
  readonly hasFollowUps: boolean;
  consumeFollowUps(mode: DeliveryMode): AgentInputDelivery[];
}

export interface AgentLoopControllerOptions {
  followUpSource?: AgentFollowUpSource;
}

export interface AgentController {
  steer(message: string | LanguageMessage, inputId?: string): void;
  followUp(message: string | LanguageMessage): void;
  abort(reason?: string): void;
  answerUser(toolCallId: string, response: string): boolean;
  answerInteraction(requestId: string, answer: InteractionAnswer): boolean;
  requestInteraction(request: InteractionRequest, publish: (event: AgentEvent) => void, options?: InteractionOptions): Promise<InteractionResult>;
  getPendingInteractions(): InteractionRequest[];
  rejectPendingQuestions(reason: string): void;
  readonly isSteered: boolean;
  readonly isAborted: boolean;
  readonly hasFollowUps: boolean;
  readonly abortReason?: string;
  steeringMode: DeliveryMode;
  followUpMode: DeliveryMode;
  consumeSteering(): LanguageMessage[];
  consumeSteeringDeliveries?(): AgentInputDelivery[];
  consumeFollowUps(): LanguageMessage[];
  consumeFollowUpDeliveries?(): AgentInputDelivery[];
  onAbort?(listener: (reason?: string) => void): () => void;
}

export class AgentLoopController implements AgentController {
  private _steer: AgentInputDelivery[] = [];
  private _followUps: LanguageMessage[] = [];
  private _aborted = false;
  private _abortReason?: string;
  private _pendingQuestions = new Map<
    string,
    { answerString?: (response: string) => void; answerInteraction?: (answer: InteractionAnswer) => boolean;
      request?: InteractionRequest; abort: (reason: string) => void }
  >();
  private _abortListeners = new Set<(reason?: string) => void>();
  private readonly _followUpSource?: AgentFollowUpSource;
  steeringMode: DeliveryMode = 'one-at-a-time';
  followUpMode: DeliveryMode = 'one-at-a-time';

  constructor(options: AgentLoopControllerOptions = {}) {
    this._followUpSource = options.followUpSource;
  }

  private toMsg(m: string | LanguageMessage): LanguageMessage {
    return typeof m === 'string' ? { role: 'user', content: [{ type: 'text' as const, text: m }] } : m;
  }

  steer(message: string | LanguageMessage, inputId?: string): void {
    this._steer.push({ message: this.toMsg(message), inputId });
  }
  followUp(message: string | LanguageMessage): void {
    this._followUps.push(this.toMsg(message));
  }
  abort(reason?: string): void {
    if (this._aborted) return;
    this._aborted = true;
    this._abortReason = reason;
    this.rejectPendingQuestions(reason ?? 'aborted');
    for (const listener of this._abortListeners) {
      try {
        listener(reason);
      } catch {
        /* abort listeners must not throw into callers */
      }
    }
  }

  get isSteered(): boolean {
    return this._steer.length > 0 || Boolean(this._followUpSource?.hasSteering);
  }
  get isAborted(): boolean {
    return this._aborted;
  }
  get abortReason(): string | undefined {
    return this._abortReason;
  }
  get hasFollowUps(): boolean {
    return Boolean(this._followUpSource?.hasFollowUps) || this._followUps.length > 0;
  }

  /**
   * Register a pending askUser question. Returns a Promise that resolves
   * when answerUser() is called or rejects on timeout.
   */
  registerQuestion(toolCallId: string, timeoutMs = 120_000): Promise<string> {
    if (this._pendingQuestions.has(toolCallId)) return Promise.reject(new Error('Duplicate pending request'));
    if (this._aborted) return Promise.reject(new Error(this._abortReason ?? 'aborted'));
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this._pendingQuestions.delete(toolCallId);
        reject(new Error(`askUser timed out after ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this._pendingQuestions.set(toolCallId, {
        answerString: response => { clearTimeout(timeout); this._pendingQuestions.delete(toolCallId); resolve(response); },
        abort: reason => { clearTimeout(timeout); this._pendingQuestions.delete(toolCallId); reject(new Error(reason)); },
      });
    });
  }

  /**
   * Resolve a pending askUser question with the user's response.
   */
  answerUser(toolCallId: string, response: string): boolean {
    const pending = this._pendingQuestions.get(toolCallId);
    if (pending?.answerString) {
      pending.answerString(response);
      return true;
    }
    return false;
  }

  /**
   * Reject all pending askUser questions (e.g., on abort).
   */
  rejectPendingQuestions(reason: string): void {
    for (const [, pending] of this._pendingQuestions) {
      pending.abort(reason);
    }
    this._pendingQuestions.clear();
  }

  getPendingInteractions(): InteractionRequest[] {
    return [...this._pendingQuestions.values()].flatMap(pending => pending.request ? [structuredClone(pending.request)] : []);
  }

  answerInteraction(requestId: string, answer: InteractionAnswer): boolean {
    return this._pendingQuestions.get(requestId)?.answerInteraction?.(answer) ?? false;
  }

  requestInteraction(request: InteractionRequest, publish: (event: AgentEvent) => void, options: InteractionOptions = {}): Promise<InteractionResult> {
    try { request = structuredClone(request); validateInteraction(request.interaction); }
    catch { return Promise.resolve({ status: 'failed', message: 'Invalid interaction request' }); }
    if (this._pendingQuestions.has(request.requestId)) return Promise.resolve({ status: 'failed', message: 'Duplicate pending request' });
    if (this._aborted || options.signal?.aborted) return Promise.resolve({ status: 'aborted' });
    const timeoutMs = options.timeoutMs ?? 120_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) return Promise.resolve({ status: 'failed', message: 'Invalid interaction timeout' });
    return new Promise<InteractionResult>(resolve => {
      let settled = false;
      const finish = (result: InteractionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', aborted);
        this._pendingQuestions.delete(request.requestId);
        resolve(structuredClone(result));
        try { publish({ type: 'interaction_result', requestId: request.requestId, result: structuredClone(result) }); } catch { /* release is authoritative */ }
      };
      const aborted = () => finish({ status: 'aborted' });
      const timeout = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
      this._pendingQuestions.set(request.requestId, {
        request: structuredClone(request), abort: aborted,
        answerInteraction: answer => {
          if (!validInteractionAnswer(request.interaction, answer)) return false;
          finish(answer); return true;
        },
      });
      options.signal?.addEventListener('abort', aborted, { once: true });
      // Register first: a synchronous host answer must not be lost.
      try { publish({ type: 'user_request', request: structuredClone(request) }); }
      catch { finish({ status: 'failed', message: 'Interaction host failed' }); }
    });
  }

  consumeSteering(): LanguageMessage[] {
    return this.consumeSteeringDeliveries().map(delivery => delivery.message);
  }
  consumeSteeringDeliveries(): AgentInputDelivery[] {
    const owned = this._followUpSource?.consumeSteering?.(this.steeringMode) ?? [];
    if (owned.length) return this.steeringMode === 'all' ? [...owned, ...this._steer.splice(0)] : owned;
    return this.steeringMode === 'one-at-a-time'
      ? this._steer.length
        ? [this._steer.shift()!]
        : []
      : this._steer.splice(0);
  }
  consumeFollowUps(): LanguageMessage[] {
    return this.consumeFollowUpDeliveries().map((delivery) => delivery.message);
  }

  consumeFollowUpDeliveries(): AgentInputDelivery[] {
    const owned = this._followUpSource?.consumeFollowUps(this.followUpMode) ?? [];
    if (this.followUpMode === 'one-at-a-time') {
      return owned.length
        ? owned.slice(0, 1)
        : this._followUps.length
          ? [{ message: this._followUps.shift()! }]
          : [];
    }
    return [...owned, ...this._followUps.splice(0).map((message) => ({ message }))];
  }

  onAbort(listener: (reason?: string) => void): () => void {
    this._abortListeners.add(listener);
    if (this._aborted) listener(this._abortReason);
    return () => this._abortListeners.delete(listener);
  }
}

export interface CortxConfig {
  model: string;
  reasoning?: {
    enabled?: boolean;
    effort?: string;
    maxTokens?: number;
  };
  system?: string;
  tools?: Tool[];
  logger?: Logger;
  askUser?: (question: string) => Promise<string>;
  /** Explicit host capability. Headless Core defaults to false. */
  hasUI?: boolean | (() => boolean);
  /** Nested loops borrow the parent's typed port, without owning another pending map. */
  ui?: import('@cortx-ai/sdk').InteractionPort;
  maxIterations?: number;
  maxOutputTokens?: number;
  responseFormat?: import('@synax-ai/sdk').LanguageResponseFormat;
  temperature?: number;
  limits?: AgentRunLimits;
  tracer?: AgentTracer;
  recorder?: AgentRunRecorder;
  durableStore?: AgentDurableRunStore;
  extensions?: import('@cortx-ai/sdk').AgentRuntimeExtensions;
  sessionId?: string;
  runId?: number;
  workingDirectory?: string;
  autoContinueLimit?: number;
  toolResultBudget?: number;
  maxConcurrentTools?: number;
  maxConcurrentAgents?: number;
  followUpSource?: AgentFollowUpSource;
}
