import { addTokenUsage } from './reducer.js';
import { durablePage } from './durable-history.js';
import type {
  AgentEvent,
  RuntimeAgentEventEnvelope,
  RuntimeAgentStreamFrameEnvelope,
} from '@cortx-ai/sdk';
import { AgentStore, type AgentStoreEventInput } from './store.js';
import type { PendingQuestion } from './types.js';
import { interactionRequestKey } from './interaction-request.js';
import { CortxApiClient, CortxApiError, isRuntimeEnvelope, sessionPath } from './api-client.js';
import { FetchSseTransport, type SseSubscription } from './sse-transport.js';
import { ClientCommandReceipts, type ClientCommandIntent } from '../profile/runtime.js';
import { commandOutcomeUnknown, type SessionCommandRecovery, type RecoverableSessionCommand, type CommandRecoveryChoice } from './command-recovery.js';
import type {
  SessionControllerSnapshot,
  WebAgentLaunchRequest,
  WebCommandMetadata,
  WebCreateSessionRequest,
  WebEventHistoryResponse,
  WebRuntimeSessionInfo,
  WebSessionSummary,
  WebSkillInfo,
  WebUpdateSessionRequest,
  WebWorkspaceDirectoryListing,
} from './contracts.js';

const HISTORY_PAGE_SIZE = 800;
const MAX_HISTORY_WINDOW = 2_000;
const MAX_LIVE_BUFFER = 256;
const MAX_STREAM_FRAME_BATCH = 64;
const STREAM_FRAME_BATCH_MS = 16;
const RECONNECT_DELAY_MS = 750;

/** Preserve the displayed occurrence; never replace it with a submission-time lookup. */
export function pendingQuestionRequest(question: PendingQuestion): NonNullable<WebRuntimeSessionInfo['pendingInteraction']> {
  if (!question.origin) throw new Error('Question identity is unavailable; refresh the Session before answering');
  return { requestId: question.toolCallId, kind: question.kind === 'tool_approval' ? 'approval' : 'question',
    prompt: question.question, context: question.context, allowedResponses: question.allowedResponses, ...question.origin };
}

export function pendingInteractionQuestion(request: WebRuntimeSessionInfo['pendingInteraction']): PendingQuestion | null {
  return request ? { toolCallId: request.requestId, question: request.prompt,
    kind: request.kind === 'approval' ? 'tool_approval' : 'question',
    origin: { runId: request.runId, runtimeIncarnation: request.runtimeIncarnation, createdAt: request.createdAt },
    context: request.context, allowedResponses: request.allowedResponses } : null;
}

export interface SessionControllerOptions {
  apiKey?: string;
  baseUrl?: string;
  api?: CortxApiClient;
  transport?: FetchSseTransport;
  store?: AgentStore;
  /** Product workspaces register the first Runtime Session explicitly. */
  createInitialSession?: boolean;
  /** Product workspaces restore the Project-selected Session instead of the globally latest one. */
  activateInitialSession?: boolean;
}

export type ComposerPrimaryAction =
  | 'send'
  | 'queue'
  | 'answer'
  | 'approval'
  | 'resume'
  | 'abort'
  | 'unavailable';

export function resolveComposerPrimaryAction(
  session: WebRuntimeSessionInfo,
  hasDraft: boolean,
): ComposerPrimaryAction {
  if (session.sessionHealth === 'durability_failed') return 'unavailable';
  if (session.pendingInteraction?.kind === 'approval' || session.runPhase === 'waiting_approval') return 'approval';
  if (session.pendingInteraction?.kind === 'question' || session.runPhase === 'waiting_user') return 'answer';
  if (session.runPhase === 'aborting') return 'abort';
  if (session.runPhase === 'running') return hasDraft ? 'queue' : 'abort';
  if (session.runPhase === 'interrupted' && session.resumable) return 'resume';
  if (hasDraft && session.acceptsPrompt) return 'send';
  return 'unavailable';
}

interface PendingInputCommand {
  kind: 'prompt' | 'follow-up';
  command: WebCommandMetadata;
}

export class SessionController {
  readonly api: CortxApiClient;
  readonly transport: FetchSseTransport;
  readonly store: AgentStore;
  readonly #listeners = new Set<() => void>();
  readonly #sessions = new Map<string, WebRuntimeSessionInfo>();
  readonly #receipts = new ClientCommandReceipts();
  readonly #pendingInputs = new Map<string, PendingInputCommand>();
  readonly #projectionGenerations = new Map<string, number>();
  readonly #createInitialSession: boolean;
  readonly #activateInitialSession: boolean;
  #snapshot: SessionControllerSnapshot;
  #sessionStream?: SseSubscription;
  #summaryStream?: SseSubscription;
  #storeUnsubscribe?: () => void;
  #lifecycleGeneration = 0;
  #assetGeneration = 0;
  #activeGeneration = 0;
  #recoveryGeneration = 0;
  #sessionStreamGeneration = 0;
  #summaryGeneration = 0;
  #started = false;
  #closed = false;
  #liveUpdates = true;
  #liveGeneration = 0;
  #loadedEnvelopes: RuntimeAgentEventEnvelope[] = [];
  #liveBuffer: unknown[] = [];
  #streamFrameBuffer: AgentStoreEventInput[] = [];
  // Ephemeral high-water mark for the one active Session, never a replay log.
  #transientCursor?: { runId: number; offset: number; terminal: boolean };
  #pendingRunFrames: RuntimeAgentStreamFrameEnvelope[] = [];
  #resyncPromise?: Promise<void>;
  #reconnectTimer?: ReturnType<typeof setTimeout>;
  #summaryReconnectTimer?: ReturnType<typeof setTimeout>;
  #streamFrameFlushTimer?: ReturnType<typeof setTimeout>;
  #interactionProjection?: { sessionId: string; incarnation: string; sequence: number };

  constructor(options: SessionControllerOptions = {}) {
    this.api = options.api ?? new CortxApiClient(options.apiKey, options.baseUrl);
    this.transport = options.transport ?? new FetchSseTransport(options.apiKey, options.baseUrl);
    this.store = options.store ?? new AgentStore();
    this.#createInitialSession = options.createInitialSession ?? true;
    this.#activateInitialSession = options.activateInitialSession ?? true;
    this.#snapshot = {
      phase: 'connecting',
      error: null,
      activeSessionId: null,
      session: null,
      sessions: [],
      models: [],
      toolProfiles: [],
      agents: [],
      plugins: [],
      connection: { phase: 'closed', updatedAt: Date.now() },
      history: { hasMoreBefore: false, loadedEvents: 0, loadingOlder: false },
      agent: this.store.getState() as SessionControllerSnapshot['agent'],
    };
    this.#attachStore();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): SessionControllerSnapshot => this.#snapshot;

