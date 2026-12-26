import { displayErrorMessage } from './display-error.js';
import { DisplayLocaleContext, parseLocaleCommand, saveDisplayLocale, translate, type DisplayLocale } from './display-locale.js';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Box, Text, useApp } from 'ink';
import { pendingQuestionRequest, pendingInteractionQuestion } from '@cortx-ai/client';
import type { PendingQuestion } from '@cortx-ai/client';
import type { Logger } from '@nerax-ai/logger';
import { AppShell } from './components/app-shell.js';
import { discoverSkillItems, type SkillItem } from './plugins/skill-plugin.js';
import { processEvent } from './renderer.js';
import { TuiStore } from './store.js';
import type { TuiHost } from './tui-host.js';
import type { TuiAgentInfo, TuiEventSubscription, TuiSessionAdapter } from './runtime-session.js';
import type { TuiRegistry } from './tui-registry.js';

export interface AppProps {
  host: TuiHost;
  setupPath?: string;
  initialDisplayLocale?: DisplayLocale;
  logger?: Logger;
}

export type RegistryStatus = 'loading' | 'ready' | 'failed';

interface SubmitInputDeps {
  locale?: DisplayLocale;
  registryStatus: RegistryStatus;
  registryError: string | null;
  registry: Pick<TuiRegistry, 'executeCommand'>;
  session: Pick<TuiSessionAdapter, 'abort' | 'prompt'>;
  store: Pick<TuiStore, 'addUserMessage' | 'dispatch'>;
}

function registryUnavailableMessage(status: RegistryStatus, error: string | null, locale: DisplayLocale = 'en'): string {
  return status === 'failed'
    ? translate(locale, 'app.registryUnavailable', { reason: error ?? translate(locale, 'app.registryFailure') })
    : translate(locale, 'app.registryLoading');
}

export async function submitInput(value: string, deps: SubmitInputDeps): Promise<void> {
  if (value.startsWith('/')) {
    if (deps.registryStatus !== 'ready') {
      deps.store.dispatch({ type: 'error', error: new Error(registryUnavailableMessage(deps.registryStatus, deps.registryError, deps.locale)) });
      return;
    }
    const separator = value.search(/\s/);
    const name = separator < 0 ? value : value.slice(0, separator);
    const commandArgs = separator < 0 ? '' : value.slice(separator).trimStart();
    const found = await deps.registry.executeCommand(name, commandArgs, {
      abort: () => { void deps.session.abort('user interrupt'); },
    });
    if (found) return;
  }

  deps.store.addUserMessage(value);
  Promise.resolve(deps.session.prompt(value)).catch((error) => {
    deps.store.dispatch({ type: 'error', error: asError(error, deps.locale) });
  });
}

