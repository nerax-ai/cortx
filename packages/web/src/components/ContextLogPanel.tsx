import { useTranslation } from '../locales/locale';
import { useRef, useState } from 'react';
import { contextLog, type ContextLog, type ChangeReader, type WebRuntimeSessionInfo } from '@cortx-ai/client';

export function ContextLogPanel({ session, read }: { session: WebRuntimeSessionInfo; read: ChangeReader }) {
  const t = useTranslation();
  const request = useRef(0);
  const [page, setPage] = useState<ContextLog>();
  const [status, setStatus] = useState('');
  async function load(before?: number) {
    const id = ++request.current;
    setStatus('loading');
    try {
      const log = await contextLog(session, read, before);
      if (request.current === id) { setPage(log); setStatus(''); }
    } catch {
      if (request.current === id) { setPage(undefined); setStatus('failed'); }
    }
  }
  return <details className="context-log max-h-56 overflow-auto text-xs text-[var(--cortx-text-secondary)]"
    onToggle={event => {
      if (event.currentTarget.open) void load();
      else { request.current++; setPage(undefined); }
    }}>
    <summary className="w-fit cursor-pointer py-1 text-[var(--cortx-text-tertiary)]" title={t('context.reductions')}>{t('context.history')}</summary>
    <button type="button" className="mr-3 underline" onClick={() => void load()}>{t('context.latest')}</button>
    {page?.before && <button type="button" className="underline" onClick={() => void load(page.before)}>{t('context.older')}</button>}
    <p role="status">{status ? t(`context.${status}`) : page?.title}</p>
    {page?.rows.map(row => row.original !== undefined ?
      <details className="my-1" key={row.sequence}><summary className="cursor-pointer">{row.label}</summary>
        <pre className="whitespace-pre-wrap break-all">{row.original}</pre>
      </details> : <p key={row.sequence}>{row.label}</p>)}
    {page?.truncated && <p>{t('context.unavailable')}</p>}
  </details>;
}
