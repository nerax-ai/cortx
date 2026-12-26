import type { LanguageClient } from '@synax-ai/core';
import type { AgentEvent, AgentRuntimeExtensions, LanguageMessage, Logger, Tool, ToolResult } from '@cortx-ai/sdk';
import { formatToolSummary } from '@cortx-ai/sdk';
import { AgentLoopController, agentLoop, observeAgentEvent, withAbortSignal } from '@cortx-ai/core';
import type { SubAgentSession, SubAgentSessionStore } from './session-store.js';

export interface SubAgentToolOptions {
  language: LanguageClient;
  model: string;
  reasoning?: {
    enabled?: boolean;
    effort?: string;
    maxTokens?: number;
  };
  maxOutputTokens?: number;
  limits?: import('@cortx-ai/sdk').AgentRunLimits;
  getTools(): Tool[];
  getExtensions(): AgentRuntimeExtensions;
  createChildHost?(input: {
    toolCallId: string;
    sessionId: string;
    runId?: number;
    isBackground: boolean;
  }): Promise<{ extensions: AgentRuntimeExtensions; signal: AbortSignal; close(reason?: unknown): Promise<void> }>;
  agentSessions: SubAgentSessionStore;
  onAgentEvent(event: AgentEvent): void;
  onLifecycle?(event: Extract<AgentEvent, { type: 'agent_started' | 'agent_completed' }>, signal?: AbortSignal, deadline?: number): Promise<void>;
}

function createUserMessage(text: string): LanguageMessage {
  return { role: 'user', content: [{ type: 'text', text }] } as LanguageMessage;
}

