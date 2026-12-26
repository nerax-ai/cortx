import { createRoot } from 'react-dom/client';
import { StrictMode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CortxApiClient, SessionController, interactionRequestKey } from '@cortx-ai/client';
import { ExtensionHostProvider, ExtensionContent, ExtensionCommands, ExtensionSettings, useWebExtensions } from '../../src/workbench/extension-host.js';
import { MessageBubble } from '../../src/components/MessageBubble.js';
import { ToolCard } from '../../src/components/ToolCard.js';
import { InteractionDialog } from '../../src/components/InteractionDialog.js';
import '@unocss/reset/tailwind.css';
import '../../src/theme.css';
import '../../src/design-system/tokens.css';
import 'virtual:uno.css';

const api = new CortxApiClient('fixture-key', location.origin);
const projectId = document.body.dataset.project!;

function Page() {
  const [sessionId, setSessionId] = useState('session-one');
  const [hostKey, setHostKey] = useState(0);
  return <><nav>{['normal', 'delay', 'failure', 'hang'].map(mode => <a style={{ marginRight: 12 }} href={`/?mode=${mode}`} key={mode}>{mode} fixture</a>)}</nav>
  <ExtensionHostProvider key={hostKey} api={api} projectId={projectId} sessionId={sessionId}>
    <h1>{document.body.dataset.reactMode} UI host fixture</h1>
    <StrictModeProbe />
    <button onClick={() => setSessionId(current => current === 'session-one' ? 'session-two' : 'session-one')}>Switch session</button>
    <button onClick={() => manage('plugin.disable')}>Disable extension</button>
    <button onClick={() => manage('plugin.enable')}>Enable extension</button>
    <button onClick={() => setHostKey(value => value + 1)}>Remount host</button>
    <Content />
    <MessageBubble role="assistant" content="ORIGINAL MESSAGE" />
    <ToolCard toolCallId="real-tool-call" entry={{ toolName: 'fixture', input: {}, result: 'ORIGINAL RESULT', status: 'complete', isError: true }} />
    <ExtensionSettings />
    <ExtensionCommands />
  </ExtensionHostProvider><Interactions /><FixtureStatus /></>;
}
function Interactions() {
  const [controller, setController] = useState<SessionController>();
  useEffect(() => {
    const owned = new SessionController({ api, apiKey: 'fixture-key', baseUrl: location.origin, createInitialSession: false, activateInitialSession: false });
    setController(owned);
    return () => owned.close();
  }, []);
  return controller && <InteractionControls controller={controller} />;
}
function InteractionControls({ controller }: { controller: SessionController }) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [error, setError] = useState('');
  useEffect(() => { void controller.start().catch(error => setError(String(error))); }, [controller]);
  const request = snapshot.agent.pendingRequests?.[0];
  const start = async (kind: string, timeout = false) => {
    setError('');
    try {
      const response = await fetch('/fixture-interaction', { method: 'POST', headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, timeout }) });
      const data = await response.json();
      await controller.activate(data.sessionId);
      await controller.send('Run controlled interaction');
    } catch (error) { setError(String(error)); }
  };
  return <section aria-label="Finite interactions"><h2>Real Runtime → HTTP → SessionController → InteractionDialog</h2>
    {['confirm', 'select', 'input', 'notify'].map(kind => <button disabled={snapshot.agent.status === 'running' || Boolean(request)} key={kind} onClick={() => { void start(kind); }}>{kind} interaction</button>)}
    <button onClick={() => { void start('confirm', true); }}>Timeout interaction</button>
    <button onClick={() => controller.deactivate()}>Detach interaction host</button>
    <p role="status">Interaction state: {snapshot.agent.status}; pending {snapshot.agent.pendingRequests?.length ?? 0}; transport {snapshot.connection.phase}</p>
    {error && <p role="alert">{error}</p>}
    {request && <InteractionDialog key={JSON.stringify([snapshot.runtimeIncarnation, interactionRequestKey(request)])} request={request} onAnswer={(id, answer, intent) => controller.answerInteraction(id, answer, intent)} />}
  </section>;
}
function StrictModeProbe() {
  const node = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    document.body.dataset.strictSetups = String(Number(document.body.dataset.strictSetups ?? 0) + 1);
    const show = () => { if (node.current) node.current.textContent = `React ${document.body.dataset.reactMode}; effect setups ${document.body.dataset.strictSetups}; cleanups ${document.body.dataset.strictCleanups ?? 0}`; };
    show();
    return () => { document.body.dataset.strictCleanups = String(Number(document.body.dataset.strictCleanups ?? 0) + 1); show(); };
  }, []);
  return <p ref={node} aria-label="StrictMode effect evidence" />;
}
function FixtureStatus() {
  const [value, setValue] = useState('Not loaded');
  return <section><button onClick={() => { void fetch('/fixture-status').then(response => response.json()).then(value => setValue(JSON.stringify(value, null, 2))); }}>Read server status</button><pre>{value}</pre></section>;
}
function Content() {
  const { snapshot } = useWebExtensions();
  return <section aria-label="External panels">{snapshot.items.filter(item => item.item.kind === 'panel').map(item =>
    <ExtensionContent key={item.key} contribution={item} fallback={<p>Panel failed</p>} />)}</section>;
}
async function manage(type: 'plugin.disable' | 'plugin.enable') {
  await fetch('/api/plugins/actions', { method: 'POST', headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ type, pluginId: 'ui-fixture' }) });
}
createRoot(document.getElementById('root')!).render(<StrictMode><Page /></StrictMode>);