  async start(): Promise<void> {
    if (this.#started && !this.#closed) return;
    const lifecycleGeneration = ++this.#lifecycleGeneration;
    const assetGeneration = ++this.#assetGeneration;
    this.#started = true;
    if (this.#closed) this.#attachStore();
    this.#closed = false;
    this.#patch({ phase: 'connecting', error: null });
    try {
      const [sessions, models, toolProfiles, agents, plugins] = await Promise.all([
        this.api.listSessions(),
        this.api.listModels().catch(() => []),
        this.api.listToolProfiles().catch(() => []),
        this.api.listAgents(),
        this.api.listAgentPlugins(),
      ]);
      if (this.#closed || lifecycleGeneration !== this.#lifecycleGeneration) return;
      this.#sessions.clear();
      sessions.forEach((session) => this.#sessions.set(session.id, normalizeSession(session)));
      let target = latestSession([...this.#sessions.values()]);
      if (!target && this.#createInitialSession) {
        const canonicalProfile = toolProfiles.find((profile) => profile.id !== 'none')?.use ?? toolProfiles[0]?.use;
        target = normalizeSession(await this.api.createSession({
          ...(canonicalProfile ? { toolMode: canonicalProfile } : {}),
          approvalMode: 'interactive',
        }));
        if (this.#closed || lifecycleGeneration !== this.#lifecycleGeneration) return;
        this.#sessions.set(target.id, target);
      }
      this.#patch({
        ...(assetGeneration === this.#assetGeneration ? { models, toolProfiles, agents, plugins } : {}),
        sessions: this.#sortedSessions(),
      });
      await this.#startSummaryFeed();
      if (this.#closed || lifecycleGeneration !== this.#lifecycleGeneration) return;
      if (target && this.#activateInitialSession) {
        await this.activate(target.id);
        if (this.#closed || lifecycleGeneration !== this.#lifecycleGeneration) return;
      }
      this.#patch({ phase: 'ready', error: null });
    } catch (error) {
      if (!this.#closed && lifecycleGeneration === this.#lifecycleGeneration) {
        this.#patch({ phase: 'failed', error: errorMessage(error) });
      }
      throw error;
    }
  }

  async activate(sessionId: string): Promise<void> {
    const generation = ++this.#activeGeneration;
    this.#stopSessionStream();
    this.#discardStreamFrames();
    this.#transientCursor = undefined;
    this.#pendingRunFrames = [];
    this.#resyncPromise = undefined;
    this.#loadedEnvelopes = [];
    this.#liveBuffer = [];
    this.store.reset(sessionId);
    this.#patch({
      activeSessionId: sessionId,
      commandRecovery: undefined,
      session: this.#sessions.get(sessionId) ?? null,
      error: null,
      connection: {
        phase: 'connecting',
        sessionId,
        message: 'Loading Runtime session',
        updatedAt: Date.now(),
      },
      history: { sessionId, hasMoreBefore: false, loadedEvents: 0, loadingOlder: false },
    });

    // Direct create/activate callers also need the authoritative settlement
    // feed; terminal content alone cannot clear Runtime-owned busy state.
    if (!this.#summaryStream) await this.#startSummaryFeed();
    if (!this.#isCurrent(generation, sessionId)) return;

    await this.#loadActiveSession(generation, sessionId);
  }

  async #loadActiveSession(generation: number, sessionId: string, liveGeneration = this.#liveGeneration, attempt = 0): Promise<void> {
    const current = () => this.#isCurrent(generation, sessionId) && liveGeneration === this.#liveGeneration;
    const previous = this.#sessions.get(sessionId);
    const projectionGeneration = this.#invalidateProjection(sessionId);
    const [session, history] = await Promise.all([
      this.api.getSession(sessionId),
      this.api.getEventHistory(sessionId, { limit: HISTORY_PAGE_SIZE }),
    ]);
    if (!current()) return;
    // Feed settlement can supersede our projection even at the same event
    // sequence. Keep that newer state without starving history replay. A mere
    // in-flight read, an unversioned history or a restart cannot use this path.
    const superseded = this.#projectionGenerations.get(sessionId) !== projectionGeneration;
    const latest = this.#sessions.get(sessionId);
    const covered = latest && latest !== previous && history.runtimeIncarnation !== undefined
      && latest.runtimeIncarnation === history.runtimeIncarnation
      && latest.projectionAsOfSequence >= session.projectionAsOfSequence;
    const page = durablePage(history.events, sessionId);
    if (!page || session.id !== sessionId || (superseded && !covered)
      || (history.runtimeIncarnation !== undefined && history.runtimeIncarnation !== session.runtimeIncarnation)) {
      if (attempt >= 2) throw new Error('Runtime changed while loading history; reconnect to retry');
      return this.#loadActiveSession(generation, sessionId, liveGeneration, attempt + 1);
    }
    this.#discardStreamFrames();
    this.#transientCursor = undefined;
    this.#pendingRunFrames = [];
    this.#liveBuffer = [];
    this.#loadedEnvelopes = [];
    if (!superseded) this.#acceptProjection(session, projectionGeneration);
    if (!current()) return;
    const normalizedSession = this.#sessions.get(sessionId) ?? normalizeSession(session);
    this.#loadedEnvelopes = page.slice(-MAX_HISTORY_WINDOW).map(normalizeEnvelope);
    this.#replayHistory(normalizedSession);
    this.#patch({
      session: normalizedSession,
      sessions: this.#sortedSessions(),
      runtimeIncarnation: normalizedSession.runtimeIncarnation,
      error: null,
      connection: {
        phase: 'replaying',
        sessionId,
        lastSequence: this.#lastSequence(),
        lastEventAt: this.#loadedEnvelopes.at(-1)?.timestamp,
        message: history.resetRequired ? 'History boundary changed; replayed retained facts' : 'Replaying durable history',
        updatedAt: Date.now(),
      },
      history: historyState(sessionId, this.#loadedEnvelopes, history, false),
    });
    this.#openSessionStream(generation, sessionId);
  }

  deactivate(): void {
    this.#activeGeneration++;
    this.#stopSessionStream();
    this.#discardStreamFrames();
    this.#transientCursor = undefined;
    this.#pendingRunFrames = [];
    this.#resyncPromise = undefined;
    this.#loadedEnvelopes = [];
    this.#liveBuffer = [];
    this.store.reset();
    this.#patch({
      activeSessionId: null,
      commandRecovery: undefined,
      session: null,
      runtimeIncarnation: undefined,
      error: null,
      connection: { phase: 'closed', updatedAt: Date.now() },
      history: { hasMoreBefore: false, loadedEvents: 0, loadingOlder: false },
    });
  }

  async recover(): Promise<void> {
    const sessionId = this.#snapshot.activeSessionId;
    if (!sessionId) return this.start();
    await this.setLiveUpdates(false);
    await this.setLiveUpdates(true);
  }

  /** Suspend only observation; retain command receipts, drafts' owner and Runtime facts. */
  async setLiveUpdates(enabled: boolean): Promise<void> {
    if (this.#liveUpdates === enabled || this.#closed) return;
    this.#liveUpdates = enabled;
    const liveGeneration = ++this.#liveGeneration;
    if (!enabled) {
      this.#summaryGeneration++;
      clearTimeout(this.#summaryReconnectTimer);
      this.#summaryStream?.close();
      this.#summaryStream = undefined;
      this.#discardStreamFrames();
      this.#stopSessionStream();
      this.#resyncPromise = undefined;
      this.#liveBuffer = [];
      this.#patch({ connection: { ...this.#snapshot.connection, phase: 'disconnected', message: 'Live updates paused in background', updatedAt: Date.now() } });
      return;
    }
    const generation = this.#activeGeneration;
    const sessionId = this.#snapshot.activeSessionId;
    try {
      await this.#startSummaryFeed();
      if (sessionId && liveGeneration === this.#liveGeneration && this.#isCurrent(generation, sessionId)) {
        await this.#loadActiveSession(generation, sessionId, liveGeneration);
      }
    } catch (error) {
      if (liveGeneration === this.#liveGeneration) {
        await this.setLiveUpdates(false);
        this.#patch({ error: errorMessage(error) });
      }
      throw error;
    }
  }

  async send(message: string, intent: ClientCommandIntent = {}): Promise<void> {
    return this.#send(message, intent);
  }

  async #send(message: string, intent: ClientCommandIntent, expectedAction?: 'prompt' | 'follow-up', recoveryGeneration?: number): Promise<void> {
    const owner = this.#requireActiveSession();
    const activeGeneration = this.#activeGeneration;
    const stream = this.#sessionStream;
    await this.#awaitInteractionHost(owner.id);
    if (!this.#isCurrent(activeGeneration, owner.id) || this.#sessionStream !== stream || this.#snapshot.session?.runtimeIncarnation !== owner.runtimeIncarnation) throw new Error('Session changed before sending input');
    if (recoveryGeneration !== undefined && recoveryGeneration !== this.#recoveryGeneration) throw new Error('Command changed before recovery');
    const session = this.#requireActiveSession();
    const action = resolveComposerPrimaryAction(session, Boolean(message.trim()));
    if (owner.runId !== session.runId || action !== resolveComposerPrimaryAction(owner, Boolean(message.trim())))
      throw new Error('The run changed before input was sent. Review the current session.');
    if (action !== 'send' && action !== 'queue') {
      throw new Error(
        action === 'approval' || action === 'answer'
          ? 'Pending interactions must be completed through the dedicated interaction response'
          : `Session composer action is ${action}`,
      );
    }
    const key = mutationKey(session.id, 'input', message);
    let pending = this.#pendingInputs.get(key);
    const command = this.#newCommand(session, key, { ...intent, expectedRunId: action === 'queue' ? owner.runId : undefined });
    if (!pending || pending.command.commandId !== command.commandId) {
      const kind = expectedAction ?? (action === 'queue' ? 'follow-up' : 'prompt');
      if (!kind) {
        throw new Error(`Session cannot accept input while ${session.runPhase}/${session.sessionHealth}`);
      }
      pending = { kind, command };
    } else {
      pending = { ...pending, command };
    }
    this.#pendingInputs.set(key, pending);
    const generation = this.#invalidateProjection(session.id);
    const input = pending;
    const next = await this.#recoverable(session, { action: input.kind, message }, () => input.kind === 'follow-up'
      ? this.api.followUp(session.id, message, input.command.commandId, input.command)
      : this.api.prompt(session.id, message, input.command));
    if (this.#receipts.settle(key, pending.command.commandId)) this.#pendingInputs.delete(key);
    this.#acceptProjection(next, generation);
  }

  async steer(message: string, intent: ClientCommandIntent = {}): Promise<void> {
    const session = this.#requireActiveSession();
    const generation = this.#invalidateProjection(session.id);
    this.#acceptProjection(await this.#recoverable(session, { action: 'steer', message }, () => this.#withStableCommand(session, mutationKey(session.id, 'steer', message), (command) =>
      this.api.steer(session.id, message, command), { ...intent, expectedRunId: session.runId })), generation);
  }

  async promoteFollowUp(inputId: string): Promise<void> {
    const session = this.#requireActiveSession();
    const generation = this.#invalidateProjection(session.id);
    this.#acceptProjection(await this.#withStableCommand(session, mutationKey(session.id, 'promote-follow-up', inputId),
      command => this.api.promoteFollowUp(session.id, inputId, command), { expectedRunId: session.runId }), generation);
  }

  async cancelFollowUp(inputId: string, intent: ClientCommandIntent = {}): Promise<void> {
    const session = this.#requireActiveSession();
    const generation = this.#invalidateProjection(session.id);
    this.#acceptProjection(await this.#withStableCommand(session, mutationKey(session.id, 'cancel-follow-up', inputId), (command) =>
      this.api.cancelFollowUp(session.id, inputId, command), intent), generation);
  }