function summarizeValue(value: unknown, maxLength = 160): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}...`;
}

function childProgressForEvent(event: AgentEvent): string | undefined {
  if (event.type === 'tool_progress') return `  .. ${event.text}`;
  if (event.type === 'tool_result') {
    const prefix = event.isError ? '  <- tool error' : '  <- tool result';
    return `${prefix}: ${summarizeValue(event.result)}`;
  }
  if (event.type === 'thinking') return `  thinking: ${summarizeValue(event.content)}`;
  if (event.type === 'text') return `  ${summarizeValue(event.content)}`;
  if (event.type === 'error') return `  error: ${event.error.message}`;
  return undefined;
}

async function runSubAgentLoop(input: {
  loopOpts: Parameters<typeof agentLoop>[0];
  session: SubAgentSession;
  agentSessions: SubAgentSessionStore;
  toolCallId: string;
  controller: AgentLoopController;
  bridgeAskUser?: (event: Extract<AgentEvent, { type: 'user_request' | 'user_question' }>) => Promise<void>;
  reportProgress?: (text: string) => void;
  onAgentEvent(event: AgentEvent): void;
}): Promise<void> {
  const { loopOpts, session, agentSessions, toolCallId, controller, bridgeAskUser, reportProgress, onAgentEvent } =
    input;
  const bridgedQuestions = new Set<string>();
  try {
    for await (const event of agentLoop(loopOpts)) {
      agentSessions.recordEvent(toolCallId, event);
      if (event.type === 'user_request' || event.type === 'user_question') {
        const requestId = event.type === 'user_request' ? event.request.requestId : event.toolCallId;
        if (!bridgedQuestions.has(requestId) && bridgeAskUser) {
          bridgedQuestions.add(requestId);
          await bridgeAskUser(event);
        }
        if (event.type === 'user_question' && bridgedQuestions.has(requestId)) {
          continue;
        }
      }
      if (event.type === 'turn_start') session.iterations = event.iteration;
      if (event.type === 'tool_use') {
        session.toolCallCount++;
        const summary = formatToolSummary(event.toolCall.toolName, event.toolCall.input, { maxLength: 60 });
        const progressText = `  -> ${event.toolCall.toolName}${summary ? ': ' + summary : ''}`;
        reportProgress?.(progressText);
        onAgentEvent({ type: 'agent_progress', toolCallId, text: progressText });
      }
      const childProgress = childProgressForEvent(event);
      if (childProgress) {
        reportProgress?.(childProgress);
        onAgentEvent({ type: 'agent_progress', toolCallId, text: childProgress });
      }
      if (event.type === 'text') session.output += event.content;
      if (event.type === 'error') throw event.error;
      if (event.type === 'done') break;
    }
  } finally {
    controller.rejectPendingQuestions('Sub-agent loop completed');
  }
}

async function applySubAgentPolicies(input: {
  sessionId: string;
  parentToolCallId: string;
  prompt: string;
  description: string;
  isBackground: boolean;
  extensions: AgentRuntimeExtensions;
  signal?: AbortSignal;
  runId?: number;
}): Promise<ToolResult | undefined> {
  input.signal?.throwIfAborted();
  for (const policy of input.extensions.lifecycle) {
    if (!policy.beforeSubAgent) continue;
    const decision = await withAbortSignal(input.signal, Promise.resolve().then(() => policy.beforeSubAgent!({
      signal: input.signal ?? new AbortController().signal,
      runId: input.runId,
      sessionId: input.sessionId,
      parentToolCallId: input.parentToolCallId,
      prompt: input.prompt,
      description: input.description,
      isBackground: input.isBackground,
    })));
    if (!decision || decision.action === 'allow') continue;
    if (decision.action === 'deny') {
      const result = decision.result;
      if (typeof result === 'object' && result !== null) return result;
      return { success: false, error: String(result ?? decision.reason ?? 'Denied by session policy') };
    }
  }
  return undefined;
}

export function createSubAgentTool(options: SubAgentToolOptions): Tool {
  return {
    name: 'agent',
    description:
      'Launch a sub-agent to handle a complex sub-task that requires multiple tool calls in isolation. ONLY use this when the task is too complex for a single tool call and you need an autonomous loop. For simple questions, code explanations, and straightforward tasks, respond directly without using this tool.',
    sideEffects: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The task description for the sub-agent' },
        description: { type: 'string', description: 'Short description (3-5 words) of the task' },
        run_in_background: {
          type: 'boolean',
          description: 'Start the agent in the background and return immediately. The agent will run asynchronously.',
        },
      },
      required: ['prompt'],
    },
    async execute(input: Record<string, unknown>, ctx): Promise<ToolResult> {
      const prompt = input.prompt;
      if (!prompt || typeof prompt !== 'string') {
        return { success: false, error: 'Parameter "prompt" is required and must be a non-empty string.' };
      }

      const description = (input.description as string | undefined) ?? 'sub-agent';
      const isBackground = input.run_in_background === true;
      const toolCallId = ctx.toolCallId;
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      const childHost = await withAbortSignal(ctx.signal, Promise.resolve(options.createChildHost?.({
        toolCallId,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        isBackground,
      })).then(async host => {
        if (ctx.signal?.aborted) { await host?.close(ctx.signal.reason); throw ctx.signal.reason; }
        return host;
      }));
      const inheritedExtensions = childHost?.extensions ?? options.getExtensions();
      let childDeadline: number | undefined;
      const childExtensions = { ...inheritedExtensions, lifecycle: [...inheritedExtensions.lifecycle, {
        beforeModelRequest(context: import('@cortx-ai/sdk').AgentModelRequestInput) {
          childDeadline = context.deadline;
          return { action: 'allow' as const };
        },
      }] };
      const executionSignal = childHost
        ? AbortSignal.any(ctx.signal ? [ctx.signal, childHost.signal] : [childHost.signal])
        : ctx.signal;
      let policyResult: ToolResult | undefined;
      try { policyResult = await applySubAgentPolicies({
        signal: executionSignal,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        parentToolCallId: toolCallId,
        prompt,
        description,
        isBackground,
        extensions: childExtensions,
      }); } catch (error) {
        await childHost?.close(error);
        throw error;
      }
      if (policyResult) {
        await childHost?.close(new Error('Sub-agent denied by policy'));
        return policyResult;
      }

      const session = options.agentSessions.create(toolCallId, description, isBackground, ctx.sessionId, ctx.runId);
      let notificationSignal = executionSignal;
      const emitLifecycle = async (event: Extract<AgentEvent, { type: 'agent_started' | 'agent_completed' }>) => {
        // Parent ownership matches the durable envelope; toolCallId identifies this child.
        const fact = { ...event, sessionId: ctx.sessionId, runId: ctx.runId };
        void observeAgentEvent(childExtensions, fact, ctx.logger);
        options.onAgentEvent(fact);
        const deadline = isBackground && event.type === 'agent_completed' ? childDeadline : ctx.deadline;
        await options.onLifecycle?.(fact, notificationSignal, deadline);
      };
      ctx.reportProgress?.(`starting ${description}...`);
      await emitLifecycle({ type: 'agent_started', toolCallId, description, isBackground });

      const childController = new AgentLoopController();
      // Store cancellation, parent cancellation and host revocation all reach this controller.
      // The approval bridge must observe it as well as the child's model/tool loop.
      const childAbort = new AbortController();
      notificationSignal = AbortSignal.any([childAbort.signal, ...(childHost ? [childHost.signal] : []),
        ...(!isBackground && executionSignal ? [executionSignal] : [])]);
      const releaseChildAbort = childController.onAbort(reason => childAbort.abort(new Error(reason ?? 'child aborted')));
      const abortChild = () => childController.abort('parent aborted');
      if (ctx.signal?.aborted) abortChild();
      ctx.signal?.addEventListener('abort', abortChild, { once: true });
      if (childHost?.signal.aborted) abortChild();
      childHost?.signal.addEventListener('abort', abortChild, { once: true });
      options.agentSessions.registerAbort(toolCallId, (reason) => childController.abort(reason ?? 'parent aborted'));
      const bridgeAskUser = ctx.askUser
        ? async (event: Extract<AgentEvent, { type: 'user_request' | 'user_question' }>) => {
            const childToolCallId = event.type === 'user_request' ? event.request.requestId : event.toolCallId;
            const question = event.type === 'user_request' ? event.request.prompt : event.question;
            const request =
              event.type === 'user_request'
                ? {
                    ...event.request,
                    requestId: toolCallId,
                    context: {
                      ...event.request.context,
                      parentToolCallId: toolCallId,
                      childToolCallId,
                    },
                  }
                : {
                    requestId: toolCallId,
                    kind: 'question' as const,
                    prompt: question,
                    context: { parentToolCallId: toolCallId, childToolCallId },
                  };
            options.onAgentEvent({ type: 'user_request', request });
            const response = await withAbortSignal(childAbort.signal, ctx.askUser!(question));
            childController.answerUser(childToolCallId, response);
          }
        : undefined;

      const loopOpts: Parameters<typeof agentLoop>[0] = {
        language: options.language,
        sessionId: toolCallId,
        runId: ctx.runId,
        model: options.model,
        reasoning: options.reasoning,
        system: 'You are a sub-agent. Complete the task using available tools.',
        tools: options.getTools().filter((tool) => tool.name !== 'agent'),
        extensions: childExtensions,
        messages: [createUserMessage(prompt)],
        workingDirectory: ctx.workingDirectory,
        logger: ctx.logger as Logger,
        maxIterations: 10,
        maxOutputTokens: options.maxOutputTokens,
        controller: childController,
        // A real parent port decides availability; a legacy callback is only a
        // fallback for explicit old API consumers that do not provide a port.
        hasUI: () => ctx.ui ? ctx.ui.hasUI : Boolean(ctx.askUser),
        ui: ctx.ui,
        limits: options.limits,
      };

      if (isBackground) {
        void (async () => {
          try {
            await runSubAgentLoop({
              loopOpts,
              session,
              agentSessions: options.agentSessions,
              toolCallId,
              controller: childController,
              bridgeAskUser,
              onAgentEvent: options.onAgentEvent,
            });
            options.agentSessions.complete(toolCallId, false);
            await emitLifecycle({
              type: 'agent_completed',
              toolCallId,
              output: session.output,
              iterations: session.iterations,
              toolCallCount: session.toolCallCount,
            });
          } catch (error) {
            ctx.logger.error(
              `Background agent "${description}" failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            options.agentSessions.finish(toolCallId, childController.isAborted ? 'cancelled' : 'error');
            await emitLifecycle({
              type: 'agent_completed',
              toolCallId,
              output: '',
              iterations: session.iterations,
              toolCallCount: session.toolCallCount,
              isError: true,
            });
          } finally {
            releaseChildAbort();
            ctx.signal?.removeEventListener('abort', abortChild);
            childHost?.signal.removeEventListener('abort', abortChild);
            options.agentSessions.clearAbort(toolCallId);
            await childHost?.close(new Error(`Background sub-agent settled: ${toolCallId}`));
          }
        })();

        return { success: true, output: `Background agent started: ${description} [ID: ${toolCallId}]` };
      }

      try {
        await runSubAgentLoop({
          loopOpts,
          session,
          agentSessions: options.agentSessions,
          toolCallId,
          controller: childController,
          bridgeAskUser,
          reportProgress: (text) => ctx.reportProgress?.(text),
          onAgentEvent: options.onAgentEvent,
        });

        ctx.reportProgress?.(
          `done ${description} (${session.iterations} iterations, ${session.toolCallCount} tool calls)`,
        );
        options.agentSessions.complete(toolCallId, false);
        await emitLifecycle({
          type: 'agent_completed',
          toolCallId,
          output: session.output,
          iterations: session.iterations,
          toolCallCount: session.toolCallCount,
        });

        const preview =
          session.output.length > 800
            ? session.output.slice(0, 800) + `\n... (${session.output.length} chars total)`
            : session.output;
        return { success: true, output: preview || '(sub-agent produced no text output)' };
      } catch (error) {
        options.agentSessions.finish(toolCallId, childController.isAborted ? 'cancelled' : 'error');
        await emitLifecycle({
          type: 'agent_completed',
          toolCallId,
          output: '',
          iterations: session.iterations,
          toolCallCount: session.toolCallCount,
          isError: true,
        });
        ctx.reportProgress?.(`failed ${description}`);
        return { success: false, error: `Sub-agent failed: ${error instanceof Error ? error.message : String(error)}` };
      } finally {
        releaseChildAbort();
        ctx.signal?.removeEventListener('abort', abortChild);
        childHost?.signal.removeEventListener('abort', abortChild);
        options.agentSessions.clearAbort(toolCallId);
        await childHost?.close(new Error(`Foreground sub-agent settled: ${toolCallId}`));
      }
    },
  };
}
