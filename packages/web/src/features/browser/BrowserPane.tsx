import { useTranslation } from '../../locales/locale';
import type { OperationsController, OperationsControllerSnapshot } from '@cortx-ai/client';
import { useEffect, useRef, useState } from 'react';

interface BrowserPaneProps {
  controller: OperationsController;
  snapshot: OperationsControllerSnapshot;
  projectId: string;
  sessionId: string;
}

export function BrowserPane({ controller, snapshot, projectId, sessionId }: BrowserPaneProps) {
  const t = useTranslation();
  const preview = snapshot.browserPreview;
  // Only request feedback lives here; the binding stays owned by the Client.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const lifetime = useRef(0);
  useEffect(() => {
    lifetime.current++;
    pending.current = false;
    setBusy(false); setError(undefined);
    return () => { lifetime.current++; };
  }, [controller, projectId, sessionId, preview?.previewId]);
  async function retryPreview() {
    if (!preview || pending.current) return;
    const owner = lifetime.current;
    pending.current = true; setBusy(true); setError(undefined);
    try {
      await controller.createBrowserPreview({ projectId, sessionId, operationId: preview.operationId, url: preview.sourceUrl });
    } catch (reason) {
      if (owner === lifetime.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (owner === lifetime.current) { pending.current = false; setBusy(false); }
    }
  }
  function closePreview() {
    lifetime.current++;
    pending.current = false; setBusy(false); setError(undefined);
    controller.clearBrowserPreview();
  }
  return (
    <section aria-label={t('workspace.browser.label')} className="flex h-full min-h-0 flex-col">
      <header className="flex items-start justify-between gap-2 border-b border-[var(--cortx-border)] py-3 pl-4 pr-12">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-[var(--cortx-text-primary)]">{t('workspace.browser')}</h2>
          <p className="mt-1 truncate text-[10px] text-[var(--cortx-text-tertiary)]">{preview?.sourceUrl ?? t('workspace.no.session.owned.preview.selected')}</p>
        </div>
        {preview && <button type="button" onClick={closePreview} className="min-h-8 shrink-0 rounded-lg border border-[var(--cortx-border)] px-2 text-[11px]">{t('workspace.close.preview')}</button>}
      </header>
      <div className="border-b border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] px-4 py-2 text-[10px] text-[var(--cortx-status-attention)]">{t('workspace.untrusted.browser.content.credentialless.sandbox.downloads.and.top.navigation.blocked')}</div>
      {error && <p role="alert" className="m-3 rounded-lg border border-[var(--cortx-status-danger-border)] bg-[var(--cortx-status-danger-soft)] p-2 text-xs text-[var(--cortx-status-danger)]">{error}</p>}
      {preview?.status === 'ready' && preview.frameable ? (
        <iframe
          title={t('workspace.preview.url', { url: preview.sourceUrl })}
          src={preview.proxyUrl}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          {...({ credentialless: '' } as object)}
          className="min-h-0 flex-1 border-0 bg-[var(--cortx-surface-panel)]"
        />
      ) : preview ? (
        <div role="status" className="m-4 rounded-xl border border-[var(--cortx-status-attention-border)] bg-[var(--cortx-status-attention-soft)] p-4 text-[12px] text-[var(--cortx-status-attention)]">
          <p>{t('workspace.this.page.cannot.be.framed.safely.inside.cortx')}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <a
              href={preview.proxyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-8 items-center rounded-lg border border-[var(--cortx-status-attention-border)] bg-[var(--cortx-surface-panel)] px-3 font-medium"
            >
              {t('workspace.open.isolated.preview.tab')}
            </a>
            <button
              type="button"
              disabled={busy}
              onClick={() => void retryPreview()}
              className="min-h-8 rounded-lg border border-[var(--cortx-status-attention-border)] bg-[var(--cortx-surface-panel)] px-3 font-medium disabled:opacity-40"
            >
              {busy ? t('workspace.retrying.secure.preview') : t('workspace.retry.secure.preview')}
            </button>
          </div>
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 place-items-center p-6 text-center text-[12px] text-[var(--cortx-text-tertiary)]">{t('workspace.start.a.session.process.then.open.its.local.http.url.from.terminal')}</div>
      )}
    </section>
  );
}