  async answer(toolCallId: string, response: string, intent: ClientCommandIntent = {}): Promise<void> {
    const session = this.#requireActiveSession();
    const visibleQuestion = this.store.getState().pendingQuestion;
    const expectedRequest = visibleQuestion?.origin ? pendingQuestionRequest(visibleQuestion) : undefined;
    if (intent.newIntent) {
      const selection = this.#activeGeneration;
      const expected = session.pendingInteraction;
      const current = await this.api.getSession(session.id);
      if (!this.#isCurrent(selection, session.id)) throw new Error('Session changed before confirming a new answer');
      if (this.store.getState().pendingQuestion !== visibleQuestion
        || this.#snapshot.session?.runtimeIncarnation !== session.runtimeIncarnation
        || current.projectionAsOfSequence < Math.max(this.#snapshot.session?.projectionAsOfSequence ?? 0, this.#lastSequence() ?? 0)) {
        throw new Error('Pending request changed while checking; review the current request before answering');
      }
      const request = current.pendingInteraction;
      const question = pendingInteractionQuestion(request);
      const visibleMatches = visibleQuestion && question
        && visibleQuestion.toolCallId === question.toolCallId
        && (visibleQuestion.kind ?? 'question') === question.kind
        && visibleQuestion.question === question.question
        && visibleQuestion.origin?.runId === question.origin?.runId
        && visibleQuestion.origin?.runtimeIncarnation === question.origin?.runtimeIncarnation
        && visibleQuestion.origin?.createdAt === question.origin?.createdAt
        && JSON.stringify(visibleQuestion.allowedResponses) === JSON.stringify(question.allowedResponses)
        && JSON.stringify(visibleQuestion.context) === JSON.stringify(question.context);
      if (!expected || expected.requestId !== toolCallId
        || !visibleMatches
        || current.runtimeIncarnation !== session.runtimeIncarnation
        || JSON.stringify(current.pendingInteraction) !== JSON.stringify(expected)) {
        this.#acceptProjection(current);
        if (this.#isCurrent(selection, session.id)) {
          this.store.syncRuntimeSession({ sessionId: session.id, isRunning: current.isRunning,
            pendingQuestion: question });
        }
        throw new Error('Pending request changed; review the current request before answering');
      }
    }
    if (!expectedRequest) throw new Error('Question identity is unavailable; refresh the Session before answering');
    const generation = this.#invalidateProjection(session.id);
    this.#acceptProjection(await this.#withStableCommand(
      session,
      mutationKey(session.id, 'answer', toolCallId, response, JSON.stringify(expectedRequest)),
      (command) => this.api.answer(session.id, toolCallId, response, command, expectedRequest),
      intent,
    ), generation);
  }

