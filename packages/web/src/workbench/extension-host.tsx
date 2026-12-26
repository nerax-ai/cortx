import { useTranslation } from '../locales/locale';
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { WebExtensionRuntime, type WebMount, type WebUiContribution, type WebUiSnapshot } from '@cortx-ai/client/web-extension';
import type { UiProjection } from '@cortx-ai/sdk';
import type { CortxApiClient } from '@cortx-ai/client';

const empty: WebUiSnapshot = { connected: false, items: [], commands: [], diagnostics: [] };
const noopSubscribe = () => () => {};
const emptySnapshot = () => empty;
const HostContext = createContext<{ runtime?: WebExtensionRuntime; snapshot: WebUiSnapshot; sessionId?: string }>({ snapshot: empty });

export function ExtensionHostProvider({ api, projectId, sessionId, children }: {
  api: CortxApiClient;
  projectId?: string | null;
  sessionId?: string | null;
  children: ReactNode;
}) {
  const [hostState, setHostState] = useState<{ api: CortxApiClient; runtime: WebExtensionRuntime }>();
  // Passive effect cleanup happens after the switch render. Do not expose the
  // old project's (or connection's) capabilities during that committed frame.
  const runtime = hostState?.api === api && hostState.runtime.projectId === projectId ? hostState.runtime : undefined;
  useEffect(() => {
    if (!projectId) { setHostState(undefined); return; }
    const host = new WebExtensionRuntime(api.connection, projectId);
    const updateVisibility = () => host.setLiveUpdates(document.visibilityState !== 'hidden' && navigator.onLine);
    updateVisibility();
    document.addEventListener('visibilitychange', updateVisibility);
    window.addEventListener('online', updateVisibility);
    window.addEventListener('offline', updateVisibility);
    setHostState({ api, runtime: host }); host.start();
    return () => {
      document.removeEventListener('visibilitychange', updateVisibility);
      window.removeEventListener('online', updateVisibility);
      window.removeEventListener('offline', updateVisibility);
      void host.close().catch(() => undefined);
    };
  }, [api, projectId]);
  useEffect(() => { runtime?.setProjection({ sessionId: sessionId ?? undefined }); }, [runtime, sessionId]);
  const snapshot = useSyncExternalStore(runtime?.subscribe ?? noopSubscribe, runtime?.getSnapshot ?? emptySnapshot, emptySnapshot);
  return <HostContext.Provider value={{ runtime, snapshot, sessionId: sessionId ?? undefined }}>{children}</HostContext.Provider>;
}

export function useWebExtensions() { return useContext(HostContext); }

export function ExtensionContent({ contribution, projection, fallback }: {
  contribution: WebUiContribution;
  projection?: UiProjection;
  fallback?: ReactNode;
}) {
  const { runtime, sessionId } = useWebExtensions();
  const element = useRef<HTMLDivElement>(null);
  const mounted = useRef<WebMount | undefined>(undefined);
  const latest = useRef<UiProjection>({});
  latest.current = { sessionId, ...projection };
  const [failed, setFailed] = useState(false);
  const sessionKey = contribution.item.scope === 'session' ? sessionId : undefined;
  useEffect(() => {
    if (!runtime || !element.current) return;
    let disposed = false;
    // Each effect owns a separate root. Late cleanup can never erase its successor.
    const root = document.createElement('div');
    const lifetime = new AbortController();
    element.current.append(root);
    setFailed(false);
    void runtime.mount(contribution, root, latest.current, () => { if (!disposed) setFailed(true); }, lifetime.signal).then(value => {
      if (disposed) { void Promise.resolve(value.dispose()).catch(() => undefined); return; }
      mounted.current = value;
      void Promise.resolve(value.update?.(latest.current)).catch(() => { if (!disposed) setFailed(true); });
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => { disposed = true; lifetime.abort(); root.remove(); const value = mounted.current; mounted.current = undefined; if (value) void Promise.resolve(value.dispose()).catch(() => undefined); };
  }, [runtime, contribution.key, sessionKey]);
  useEffect(() => { if (mounted.current) void Promise.resolve(mounted.current.update?.(latest.current)).catch(() => setFailed(true)); }, [projection, sessionId]);
  return <><div ref={element} hidden={failed} data-extension={contribution.key} />{failed && fallback}</>;
}

export function ExtensionRenderer({ kind, match, projection, fallback }: {
  kind: 'message' | 'tool'; match: string; projection: UiProjection; fallback: ReactNode;
}) {
  const { snapshot } = useWebExtensions();
  const contribution = snapshot.items.find(candidate => candidate.item.kind === kind && 'match' in candidate.item && candidate.item.match === match);
  return contribution ? <ExtensionContent contribution={contribution} projection={projection} fallback={fallback} /> : fallback;
}

export function ExtensionCommands() {
  const t = useTranslation();
  const { runtime, snapshot } = useWebExtensions();
  if (!snapshot.commands.length && !snapshot.diagnostics.length) return null;
  return <details className="border-b border-[var(--cortx-border)] px-3 py-1 text-xs">
    <summary>{t('extension.commands')}{snapshot.connected ? '' : t('extension.disconnected')}</summary>
    {!snapshot.connected && <button type="button" className="m-1 rounded border border-[var(--cortx-border)] px-2 py-1" onClick={() => runtime?.retry()}>{t('extension.retry')}</button>}
    {snapshot.commands.map(command => <ExtensionCommandButton key={`${runtime?.projectId}/${command.owner}/${command.contributionId}/${command.generation}`}
      runtime={runtime} command={command} connected={snapshot.connected} />)}
    {snapshot.diagnostics.map((diagnostic, index) => <p key={index} role="status">{diagnostic.owner}: {diagnostic.message}</p>)}
  </details>;
}

function ExtensionCommandButton({ runtime, command, connected }: {
  runtime?: WebExtensionRuntime;
  command: WebUiSnapshot['commands'][number];
  connected: boolean;
}) {
  const t = useTranslation();
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    setBusy(false); setError(undefined);
    return () => { const active = pending.current; pending.current = null; active?.abort(); };
  }, [runtime]);
  async function execute() {
    if (!runtime || !connected || pending.current) return;
    const active = new AbortController();
    pending.current = active;
    setBusy(true); setError(undefined);
    try { await runtime.command(command, '', active.signal); }
    catch { if (pending.current === active) setError('failed'); }
    finally { if (pending.current === active) { pending.current = null; setBusy(false); } }
  }
  return <span>
    <button type="button" disabled={!connected || busy} aria-busy={busy} title={command.description}
      className="m-1 rounded border border-[var(--cortx-border)] px-2 py-1 disabled:opacity-50"
      onClick={() => void execute()}>{command.name}</button>
    {error && <span role="alert">{t('extension.commandFailed')}</span>}
  </span>;
}

export function ExtensionSettings() {
  const t = useTranslation();
  const { snapshot } = useWebExtensions();
  return <>{snapshot.items.filter(item => item.item.kind === 'settings').map(contribution => <section key={contribution.key} className="rounded-xl border border-[var(--cortx-border)] p-4">
    <h2>{contribution.item.title}</h2><ExtensionContent contribution={contribution} fallback={<p>{t('extension.settingsFailed')}</p>} />
  </section>)}</>;
}
