import { useTranslation } from '../../locales/locale';
import type { AdminController } from '@cortx-ai/client';
import type { PortableJsonValue } from '@cortx-ai/sdk/envelopes';
import { useEffect, useRef, useState } from 'react';
import { assertAdminActionSucceeded } from './admin-action-result';

export interface ProviderOnboardingProps {
  controller: AdminController;
  onConfigured?: () => void;
  firstRun?: boolean;
  onBusyChange?: (busy: boolean) => void;
}

export async function submitProviderOnboarding(input: {
  controller: AdminController;
  configuration: Record<string, PortableJsonValue>;
  clearCredential: () => void;
  onConfigured?: () => void;
}): Promise<void> {
  try {
    const result = await input.controller.execute('provider.configure', input.configuration);
    assertAdminActionSucceeded(result);
    input.onConfigured?.();
  } finally {
    input.clearCredential();
  }
}

export function ProviderOnboarding({ controller, onConfigured, firstRun = true, onBusyChange }: ProviderOnboardingProps) {
  const t = useTranslation();
  const [id, setId] = useState('openai-primary');
  const [name, setName] = useState('OpenAI');
  const [use, setUse] = useState('@synax-ai/provider-openai-responses/openai-responses');
  const [baseURL, setBaseURL] = useState('https://api.openai.com/v1');
  const [upstreamModel, setUpstreamModel] = useState('');
  const [credential, setCredential] = useState('');
  const [proxy, setProxy] = useState('');
  const [streaming, setStreaming] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  return (
    <section aria-labelledby="provider-onboarding-title" className="rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-5">
      <div className="max-w-2xl">
        <p className="text-[11px] font-medium uppercase tracking-[0.16em] text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.ProviderOnboarding.provider.setup')}</p>
        <h2 id="provider-onboarding-title" className="mt-1 text-xl font-semibold text-[var(--cortx-text-primary)]">{firstRun ? t('dialogs.capabilities.ProviderOnboarding.connect.your.first.provider') : t('dialogs.capabilities.ProviderOnboarding.connect.another.provider')}</h2>
        <p className="mt-2 text-sm text-[var(--cortx-text-tertiary)]">
          {t('dialogs.provider.intro')}
        </p>
      </div>
      <form
        className="mt-5 grid max-w-3xl gap-4 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (pending.current) return;
          pending.current = true;
          onBusyChange?.(true);
          setBusy(true);
          setError(null);
          void submitProviderOnboarding({
            controller,
            configuration: {
              id: id.trim(),
              name: name.trim(),
              use: use.trim(),
              baseURL: baseURL.trim(),
              upstreamModel: upstreamModel.trim(),
              credential,
              ...(proxy.trim() ? { proxy: proxy.trim() } : {}),
              streaming,
            },
            clearCredential: () => { if (mounted.current) setCredential(''); },
            onConfigured: () => { if (mounted.current) onConfigured?.(); },
          }).catch((reason) => {
            if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
          }).finally(() => { pending.current = false; onBusyChange?.(false); if (mounted.current) setBusy(false); });
        }}
      >
        <fieldset disabled={busy} className="contents">
        <Field label={t('dialogs.capabilities.ProviderOnboarding.provider.id')}><input required value={id} onChange={(event) => setId(event.target.value)} className={inputClass} /></Field>
        <Field label={t('dialogs.capabilities.ProviderOnboarding.display.name')}><input required value={name} onChange={(event) => setName(event.target.value)} className={inputClass} /></Field>
        <Field label={t('dialogs.capabilities.ProviderOnboarding.provider.package')} wide>
          <input required aria-label={t('dialogs.capabilities.ProviderOnboarding.provider.package')} value={use} onChange={(event) => setUse(event.target.value)} className={inputClass} />
          <span className="mt-1 block text-[11px] text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.ProviderOnboarding.canonical.package.contribution.reference.used.by.synax')}</span>
        </Field>
        <Field label={t('dialogs.capabilities.ProviderOnboarding.api.endpoint')} wide><input required type="url" value={baseURL} onChange={(event) => setBaseURL(event.target.value)} className={inputClass} /></Field>
        <Field label={t('dialogs.capabilities.ProviderOnboarding.upstream.model.id')} wide>
          <input required aria-label={t('dialogs.capabilities.ProviderOnboarding.upstream.model.id')} value={upstreamModel} onChange={(event) => setUpstreamModel(event.target.value)} className={inputClass} />
          <span className="mt-1 block text-[11px] text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.ProviderOnboarding.exact.model.id.accepted.by.this.endpoint.validation.sends.a.small.generation.request.and.m')}</span>
        </Field>
        <Field label={t('dialogs.capabilities.ProviderOnboarding.proxy.optional')} wide><input type="url" value={proxy} onChange={(event) => setProxy(event.target.value)} className={inputClass} /></Field>
        <label className="sm:col-span-2 flex items-start gap-2 rounded-lg border border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] px-3 py-2.5 text-xs text-[var(--cortx-text-secondary)]">
          <input type="checkbox" checked={streaming} onChange={(event) => setStreaming(event.target.checked)} className="mt-0.5" />
          <span><span className="block font-medium">{t('dialogs.capabilities.ProviderOnboarding.use.native.streaming')}</span><span className="mt-0.5 block text-[11px] text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.ProviderOnboarding.disable.for.anthropic.compatible.gateways.whose.sse.channel.stalls.cortx.will.still.receiv')}</span></span>
        </label>
        <Field label={t('dialogs.capabilities.ProviderOnboarding.credential')} wide>
          <input required aria-label={t('dialogs.capabilities.ProviderOnboarding.credential')} type="password" autoComplete="new-password" value={credential} onChange={(event) => setCredential(event.target.value)} className={inputClass} />
          <span className="mt-1 block text-[11px] text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.ProviderOnboarding.submitted.directly.to.the.server.it.is.not.stored.in.web.settings.events.search.export.or')}</span>
        </Field>
        {error && <p role="alert" className="sm:col-span-2 rounded-lg bg-[var(--cortx-status-danger-soft)] px-3 py-2 text-xs text-[var(--cortx-status-danger)]">{error} · {t('dialogs.provider.retry')}</p>}
        <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
          <button disabled={busy || !credential.trim() || !upstreamModel.trim()} type="submit" className="min-h-10 rounded-lg cortx-action-primary px-4 text-sm font-medium disabled:opacity-40">
            {busy ? t('dialogs.capabilities.ProviderOnboarding.validating') : t('dialogs.capabilities.ProviderOnboarding.validate.and.continue')}
          </button>
          <span className="text-xs text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.ProviderOnboarding.next.select.a.trusted.project.and.create.the.first.session')}</span>
        </div>
        </fieldset>
      </form>
    </section>
  );
}

function Field({ label, wide = false, children }: { label: string; wide?: boolean; children: React.ReactNode }) {
  return <label className={`text-xs font-medium text-[var(--cortx-text-secondary)] ${wide ? 'sm:col-span-2' : ''}`}><span className="mb-1 block">{label}</span>{children}</label>;
}

const inputClass = 'min-h-10 w-full rounded-lg border border-[var(--cortx-border-strong)] bg-[var(--cortx-surface-panel)] px-3 text-sm text-[var(--cortx-text-primary)] outline-none focus:border-[var(--cortx-border-strong)]';