  async answerInteraction(requestId: string, answer: import('@cortx-ai/sdk').InteractionAnswer, intent: ClientCommandIntent = {}): Promise<void> {
    const session = this.#requireActiveSession();
    const key = mutationKey(session.id, 'interaction-answer', requestId, JSON.stringify(answer));
    const visible = this.store.getState().pendingRequests?.find(request => request.requestId === requestId);
    // A receipt may outlive the request it answered. Permit only that original
    // lookup when the request has gone away, never a fresh command.
    if ((!visible || visible.context.sessionId !== session.id) && (intent.newIntent || !this.#receipts.pending(key))) {
      throw new Error('Interaction is no longer current; review the Session before answering');
    }
    if (intent.newIntent) {
      const selection = this.#activeGeneration;
      const current = await this.api.getSession(session.id);
      if (!this.#isCurrent(selection, session.id)) throw new Error('Session changed before confirming a new answer');
      const stillVisible = this.store.getState().pendingRequests?.find(request => request.requestId === requestId);
      const pending = current.pendingRequests?.find(request => request.requestId === requestId);
      if (current.runtimeIncarnation !== session.runtimeIncarnation
        || this.#snapshot.session?.runtimeIncarnation !== session.runtimeIncarnation
        || current.projectionAsOfSequence < Math.max(this.#snapshot.session?.projectionAsOfSequence ?? 0, this.#lastSequence() ?? 0)
        || interactionRequestKey(stillVisible) !== interactionRequestKey(visible)
        || interactionRequestKey(pending) !== interactionRequestKey(visible)) {
        this.#acceptProjection(current);
        throw new Error('Interaction changed; review the current request before answering');
      }
    }
    const generation = this.#invalidateProjection(session.id);
    this.#acceptProjection(await this.#withStableCommand(session, key, command =>
      this.api.answerInteraction(session.id, requestId, answer, command), intent), generation);
  }

  async abort(intent: ClientCommandIntent = {}): Promise<void> {
    const session = this.#requireActiveSession();
    const generation = this.#invalidateProjection(session.id);
    if (intent.expectedRunId !== undefined) {
      this.#acceptProjection(await this.#withStableCommand(session, mutationKey(session.id, 'abandon', String(intent.expectedRunId)),
        command => this.api.abort(session.id, command), intent), generation);
      return;
    }
    this.#acceptProjection(await this.#recoverable(session, { action: 'abort' }, () => this.#withStableCommand(session, mutationKey(session.id, 'abort'), (command) =>
      this.api.abort(session.id, command), intent)), generation);
  }

  async resume(intent: ClientCommandIntent = {}): Promise<void> {
    return this.#resume(intent);
  }

  async #resume(intent: ClientCommandIntent, recoveryGeneration?: number): Promise<void> {
    const owner = this.#requireActiveSession();
    const activeGeneration = this.#activeGeneration;
    const stream = this.#sessionStream;
    await this.#awaitInteractionHost(owner.id);
    if (!this.#isCurrent(activeGeneration, owner.id) || this.#sessionStream !== stream || this.#snapshot.session?.runtimeIncarnation !== owner.runtimeIncarnation) throw new Error('Session changed before resuming');
    if (recoveryGeneration !== undefined && recoveryGeneration !== this.#recoveryGeneration) throw new Error('Command changed before recovery');
    const session = this.#requireActiveSession();
    const generation = this.#invalidateProjection(session.id);
    this.#acceptProjection(await this.#recoverable(session, { action: 'resume' }, () => this.#withStableCommand(session, mutationKey(session.id, 'resume'), (command) =>
      this.api.resume(session.id, command), intent)), generation);
  }

  async recoverCommand(pending: SessionCommandRecovery, choice: CommandRecoveryChoice): Promise<void> {
    if (this.#closed || pending !== this.#snapshot.commandRecovery || pending.sessionId !== this.#snapshot.activeSessionId || pending.generation !== this.#recoveryGeneration)
      throw new Error('Session or unresolved command changed; this confirmation is no longer valid');
    const activeGeneration = this.#activeGeneration;
    this.#patch({ commandRecovery: undefined });
    if (choice === 'cancel') return;
    if (!this.#isCurrent(activeGeneration, pending.sessionId) || pending.generation !== this.#recoveryGeneration) throw new Error('Session or command changed before recovery');
    const intent = choice === 'new-confirmed' ? { newIntent: true } : {};
    // Fixed data, never a callback that silently resolves the current Session.
    const command = pending.command;
    switch (command.action) {
      case 'prompt': case 'follow-up': return this.#send(command.message, intent, command.action, pending.generation);
      case 'steer': return this.steer(command.message, intent);
      case 'resume': return this.#resume(intent, pending.generation);
      case 'abort': return this.abort(intent);
    }
  }

  async #recoverable<T>(session: WebRuntimeSessionInfo, command: RecoverableSessionCommand, operation: () => Promise<T>): Promise<T> {
    const activeGeneration = this.#activeGeneration;
    const generation = ++this.#recoveryGeneration;
    this.#patch({ commandRecovery: undefined });
    if (!this.#isCurrent(activeGeneration, session.id) || generation !== this.#recoveryGeneration) throw new Error('Session or command changed before command');
    try { return await operation(); }
    catch (error) {
      if (generation === this.#recoveryGeneration && this.#isCurrent(activeGeneration, session.id) && commandOutcomeUnknown(error)) {
        this.#patch({ commandRecovery: Object.freeze({ sessionId: session.id, generation, command: Object.freeze({ ...command }) }) });
      }
      throw error;
    }
  }

  async updateActiveSession(request: WebUpdateSessionRequest, intent: ClientCommandIntent = {}): Promise<WebRuntimeSessionInfo> {
    const session = this.#requireActiveSession();
    const activeGeneration = this.#activeGeneration;
    const generation = this.#invalidateProjection(session.id);
    const next = await this.#withStableCommand(
      session,
      mutationKey(session.id, 'update', JSON.stringify(request)),
      (command) => this.api.updateSession(session.id, request, command),
      intent,
    );
    if (!this.#acceptProjection(next, generation)) {
      // A summary can overtake the PATCH and fence its complete response while
      // still lacking the updated configuration. Keep the caller pending until
      // a post-command read is published, so its next edit uses current data.
      try {
        for (let attempt = 0; this.#isCurrent(activeGeneration, session.id); attempt++) {
          if (attempt === 3) throw new Error('Session kept changing during refresh');
          const readGeneration = this.#invalidateProjection(session.id);
          const current = await this.api.getSession(session.id);
          if (!this.#isCurrent(activeGeneration, session.id)) break;
          if (this.#acceptProjection(current, readGeneration)) break;
        }
      } catch (error) {
        throw new Error(`Session update succeeded, but refresh failed. Refresh before editing again: ${errorMessage(error)}`, { cause: error });
      }
    }
    return normalizeSession(next);
  }

  async #awaitInteractionHost(sessionId: string): Promise<void> {
    const stream = this.#sessionStream;
    const incarnation = this.#snapshot.session?.runtimeIncarnation;
    if (!stream) throw new Error('Session interaction host is not connected');
    await stream.ready;
    if (this.#closed || this.#snapshot.activeSessionId !== sessionId || this.#sessionStream !== stream || this.#snapshot.session?.runtimeIncarnation !== incarnation) throw new Error('Session interaction host changed before command');
  }

  async createSession(request: WebCreateSessionRequest): Promise<WebRuntimeSessionInfo> {
    const canonicalProfile = request.toolMode
      ?? this.#snapshot.toolProfiles.find((profile) => profile.id !== 'none')?.use
      ?? this.#snapshot.toolProfiles[0]?.use;
    const session = normalizeSession(await this.api.createSession({
      ...request,
      ...(canonicalProfile ? { toolMode: canonicalProfile } : {}),
    }));
    this.#sessions.set(session.id, session);
    this.#patch({ sessions: this.#sortedSessions() });
    await this.activate(session.id);
    return session;
  }

  async deleteSession(sessionId: string, options: { activateFallback?: boolean } = {}): Promise<void> {
    const deleted = this.#sessions.get(sessionId);
    try {
      await this.api.deleteSession(sessionId);
    } catch (error) {
      if (error instanceof CortxApiError && error.status < 500) throw error;
      await this.api.deleteSession(sessionId);
    }
    this.#invalidateProjection(sessionId);
    this.#clearPendingCommands(sessionId);
    this.#sessions.delete(sessionId);
    this.#patch({ sessions: this.#sortedSessions() });
    if (this.#snapshot.activeSessionId !== sessionId) {
      return;
    }
    if (options.activateFallback === false) {
      this.deactivate();
      return;
    }
    let target = latestSession(
      [...this.#sessions.values()].filter((session) => session.workingDirectory === deleted?.workingDirectory),
    ) ?? latestSession([...this.#sessions.values()]);
    if (!target) {
      target = normalizeSession(await this.api.createSession({
        workingDirectory: deleted?.workingDirectory,
        model: deleted?.model,
        reasoningEffort: deleted?.reasoningEffort,
        toolMode: deleted?.toolProfile ?? deleted?.toolMode,
        approvalMode: deleted?.approvalMode,
        plugins: deleted?.plugins,
      }));
      this.#sessions.set(target.id, target);
    }
    await this.activate(target.id);
  }

  async launchAgent(request: WebAgentLaunchRequest): Promise<WebRuntimeSessionInfo> {
    if (!request.prompt?.trim()) throw new Error('Agent prompt must be a non-empty string');
    if (request.session?.agent !== undefined) throw new Error('launchAgent session options cannot override agent');
    const generation = this.#activeGeneration;
    const session = normalizeSession(await this.api.createSession({ ...request.session, agent: { plugin: request.plugin, id: request.agent } }));
    if (this.#closed || generation !== this.#activeGeneration) throw new Error('Agent launch cancelled because the active session changed');
    this.#sessions.set(session.id, session);
    const activating = this.activate(session.id);
    const activatedGeneration = this.#activeGeneration;
    await activating;
    if (!this.#isCurrent(activatedGeneration, session.id)) throw new Error('Agent launch cancelled because the active session changed');
    await this.#awaitInteractionHost(session.id);
    if (!this.#isCurrent(activatedGeneration, session.id)) throw new Error('Agent launch cancelled because the active session changed');
    // send performs the same ready/fence checks and retains ambiguous command receipts.
    await this.send(request.prompt);
    return this.#sessions.get(session.id) ?? session;
  }

  listSessionSkills(sessionId: string): Promise<WebSkillInfo[]> {
    return this.api.listSessionSkills(sessionId);
  }

  listWorkspaceDirectories(path?: string): Promise<WebWorkspaceDirectoryListing> {
    return this.api.listWorkspaceDirectories(path);
  }

  async refreshAssets(): Promise<void> {
    if (this.#closed) throw new Error('SessionController is closed');
    const generation = ++this.#assetGeneration;
    const lifecycleGeneration = this.#lifecycleGeneration;
    const results = await Promise.allSettled([
      this.api.listModels(),
      this.api.listToolProfiles(),
      this.api.listAgents(),
      this.api.listAgentPlugins(),
    ]);
    if (this.#closed || generation !== this.#assetGeneration || lifecycleGeneration !== this.#lifecycleGeneration) return;
    const [models, toolProfiles, agents, plugins] = results;
    // These are separate catalogs: a model outage must not conceal an already
    // completed Plugin install/uninstall. Failed reads keep their previous data.
    this.#patch({
      ...(models.status === 'fulfilled' ? { models: models.value } : {}),
      ...(toolProfiles.status === 'fulfilled' ? { toolProfiles: toolProfiles.value } : {}),
      ...(agents.status === 'fulfilled' ? { agents: agents.value } : {}),
      ...(plugins.status === 'fulfilled' ? { plugins: plugins.value } : {}),
    });
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason),
      `Some resource catalogs could not refresh: ${failures.map(result => errorMessage(result.reason)).join('; ')}`);
  }

  async loadOlderHistory(): Promise<void> {
    const sessionId = this.#snapshot.activeSessionId;
    const generation = this.#activeGeneration;
    const before = this.#loadedEnvelopes[0]?.sequence;
    if (!sessionId || before === undefined || this.#snapshot.history.loadingOlder) return;
    this.#patch({ history: { ...this.#snapshot.history, loadingOlder: true } });
    try {
      const response = await this.api.getEventHistory(sessionId, { before, limit: HISTORY_PAGE_SIZE });
      if (!this.#isCurrent(generation, sessionId)) return;
      if (response.runtimeIncarnation !== undefined && response.runtimeIncarnation !== this.#snapshot.session?.runtimeIncarnation) return;
      const older = normalizeEnvelopes(response.events, sessionId);
      if (older.length && older.at(-1)!.sequence + 1 !== this.#loadedEnvelopes[0]?.sequence) return;
      this.#loadedEnvelopes = mergeEnvelopes(older, this.#loadedEnvelopes).slice(-MAX_HISTORY_WINDOW);
      this.#replayHistory(this.#requireActiveSession());
      this.#patch({ history: historyState(sessionId, this.#loadedEnvelopes, response, false) });
    } finally {
      if (this.#isCurrent(generation, sessionId)) {
        this.#patch({ history: { ...this.#snapshot.history, loadingOlder: false } });
      }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#receipts.clear();
    this.#pendingInputs.clear();
    this.#started = false;
    this.#lifecycleGeneration++;
    this.#activeGeneration++;
    this.#summaryGeneration++;
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#summaryReconnectTimer);
    this.#discardStreamFrames();
    this.#transientCursor = undefined;
    this.#pendingRunFrames = [];
    this.#stopSessionStream();
    this.#summaryStream?.close();
    this.#summaryStream = undefined;
    this.#storeUnsubscribe?.();
    this.#storeUnsubscribe = undefined;
    this.store.dispose();
    this.#patch({
      phase: 'closed',
      commandRecovery: undefined,
      connection: { phase: 'closed', updatedAt: Date.now(), message: 'Runtime connection closed' },
    });
  }

  async #startSummaryFeed(): Promise<void> {
    if (!this.#liveUpdates) return;
    const generation = ++this.#summaryGeneration;
    clearTimeout(this.#summaryReconnectTimer);
    this.#summaryStream?.close();
    const projections = new Map(this.#projectionGenerations);
    const projectionCurrent = (id: string) => (projections.get(id) ?? 0) === (this.#projectionGenerations.get(id) ?? 0);
    const baseline = await this.api.getSessionBaseline();
    if (!this.#isSummaryCurrent(generation)) return;
    const missing = await Promise.all(baseline.sessions
      .filter((summary) => !this.#sessions.has(summary.id))
      .map(async (summary) => {
        try {
          return normalizeSession(await this.api.getSession(summary.id));
        } catch (error) {
          if (error instanceof CortxApiError && error.status === 404) return undefined;
          throw error;
        }
      }));
    if (!this.#isSummaryCurrent(generation)) return;
    const visibleIds = new Set(baseline.sessions.map((summary) => summary.id));
    for (const id of [...this.#sessions.keys()]) {
      if (!visibleIds.has(id) && projectionCurrent(id)) this.#sessions.delete(id);
    }
    for (const session of missing) if (session && projectionCurrent(session.id)) this.#sessions.set(session.id, session);
    for (const summary of baseline.sessions) if (projectionCurrent(summary.id)) this.#mergeSummary(summary);
    this.#patch({ runtimeIncarnation: baseline.runtimeIncarnation, sessions: this.#sortedSessions() });
    this.#summaryStream = this.transport.connect(
      `/sessions/feed?after=${encodeURIComponent(baseline.cursor)}`,
      {
        onFrame: (value) => {
          if (this.#isSummaryCurrent(generation)) this.#handleSummaryFrame(value);
        },
        onDisconnect: () => {
          if (!this.#isSummaryCurrent(generation)) return;
          clearTimeout(this.#summaryReconnectTimer);
          this.#summaryReconnectTimer = setTimeout(() => {
            if (!this.#closed) {
              void this.#startSummaryFeed().catch((error) => this.#patch({ error: errorMessage(error) }));
            }
          }, RECONNECT_DELAY_MS);
        },
      },
    );
  }

  #handleSummaryFrame(value: unknown): void {
    if (!isRecord(value)) return;
    if (value.type === 'reset-required') {
      this.#summaryStream?.close();
      void this.#startSummaryFeed().catch((error) => this.#patch({ error: errorMessage(error) }));
      return;
    }
    if (value.type !== 'session-change') return;
    const sessionId = typeof value.sessionId === 'string' ? value.sessionId : undefined;
    if (!sessionId) return;
    if (value.changeType === 'removed') {
      this.#invalidateProjection(sessionId);
      this.#clearPendingCommands(sessionId);
      this.#sessions.delete(sessionId);
      this.#patch({ sessions: this.#sortedSessions() });
      if (this.#snapshot.activeSessionId === sessionId) {
        const fallback = latestSession([...this.#sessions.values()]);
        if (fallback) {
          void this.activate(fallback.id).catch((error) => this.#patch({ error: errorMessage(error) }));
        } else {
          this.#clearActiveSession(sessionId);
        }
      }
      return;
    }
    const payloadType = typeof value.type === 'string' ? value.type : undefined;
    const nestedType = typeof value.changeType === 'string' ? value.changeType : undefined;
    const actualType = nestedType ?? (payloadType === 'session-change' && typeof value.summary === 'object' ? 'updated' : undefined);
    const summary = isRecord(value.summary) ? value.summary as unknown as WebSessionSummary : undefined;
    if (summary) this.#mergeSummary(summary);
    if (!this.#sessions.has(sessionId) || actualType === 'added') {
      this.#requestProjection(sessionId);
    } else {
      this.#patch({ sessions: this.#sortedSessions() });
      if (this.#snapshot.activeSessionId === sessionId) {
        this.#requestProjection(sessionId);
      }
    }
  }

  #requestProjection(sessionId: string): void {
    const generation = this.#invalidateProjection(sessionId);
    void this.api.getSession(sessionId).then((session) => {
      if (this.#closed || this.#projectionGenerations.get(sessionId) !== generation) return;
      this.#acceptProjection(session);
    }).catch(() => undefined);
  }

  #invalidateProjection(sessionId: string): number {
    const generation = (this.#projectionGenerations.get(sessionId) ?? 0) + 1;
    this.#projectionGenerations.set(sessionId, generation);
    return generation;
  }

  #clearActiveSession(sessionId: string): void {
    this.#activeGeneration++;
    this.#stopSessionStream();
    this.#discardStreamFrames();
    this.#transientCursor = undefined;
    this.#pendingRunFrames = [];
    this.#resyncPromise = undefined;
    this.#loadedEnvelopes = [];
    this.#liveBuffer = [];
    this.store.reset(sessionId);
    this.#patch({
      activeSessionId: null,
      session: null,
      commandRecovery: undefined,
      connection: { phase: 'closed', updatedAt: Date.now(), message: 'Active session was removed' },
      history: { hasMoreBefore: false, loadedEvents: 0, loadingOlder: false },
    });
  }

  #isSummaryCurrent(generation: number): boolean {
    return this.#liveUpdates && !this.#closed && generation === this.#summaryGeneration;
  }

  #openSessionStream(generation: number, sessionId: string): void {
    this.#stopSessionStream();
    if (!this.#liveUpdates) return;
    const streamGeneration = this.#sessionStreamGeneration;
    const current = () => this.#isCurrent(generation, sessionId) && streamGeneration === this.#sessionStreamGeneration;
    const lastSequence = this.#lastSequence();
    const params = new URLSearchParams({ format: 'envelope', protocol: 'frames', replay: 'false', interaction: 'finite-v1' });
    if (lastSequence !== undefined) params.set('after', String(lastSequence));
    this.#sessionStream = this.transport.connect(`${sessionPath(sessionId)}/events?${params.toString()}`, {
      onOpen: () => {
        if (!current()) return;
        this.#patch({
          connection: {
            ...this.#snapshot.connection,
            phase: 'replaying',
            sessionId,
            message: 'Synchronizing live tail',
            updatedAt: Date.now(),
          },
        });
      },
      onFrame: (value) => { if (current()) this.#handleSessionFrame(generation, sessionId, value); },
      onDisconnect: (error) => { if (current()) this.#scheduleReconnect(generation, sessionId, error); },
    });
  }

  #handleSessionFrame(generation: number, sessionId: string, value: unknown): void {
    if (!this.#isCurrent(generation, sessionId) || !isRecord(value)) return;
    if (value.type === 'heartbeat') return;
    if ((value.type === 'replay-complete' || value.type === 'reset-required')
      && typeof value.runtimeIncarnation === 'string'
      && value.runtimeIncarnation !== this.#snapshot.session?.runtimeIncarnation) {
      // The Runtime can restart after the HTTP pair but before the SSE
      // handshake. A new sequence domain requires both facts again.
      void this.recover().catch(() => undefined);
      return;
    }
    if (value.type === 'reset-required') {
      void this.#resync(generation, sessionId, true);
      return;
    }
    if (value.type === 'replay-complete') {
      if (this.#resyncPromise) return;
      if (typeof value.lastSequence === 'number' && value.lastSequence > (this.#lastSequence() ?? 0)) {
        void this.#resync(generation, sessionId, false, value.lastSequence);
        return;
      }
      this.#patch({
        connection: {
          phase: 'live',
          sessionId,
          lastSequence: this.#lastSequence(),
          lastEventAt: this.#loadedEnvelopes.at(-1)?.timestamp,
          message: 'Live Runtime stream',
          updatedAt: Date.now(),
        },
      });
      for (const buffered of this.#liveBuffer.splice(0)) this.#applyStreamPayload(generation, sessionId, buffered);
      this.#requestProjection(sessionId);
      return;
    }
    if (this.#snapshot.connection.phase === 'resyncing') {
      if (this.#liveBuffer.length >= MAX_LIVE_BUFFER) {
        this.#liveBuffer = [];
        void this.#resync(generation, sessionId, true);
      } else {
        this.#liveBuffer.push(value);
      }
      return;
    }
    this.#applyStreamPayload(generation, sessionId, value);
  }

  #applyStreamPayload(generation: number, sessionId: string, value: unknown): void {
    if (!this.#isCurrent(generation, sessionId) || !isRecord(value)) return;
    if (value.type === 'durable-event' && isRuntimeEnvelope(value.envelope)) {
      if (value.envelope.sessionId !== sessionId) return;
      this.#flushStreamFrames();
      const envelope = normalizeEnvelope(value.envelope);
      const last = this.#lastSequence() ?? 0;
      if (envelope.sequence <= last) return;
      if (envelope.sequence !== last + 1) {
        this.#liveBuffer.push(value);
        void this.#resync(generation, sessionId, false);
        return;
      }
      this.#loadedEnvelopes = [...this.#loadedEnvelopes, envelope].slice(-MAX_HISTORY_WINDOW);
      this.#observeDurableRun(envelope);
      this.#dispatchEnvelope(envelope);
      this.#drainPendingRunFrames();
      this.#patch({
        connection: {
          ...this.#snapshot.connection,
          lastSequence: envelope.sequence,
          lastEventAt: envelope.timestamp,
          updatedAt: Date.now(),
        },
        history: {
          ...this.#snapshot.history,
          loadedEvents: this.#loadedEnvelopes.length,
          firstSequence: this.#loadedEnvelopes[0]?.sequence,
          lastSequence: envelope.sequence,
        },
      });
      return;
    }
    if (value.type === 'stream-frame' && isRuntimeFrame(value.frame)) {
      const frame = value.frame;
      if (frame.sessionId !== sessionId || frame.runtimeIncarnation !== this.#snapshot.session?.runtimeIncarnation) return;
      this.#acceptTransientFrame(frame);
    }
  }

  #acceptTransientFrame(frame: RuntimeAgentStreamFrameEnvelope): void {
    const cursor = this.#transientCursor;
    if (cursor && (frame.runId < cursor.runId || (frame.runId === cursor.runId && frame.offset <= cursor.offset))) return;
    if (frame.afterSequence > (this.#lastSequence() ?? 0)) {
      // A frame may overtake its durable turn boundary, even within one run.
      // Unknown future anchors are held only in this bounded active-session
      // buffer. Overflow drops excess transient data, never invents history.
      if (!this.#pendingRunFrames.some(pending => pending.runId === frame.runId && pending.offset === frame.offset) &&
          this.#pendingRunFrames.length < MAX_LIVE_BUFFER) this.#pendingRunFrames.push(frame);
      else if (this.#pendingRunFrames.length >= MAX_LIVE_BUFFER && this.#snapshot.connection.message !== 'Transient buffer full; excess deltas dropped while waiting for durable facts') {
        this.#patch({ connection: { ...this.#snapshot.connection, message: 'Transient buffer full; excess deltas dropped while waiting for durable facts' } });
      }
      return;
    }
    const anchor = this.#loadedEnvelopes.find(envelope => envelope.sequence === frame.afterSequence);
    // A truncated/unknown anchor cannot prove causality. Zero is the empty
    // baseline only; it is not a wildcard for an already loaded history.
    if (anchor ? anchor.runId !== frame.runId : frame.afterSequence !== 0 || this.#loadedEnvelopes.length > 0) return;
    const event = frame.event;
    const state = this.store.getState();
    if (event.type === 'agent_progress') {
      const child = state.agentSessions.get(event.toolCallId);
      if (!child || child.status !== 'running' || (cursor?.terminal && !child.isBackground)) return;
    } else {
      if (cursor?.terminal) return;
      if (event.type === 'tool_progress') {
        const tool = state.toolCalls.get(event.toolCallId);
        if (!tool || tool.status === 'complete') return;
      } else {
        const completed = event.type === 'text_delta' ? 'text' : 'thinking';
        if (anchor && [completed, 'done', 'error', 'turn_end'].includes(anchor.event.type)) return;
        if (this.#loadedEnvelopes.some(envelope => envelope.sequence > frame.afterSequence &&
          (envelope.runId !== frame.runId || [completed, 'user_message', 'turn_start', 'turn_end', 'tool_use', 'done', 'error'].includes(envelope.event.type)))) return;
      }
    }
    this.#transientCursor = { runId: frame.runId, offset: frame.offset, terminal: cursor?.runId === frame.runId ? cursor.terminal : false };
    this.#queueStreamFrame(normalizeEvent(frame.event), frame.timestamp);
  }

  #resync(generation: number, sessionId: string, full: boolean, watermark = 0): Promise<void> {
    if (this.#resyncPromise) return this.#resyncPromise;
    const streamGeneration = this.#sessionStreamGeneration;
    const current = () => this.#liveUpdates && streamGeneration === this.#sessionStreamGeneration && this.#isCurrent(generation, sessionId);
    this.#discardStreamFrames();
    this.#patch({
      connection: {
        ...this.#snapshot.connection,
        phase: 'resyncing',
        message: full ? 'Runtime requested a full history reset' : 'Sequence gap detected; filling durable tail',
        updatedAt: Date.now(),
      },
    });
    const operation = (async () => {
      const session = this.#requireActiveSession();
      const floor = this.#lastSequence() ?? 0;
      const checkHistory = (page: WebEventHistoryResponse) => {
        if (page.runtimeIncarnation !== undefined && page.runtimeIncarnation !== session.runtimeIncarnation)
          throw new Error('Runtime changed during history repair');
      };
      const replaceHistory = (page: WebEventHistoryResponse) => {
        checkHistory(page);
        const history = normalizeEnvelopes(page.events, sessionId).slice(-MAX_HISTORY_WINDOW);
        if ((history.at(-1)?.sequence ?? 0) < Math.max(floor, this.#lastSequence() ?? 0, watermark))
          throw new Error('History repair returned a stale snapshot');
        this.#loadedEnvelopes = history;
        this.#replayHistory(this.#requireActiveSession());
      };
      const after = full ? undefined : this.#lastSequence();
      let response = await this.api.getEventHistory(sessionId, {
        ...(after !== undefined ? { after } : {}),
        limit: MAX_HISTORY_WINDOW,
      });
      if (!current()) return;
      checkHistory(response);
      if (!full && (response.resetRequired || !durablePage(response.events, sessionId))) {
        response = await this.api.getEventHistory(sessionId, { limit: MAX_HISTORY_WINDOW });
        if (!current()) return;
        full = true;
      }
      if (full) {
        replaceHistory(response);
      } else {
        for (const envelope of normalizeEnvelopes(response.events, sessionId)) {
          const last = this.#lastSequence() ?? 0;
          if (envelope.sequence <= last) continue;
          if (envelope.sequence !== last + 1) {
            response = await this.api.getEventHistory(sessionId, { limit: MAX_HISTORY_WINDOW });
            if (!current()) return;
            replaceHistory(response);
            break;
          }
          this.#loadedEnvelopes = [...this.#loadedEnvelopes, envelope].slice(-MAX_HISTORY_WINDOW);
          this.#flushStreamFrames();
          this.#observeDurableRun(envelope);
          this.#dispatchEnvelope(envelope);
          this.#drainPendingRunFrames();
        }
      }
      this.#patch({ history: historyState(sessionId, this.#loadedEnvelopes, response, false) });
      const buffered = this.#liveBuffer.splice(0);
      for (const item of buffered) this.#applyStreamPayload(generation, sessionId, item);
      if (this.#liveBuffer.length || (this.#lastSequence() ?? 0) < watermark) {
        response = await this.api.getEventHistory(sessionId, { limit: MAX_HISTORY_WINDOW });
        if (!current()) return;
        replaceHistory(response);
        const afterFullReplay = this.#liveBuffer.splice(0);
        for (const item of afterFullReplay) this.#applyStreamPayload(generation, sessionId, item);
      }
      if (this.#liveBuffer.length) {
        this.#liveBuffer = [];
        this.#patch({
          history: { ...historyState(sessionId, this.#loadedEnvelopes, response, false), truncated: true },
        });
        this.#openSessionStream(generation, sessionId);
        return;
      }
      this.#patch({
        history: historyState(sessionId, this.#loadedEnvelopes, response, false),
        connection: {
          phase: 'live',
          sessionId,
          lastSequence: this.#lastSequence(),
          lastEventAt: this.#loadedEnvelopes.at(-1)?.timestamp,
          message: 'Live Runtime stream',
          updatedAt: Date.now(),
        },
      });
      this.#requestProjection(sessionId);
    })().catch((error) => {
      if (current()) {
        this.#patch({ error: errorMessage(error), connection: {
          ...this.#snapshot.connection,
          phase: 'disconnected',
          message: errorMessage(error),
          updatedAt: Date.now(),
        } });
      }
    }).finally(() => {
      if (this.#resyncPromise === operation) this.#resyncPromise = undefined;
    });
    this.#resyncPromise = operation;
    return operation;
  }

  #scheduleReconnect(generation: number, sessionId: string, error?: unknown): void {
    if (!this.#isCurrent(generation, sessionId) || this.#closed) return;
    this.#stopSessionStream();
    this.#flushStreamFrames();
    this.#patch({
      connection: {
        ...this.#snapshot.connection,
        phase: 'reconnecting',
        message: error ? errorMessage(error) : 'Runtime stream disconnected',
        updatedAt: Date.now(),
      },
    });
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => {
      if (this.#isCurrent(generation, sessionId)) this.#openSessionStream(generation, sessionId);
    }, RECONNECT_DELAY_MS);
  }

  // Session detail and the durable tail are separate reads. Keep the
  // cumulative prefix (which may predate retention) and add only later runs.
  #usageAtTail(session: WebRuntimeSessionInfo) {
    let tokenUsage = session.usage;
    let contextUsage = session.contextUsage ?? tokenUsage?.context;
    if (session.projectionAsOfSequence >= (this.#lastSequence() ?? 0)) return { tokenUsage, contextUsage };
    for (const { sequence, event } of this.#loadedEnvelopes) {
      if (sequence <= session.projectionAsOfSequence || event.type !== 'done') continue;
      if (tokenUsage && event.usage) tokenUsage = addTokenUsage(tokenUsage, event.usage);
      contextUsage = event.context ?? event.usage?.context;
    }
    return { tokenUsage, contextUsage };
  }

  #replayHistory(session: WebRuntimeSessionInfo): void {
    this.#discardStreamFrames();
    this.store.reset(session.id);
    for (const envelope of this.#loadedEnvelopes) this.#observeDurableRun(envelope);
    const history: AgentStoreEventInput[] = this.#loadedEnvelopes.map((envelope) => ({
      event: normalizeEvent(envelope.event),
      timestamp: envelope.timestamp,
      requestOrigin: { runId: envelope.runId, runtimeIncarnation: session.runtimeIncarnation, createdAt: envelope.timestamp },
    }));
    this.store.dispatchMany(history);
    if (session.pendingRequests !== undefined) this.#interactionProjection = { sessionId: session.id, incarnation: session.runtimeIncarnation, sequence: session.projectionAsOfSequence };
    this.store.syncRuntimeSession({
      sessionId: session.id,
      isRunning: session.isRunning,
      ...this.#usageAtTail(session),
      pendingRequests: session.pendingRequests,
      ...(session.projectionAsOfSequence >= (this.#lastSequence() ?? 0)
        ? { pendingQuestion: pendingInteractionQuestion(session.pendingInteraction) } : {}),
    });
    this.#applyPendingTail(session);
    this.#drainPendingRunFrames();
  }

  #mergeSummary(summary: WebSessionSummary): void {
    const current = this.#sessions.get(summary.id);
    if (!current) return;
    if (current.runtimeIncarnation === summary.runtimeIncarnation && summary.projectionAsOfSequence < current.projectionAsOfSequence) return;
    // Event sequence is not a projection revision: admission and cleanup can
    // change running state without appending an event. Feed order invalidates
    // outstanding local reads/commands, including same-sequence responses.
    this.#acceptProjection({ ...current, ...summary, pendingRequests: undefined });
  }

  #acceptProjection(value: WebRuntimeSessionInfo, generation?: number): boolean {
    if (this.#closed || (generation !== undefined && this.#projectionGenerations.get(value.id) !== generation)) return false;
    const session = normalizeSession(value);
    const previous = this.#sessions.get(session.id);
    if (previous?.runtimeIncarnation === session.runtimeIncarnation && session.projectionAsOfSequence < previous.projectionAsOfSequence) return false;
    this.#invalidateProjection(session.id);
    this.#sessions.set(session.id, session);
    if (this.#snapshot.activeSessionId === session.id) {
      if (session.pendingRequests !== undefined) this.#interactionProjection = { sessionId: session.id, incarnation: session.runtimeIncarnation, sequence: session.projectionAsOfSequence };
      this.store.syncRuntimeSession({
        sessionId: session.id,
        isRunning: session.isRunning,
        ...this.#usageAtTail(session),
        pendingRequests: session.pendingRequests,
        ...(session.projectionAsOfSequence >= (this.#lastSequence() ?? 0)
          ? { pendingQuestion: pendingInteractionQuestion(session.pendingInteraction) } : {}),
      });
      this.#applyPendingTail(session);
      this.#patch({ session, runtimeIncarnation: session.runtimeIncarnation, sessions: this.#sortedSessions() });
      if (previous && previous.runtimeIncarnation !== session.runtimeIncarnation && this.#sessionStream) {
        // A new Runtime has a new run/sequence domain. Fence the old connection
        // before obtaining a fresh baseline; its late frames cannot reappear.
        void this.activate(session.id).catch(error => this.#patch({ error: errorMessage(error) }));
      }
    } else {
      this.#patch({ sessions: this.#sortedSessions() });
    }
    return true;
  }

  #dispatchEnvelope(envelope: RuntimeAgentEventEnvelope): void {
    const projection = this.#interactionProjection;
    const questionEvent = envelope.event.type === 'user_question' || envelope.event.type === 'user_answer'
      || (envelope.event.type === 'user_request' && envelope.event.request.kind !== 'interaction');
    if (questionEvent && envelope.sequence <= (this.#snapshot.session?.projectionAsOfSequence ?? -1)) return;
    const typed = envelope.event.type === 'interaction_result' || (envelope.event.type === 'user_request' && envelope.event.request.kind === 'interaction');
    if (typed && projection?.sessionId === envelope.sessionId && projection.incarnation === this.#snapshot.session?.runtimeIncarnation && envelope.sequence <= projection.sequence) return;
    // The authoritative snapshot already includes covered terminal usage;
    // still dispatch the terminal to commit its transcript, without counting twice.
    const event = envelope.event.type === 'done' && this.#snapshot.session?.usage
      && envelope.sequence <= this.#snapshot.session.projectionAsOfSequence
      ? { ...envelope.event, usage: undefined, context: undefined } : envelope.event;
    this.store.dispatch(event, envelope.timestamp, {
      runId: envelope.runId, runtimeIncarnation: this.#snapshot.runtimeIncarnation!, createdAt: envelope.timestamp,
    });
  }

  #applyPendingTail(session: WebRuntimeSessionInfo): void {
    if (session.pendingRequests === undefined) return;
    for (const envelope of this.#loadedEnvelopes) {
      if (envelope.sequence <= session.projectionAsOfSequence) continue;
      if (envelope.event.type === 'done' || envelope.event.type === 'error') {
        this.store.syncRuntimeSession({ sessionId: session.id, isRunning: session.isRunning, pendingRequests: [] });
      } else if (envelope.event.type === 'interaction_result' || (envelope.event.type === 'user_request' && envelope.event.request.kind === 'interaction')) this.store.dispatch(envelope.event, envelope.timestamp);
    }
  }

  async #withStableCommand<T>(
    session: WebRuntimeSessionInfo,
    key: string,
    operation: (command: WebCommandMetadata) => Promise<T>,
    intent: ClientCommandIntent = {},
  ): Promise<T> {
    const command = this.#newCommand(session, key, intent);
    const result = await operation(command);
    this.#receipts.settle(key, command.commandId);
    return result;
  }

  #newCommand(session: WebRuntimeSessionInfo, key: string, intent: ClientCommandIntent): WebCommandMetadata {
    const pending = this.#receipts.pending(key);
    const fence = !intent.newIntent && pending ? pending.fence : session.runtimeIncarnation;
    return {
      ...this.#receipts.command(key, fence, intent),
      expectedRuntimeIncarnation: fence,
    };
  }

  #clearPendingCommands(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    this.#receipts.clear(prefix);
    for (const key of this.#pendingInputs.keys()) {
      if (key.startsWith(prefix)) this.#pendingInputs.delete(key);
    }
  }

  #requireActiveSession(): WebRuntimeSessionInfo {
    const session = this.#snapshot.session;
    if (!session) throw new Error('No active Runtime session');
    return session;
  }

  #lastSequence(): number | undefined {
    return this.#loadedEnvelopes.at(-1)?.sequence;
  }

  #isCurrent(generation: number, sessionId: string): boolean {
    return !this.#closed && generation === this.#activeGeneration && this.#snapshot.activeSessionId === sessionId;
  }

  #stopSessionStream(): void {
    this.#sessionStreamGeneration++;
    clearTimeout(this.#reconnectTimer);
    this.#sessionStream?.close();
    this.#sessionStream = undefined;
  }

  #observeDurableRun(envelope: RuntimeAgentEventEnvelope): void {
    const cursor = this.#transientCursor;
    if (!cursor || envelope.runId > cursor.runId) {
      this.#transientCursor = { runId: envelope.runId, offset: 0, terminal: false };
    }
    if (this.#transientCursor?.runId === envelope.runId && (envelope.event.type === 'done' || envelope.event.type === 'error')) {
      this.#transientCursor.terminal = true;
    }
  }

  #drainPendingRunFrames(): void {
    const pending = this.#pendingRunFrames.splice(0).sort((a, b) => a.runId - b.runId || a.offset - b.offset);
    for (const frame of pending) this.#acceptTransientFrame(frame);
  }

  #queueStreamFrame(event: AgentEvent, timestamp: number): void {
    this.#streamFrameBuffer.push({ event, timestamp });
    if (this.#streamFrameBuffer.length >= MAX_STREAM_FRAME_BATCH) {
      this.#flushStreamFrames();
      return;
    }
    if (this.#streamFrameFlushTimer) return;
    this.#streamFrameFlushTimer = setTimeout(() => this.#flushStreamFrames(), STREAM_FRAME_BATCH_MS);
  }

  #flushStreamFrames(): void {
    clearTimeout(this.#streamFrameFlushTimer);
    this.#streamFrameFlushTimer = undefined;
    const frames = this.#streamFrameBuffer.splice(0);
    if (frames.length) this.store.dispatchMany(frames);
  }

  #discardStreamFrames(): void {
    clearTimeout(this.#streamFrameFlushTimer);
    this.#streamFrameFlushTimer = undefined;
    this.#streamFrameBuffer = [];
  }

  #sortedSessions(): WebRuntimeSessionInfo[] {
    return [...this.#sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  #attachStore(): void {
    this.#storeUnsubscribe?.();
    this.#storeUnsubscribe = this.store.onChange(() => this.#patch({}));
  }

  #patch(patch: Partial<SessionControllerSnapshot>): void {
    this.#snapshot = {
      ...this.#snapshot,
      ...patch,
      agent: this.store.getState() as SessionControllerSnapshot['agent'],
    };
    for (const listener of [...this.#listeners]) listener();
  }
}

function normalizeSession(session: WebRuntimeSessionInfo): WebRuntimeSessionInfo {
  const isRunning = Boolean(session.isRunning);
  const runPhase = session.runPhase ?? (isRunning ? 'running' : 'idle');
  return {
    ...session,
    toolProfile: session.toolProfile ?? session.toolMode,
    runtimeIncarnation: session.runtimeIncarnation ?? '',
    projectionAsOfSequence: session.projectionAsOfSequence ?? 0,
    eventRetention: session.eventRetention ?? { oldestAvailableSequence: null, lastAvailableSequence: session.eventCount ?? 0 },
    runPhase,
    sessionHealth: session.sessionHealth ?? 'healthy',
    resumable: session.resumable ?? false,
    acceptsPrompt: session.acceptsPrompt ?? runPhase === 'idle',
    pendingInteraction: session.pendingInteraction ?? null,
    queuedInputs: session.queuedInputs ?? [],
    isRunning,
  };
}

function normalizeEnvelopes(items: RuntimeAgentEventEnvelope[], sessionId: string): RuntimeAgentEventEnvelope[] {
  const page = durablePage(items, sessionId);
  if (!page) throw new Error('Invalid or incomplete durable history');
  return page.map(normalizeEnvelope);
}

function normalizeEnvelope(envelope: RuntimeAgentEventEnvelope): RuntimeAgentEventEnvelope {
  return { ...envelope, event: normalizeEvent(envelope.event) };
}

function normalizeEvent(event: AgentEvent): AgentEvent {
  if (event.type !== 'error' || event.error instanceof Error) return event;
  const raw = event.error as unknown;
  const message = isRecord(raw) && 'message' in raw ? String(raw.message) : String(raw);
  return { ...event, error: new Error(message) };
}

function mergeEnvelopes(...groups: RuntimeAgentEventEnvelope[][]): RuntimeAgentEventEnvelope[] {
  const bySequence = new Map<number, RuntimeAgentEventEnvelope>();
  for (const group of groups) for (const envelope of group) bySequence.set(envelope.sequence, envelope);
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

function isRuntimeFrame(value: unknown): value is RuntimeAgentStreamFrameEnvelope {
  if (!isRecord(value)) return false;
  return value.kind === 'frame' &&
    Number.isSafeInteger(value.offset) && (value.offset as number) > 0 &&
    Number.isSafeInteger(value.afterSequence) && (value.afterSequence as number) >= 0 &&
    typeof value.timestamp === 'number' &&
    typeof value.sessionId === 'string' &&
    Number.isSafeInteger(value.runId) && (value.runId as number) > 0 &&
    typeof value.runtimeIncarnation === 'string' &&
    isRecord(value.event) &&
    ['text_delta', 'thinking_delta', 'tool_progress', 'agent_progress'].includes(String(value.event.type));
}

function historyState(
  sessionId: string,
  envelopes: RuntimeAgentEventEnvelope[],
  response?: WebEventHistoryResponse,
  loadingOlder = false,
): SessionControllerSnapshot['history'] {
  return {
    sessionId,
    hasMoreBefore: Boolean(response?.page?.hasMoreBefore),
    loadedEvents: envelopes.length,
    firstSequence: envelopes[0]?.sequence,
    lastSequence: envelopes.at(-1)?.sequence,
    loadingOlder,
    truncated: response?.resetRequired === true,
  };
}

function latestSession(sessions: WebRuntimeSessionInfo[]): WebRuntimeSessionInfo | undefined {
  return [...sessions].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
}

function mutationKey(sessionId: string, ...parts: string[]): string {
  return [sessionId, ...parts].join('\u0000');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