export default function App({ host, setupPath, initialDisplayLocale = 'en' }: AppProps) {
  const [displayLocale, setDisplayLocale] = useState<DisplayLocale>(initialDisplayLocale);
  const { exit } = useApp();
  const registry = host.registry;
  const store = useMemo(() => new TuiStore(), []);
  const [inspection, setInspection] = useState('');
  const [activeSession, setActiveSession] = useState(() => host.sessions.current);
  const question = useSyncExternalStore(
    useCallback(listener => store.onChange(listener), [store]),
    useCallback(() => store.getState().pendingQuestion, [store]),
  );
  const [answerFailure, setAnswerFailure] = useState<{ question: PendingQuestion; response: string; message: string } | null>(null);
  const answering = useRef<PendingQuestion | null>(null);
  const recovery = useSyncExternalStore(host.sessions.subscribeCommandRecovery, host.sessions.getCommandRecovery);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [agents, setAgents] = useState<TuiAgentInfo[]>([]);
  const [agentPickerLoading, setAgentPickerLoading] = useState(false);
  const [agentPickerError, setAgentPickerError] = useState<string | null>(null);

  const info = activeSession.getInfo();

  useEffect(() => {
    let generation = 0;
    let subscription: TuiEventSubscription | undefined;
    const attach = (session: TuiSessionAdapter) => {
      const current = ++generation;
      void subscription?.close().catch(error => store.dispatch({ type: 'error', error: asError(error) }));
      setInspection('');
      setActiveSession(session);
      store.reset(session.getInfo().id);
      // Attach inside the authority notification, not a later React effect:
      // Agent launch can now await this exact session's real ready handshake.
      subscription = session.subscribe((event, requestOrigin) => {
        if (current === generation) processEvent(event, store, undefined, requestOrigin);
      }, {
        onReset: info => { if (current === generation) store.reset(info.id); },
        onReplayComplete: info => {
          if (current === generation) store.syncRuntimeSession({ sessionId: info.id, isRunning: info.isRunning,
            pendingQuestion: pendingInteractionQuestion(info.pendingInteraction),
            pendingRequests: info.pendingRequests ?? [], tokenUsage: info.usage, contextUsage: info.contextUsage ?? info.usage?.context });
        },
      });
    };
    const unsubscribe = host.sessions.subscribe(attach);
    const cleanup = () => {
      generation++;
      unsubscribe();
      const current = subscription;
      subscription = undefined;
      void current?.close().catch(() => undefined);
    };
    try { attach(host.sessions.current); }
    catch (error) { cleanup(); throw error; }
    return cleanup;
  }, [host, store]);

  useEffect(() => {
    if (activeSession.mode === 'remote') {
      setSkills([]);
      return;
    }
    let cancelled = false;
    discoverSkillItems(info.workingDirectory)
      .then((items) => { if (!cancelled) setSkills(items); })
      .catch(() => { if (!cancelled) setSkills([]); });
    return () => { cancelled = true; };
  }, [activeSession.mode, info.workingDirectory]);

  const closeAgentPicker = useCallback(() => {
    setAgentPickerOpen(false);
    setAgentPickerLoading(false);
  }, []);

  const openAgentPicker = useCallback(async () => {
    setAgentPickerOpen(true);
    setAgentPickerLoading(true);
    setAgentPickerError(null);
    setAgents([]);
    try {
      setAgents(await host.sessions.listAgents());
    } catch (error) {
      setAgentPickerError(translate(displayLocale, 'app.agentFailed', { reason: displayErrorMessage(error, displayLocale) }));
    } finally {
      setAgentPickerLoading(false);
    }
  }, [displayLocale, host]);

  useEffect(() => {
    host.updateActions({
      getDisplayLocale: () => displayLocale,
      exit,
      clear: () => store.reset(host.sessions.current.getInfo().id),
      getConfig: () => ({
        mode: host.sessions.current.mode,
        sessionId: host.sessions.current.getInfo().id,
        workingDirectory: host.sessions.current.getInfo().workingDirectory,
      }),
      openAgentPicker,
      inspect: setInspection,
      showNotice: (message) => store.showNotice(message),
      showError: (message) => store.dispatch({ type: 'error', error: new Error(message) }),
    });
  }, [displayLocale, exit, host, openAgentPicker, store]);

  useEffect(() => () => store.dispose(), [store]);

  const submit = useCallback((value: string) => {
    if (host.sessions.current !== activeSession) return;
    if (/^\/(?:inputs|changes|context|recovery|fork|steer)(?:\s|$)/.test(value)) {
      const [name] = value.split(/\s+/);
      void registry.executeCommand(name!, value.slice(name!.length).trimStart(), { abort: () => {} });
      return;
    }
    const pending = store.getState().pendingQuestion;
    if (pending) {
      if (answering.current === pending) return;
      const retry = answerFailure?.question === pending && value.startsWith('/retry');
      if (retry && value === '/retry cancel') { setAnswerFailure(null); return; }
      if (retry && value !== '/retry' && value !== '/retry new confirm') return;
      const response = retry ? answerFailure.response : value;
      const intent = retry && value === '/retry new confirm' ? { newIntent: true } : undefined;
      setAnswerFailure(null);
      answering.current = pending;
      void (async () => activeSession.answerUser(pending.toolCallId, response, pendingQuestionRequest(pending), intent))().catch((error) => {
        // A failed command is not an Agent error/terminal event. Keep the
        // displayed request and its receipt so a retry cannot become a prompt.
        if (host.sessions.current === activeSession && store.getState().pendingQuestion === pending) {
          setAnswerFailure({ question: pending, response, message: translate(displayLocale, 'app.answerFailed', { reason: displayErrorMessage(error, displayLocale) }) });
        }
      }).finally(() => {
        if (answering.current === pending) answering.current = null;
      });
      return;
    }
    const localeCommand = parseLocaleCommand(value);
    if (localeCommand) {
      if ('error' in localeCommand) store.showNotice(translate(displayLocale, 'locale.usage'));
      else void saveDisplayLocale(localeCommand.locale).then(() => {
        setDisplayLocale(localeCommand.locale);
        store.showNotice(translate(localeCommand.locale, 'locale.changed'));
      }).catch(error => store.dispatch({ type: 'error', error: new Error(translate(displayLocale, 'locale.failed', { reason: displayErrorMessage(error, displayLocale) })) }));
      return;
    }
    const running = store.getState().status === 'running';
    void submitInput(value, {
      locale: displayLocale,
      registryStatus: 'ready',
      registryError: null,
      registry,
      session: { prompt: async message => {
        if (setupPath) {
          store.showNotice(translate(displayLocale, 'setup.blocked', { path: setupPath }));
          return;
        }
        await host.sessions.prompt(message, activeSession, running);
      }, abort: () => host.sessions.abort(activeSession) },
      store: {
        // Only the committed user_message is history. A queued or rejected
        // instruction must never masquerade as an independent prompt.
        addUserMessage: () => {},
        dispatch: event => { if (host.sessions.current === activeSession) store.dispatch(event); },
      },
    });
  }, [activeSession, answerFailure, displayLocale, host, registry, setupPath, store]);

  const steer = useCallback((value: string) => {
    Promise.resolve(host.sessions.steer(value, activeSession)).catch((error) => {
      if (host.sessions.current === activeSession) store.dispatch({ type: 'error', error: new Error(translate(displayLocale, 'app.steerFailed', { reason: displayErrorMessage(error, displayLocale) })) });
    });
  }, [activeSession, displayLocale, host, store]);

  const abort = useCallback(() => {
    Promise.resolve(host.sessions.abort(activeSession)).catch((error) => {
      if (host.sessions.current === activeSession) store.dispatch({ type: 'error', error: new Error(translate(displayLocale, 'app.abortFailed', { reason: displayErrorMessage(error, displayLocale) })) });
    });
    store.setInterrupting();
  }, [activeSession, displayLocale, host, store]);

  return (
    <DisplayLocaleContext.Provider value={displayLocale}>
    {inspection && <Box paddingX={1} borderStyle="round"><Text>{inspection}</Text></Box>}
    {question && <Box paddingX={1} flexDirection="column">
      <Text bold>{translate(displayLocale, question.kind === 'tool_approval' ? 'approval.required' : 'input.requested')}</Text>
      <Text>{question.question}</Text>
      {question.kind === 'tool_approval' && question.context && <Text>{JSON.stringify(question.context)}</Text>}
      {question.allowedResponses?.length ? <Text>{translate(displayLocale, 'input.answers', { answers: question.allowedResponses.join(' / ') })}</Text> : null}
      {answerFailure?.question === question && <>
        <Text color="red">{answerFailure.message}</Text>
        <Text>{translate(displayLocale, 'app.answerRecovery')}</Text>
      </>}
    </Box>}
    {recovery && <Box paddingX={1} flexDirection="column"><Text color="yellow">{translate(displayLocale, 'app.unknownResult', { action: recovery.command.action, session: recovery.sessionId })}</Text>
      <Text>{translate(displayLocale, 'app.commandRecovery')}</Text>
      {'message' in recovery.command && <Text>{recovery.command.message}</Text>}
    </Box>}
    <AppShell
      store={store}
      registry={registry}
      registryReady
      setupPath={setupPath}
      model={info.model}
      cwd={info.workingDirectory}
      runtimeMode={activeSession.mode}
      skills={skills}
      agentSessionsStore={activeSession.agentSessions}
      onSubmit={submit}
      onAnswerInteraction={activeSession.answerInteraction ? (requestId, answer) => activeSession.answerInteraction!(requestId, answer) : undefined}
      onSteer={steer}
      onAbort={abort}
      onForceExit={exit}
      agentPickerOpen={agentPickerOpen}
      agents={agents}
      agentPickerLoading={agentPickerLoading}
      agentPickerError={agentPickerError}
      onAgentPickerClose={closeAgentPicker}
    />
    </DisplayLocaleContext.Provider>
  );
}

function asError(error: unknown, locale: DisplayLocale = 'en'): Error {
  const message = displayErrorMessage(error, locale);
  return error instanceof Error && error.message === message ? error : new Error(message, { cause: error });
}
