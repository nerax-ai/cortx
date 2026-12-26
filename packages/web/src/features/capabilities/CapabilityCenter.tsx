import { useTranslation } from '../../locales/locale';
import type { AdminController } from '@cortx-ai/client';
import {
  ADMIN_CAPABILITY_KINDS,
  type PortableAdminCommandAction,
  type PortableAdminInventory,
  type PortableAdminInventoryItem,
  type PortableAdminCapabilityKind,
} from '@cortx-ai/sdk/admin';
import type { PortableJsonValue } from '@cortx-ai/sdk/envelopes';
import { useEffect, useRef, useState } from 'react';
import { ChevronIcon, RefreshIcon } from '../../components/Icons';
import { ProviderOnboarding } from './ProviderOnboarding';
import { assertAdminActionSucceeded } from './admin-action-result';

export function CapabilityCenter({ controller, inventory, agentPluginManager }: { controller: AdminController; inventory: PortableAdminInventory; agentPluginManager?: React.ReactNode }) {
  const t = useTranslation();
  const [filter, setFilter] = useState<PortableAdminCapabilityKind | 'all'>('all');
  const [source, setSource] = useState('');
  const [kind, setKind] = useState<EditableCapabilityKind>('mcp');
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [configuration, setConfiguration] = useState('{}');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [panel, setPanel] = useState<'provider' | 'resources' | 'connection' | 'extension' | null>(null);
  const [query, setQuery] = useState('');
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const search = query.trim().toLowerCase();
  const items = inventory.items.filter(item => (filter === 'all' || item.kind === filter)
    && (!search || [item.name, item.id, labelKind(item.kind, t)].some(value => value.toLowerCase().includes(search))));

  function clearFilters() {
    setQuery('');
    setFilter('all');
  }

  async function run(key: string, action: PortableAdminCommandAction, input: Record<string, PortableJsonValue>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(key);
    setError(null);
    try {
      assertAdminActionSucceeded(await controller.execute(action, input));
      if (mounted.current && (action === 'capability.upsert' || key === 'plugin:install')) clearFilters();
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  return (
    <section aria-label={t('dialogs.capabilities.CapabilityCenter.capabilities')} className="capability-center">
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
        {([
          ['provider', panel === 'provider' ? t('dialogs.capabilities.CapabilityCenter.close.provider.form') : t('dialogs.capabilities.CapabilityCenter.add.provider')],
          ['resources', t('dialogs.capabilities.CapabilityCenter.agent.plugins')],
          ['connection', t('dialogs.capabilities.CapabilityCenter.mcp.connector')],
          ['extension', t('dialogs.capabilities.CapabilityCenter.add.extension')],
        ] as const).map(([key, label]) => key === 'resources' && !agentPluginManager ? null : (
          <button key={key} type="button" disabled={busy !== null} aria-expanded={panel === key}
            onClick={() => { setPanel(panel === key ? null : key); setError(null); }}
            className={key === 'provider' ? primaryButton : secondaryButton}>{label}</button>
        ))}
      </div>
      <div hidden={panel !== 'resources'} className="mt-4">{agentPluginManager}</div>
      {panel === 'provider' && <div className="mt-4"><ProviderOnboarding controller={controller} firstRun={false} onConfigured={() => { setPanel(null); clearFilters(); }} onBusyChange={value => {
        if (!mounted.current) return;
        pending.current = value;
        setBusy(value ? 'provider:add' : null);
      }} /></div>}
      <div hidden={panel !== 'connection'} className="mt-4">
        <form onSubmit={(event) => {
          event.preventDefault();
          let parsed: Record<string, PortableJsonValue>;
          try {
            const value = JSON.parse(configuration) as unknown;
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('dialogs.capabilities.CapabilityCenter.configuration.must.be.a.json.object'));
            parsed = value as Record<string, PortableJsonValue>;
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
            return;
          }
          void run(`create:${kind}:${id}`, 'capability.upsert', { kind, id: id.trim(), name: name.trim() || id.trim(), source: 'user', enabled: true, configuration: parsed });
        }} className="rounded-lg bg-[var(--cortx-surface-soft)] p-3">
          <h3 className="text-sm font-medium text-[var(--cortx-text-primary)]">{t('dialogs.capabilities.CapabilityCenter.add.or.update.a.capability')}</h3>
          <p className="mt-1 text-[11px] text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.CapabilityCenter.enter.an.id.and.a.json.configuration.for.the.connection')}</p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <select aria-label={t('dialogs.capabilities.CapabilityCenter.capability.kind')} value={kind} onChange={(event) => setKind(event.target.value as EditableCapabilityKind)} className={inputClass}>
              {EDITABLE_KINDS.map((value) => <option key={value} value={value}>{labelKind(value, t)}</option>)}
            </select>
            <input required aria-label={t('dialogs.capabilities.CapabilityCenter.capability.id')} placeholder={t('dialogs.capabilities.CapabilityCenter.capability.id')} value={id} onChange={(event) => setId(event.target.value)} className={inputClass} />
            <input aria-label={t('dialogs.capabilities.CapabilityCenter.capability.name')} placeholder={t('dialogs.capabilities.CapabilityCenter.display.name')} value={name} onChange={(event) => setName(event.target.value)} className={`${inputClass} sm:col-span-2`} />
            <textarea aria-label={t('dialogs.capabilities.CapabilityCenter.capability.configuration')} value={configuration} onChange={(event) => setConfiguration(event.target.value)} rows={5} className={`${inputClass} sm:col-span-2 py-2 font-mono text-xs`} />
          </div>
          <button disabled={busy !== null || !id.trim()} type="submit" className={`${primaryButton} mt-3`}>{t('dialogs.capabilities.CapabilityCenter.validate.and.save')}</button>
        </form>
      </div>
      <div hidden={panel !== 'extension'} className="mt-4">
        <form onSubmit={(event) => {
          event.preventDefault();
          void run('plugin:install', 'plugin.lifecycle', { pluginAction: { type: 'plugin.install', source: source.trim(), enabled: true } });
        }} className="rounded-lg bg-[var(--cortx-surface-soft)] p-3">
          <h3 className="text-sm font-medium text-[var(--cortx-text-primary)]">{t('dialogs.capabilities.CapabilityCenter.install.an.extension')}</h3>
          <p className="mt-1 text-[11px] text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.CapabilityCenter.extensions.add.host.code.not.agent.resources.installation.does.not.grant.execution.permiss')}</p>
          <input required aria-label={t('dialogs.capabilities.CapabilityCenter.extension.source')} placeholder={t('dialogs.capabilities.CapabilityCenter.authorized.source.path.or.catalog.reference')} value={source} onChange={(event) => setSource(event.target.value)} className={`${inputClass} mt-3`} />
          <button disabled={busy !== null || !source.trim()} type="submit" className={`${primaryButton} mt-3`}>{t('dialogs.capabilities.CapabilityCenter.install.extension')}</button>
        </form>
      </div>
      <div className="capability-filters">
        <input type="search" aria-label={t('dialogs.capabilities.CapabilityCenter.search.capabilities')} placeholder={t('dialogs.capabilities.CapabilityCenter.search.by.name.or.id')} value={query}
          onChange={event => setQuery(event.target.value)} className={inputClass} />
        <select aria-label={t('dialogs.capabilities.CapabilityCenter.filter.by.type')} value={filter} onChange={event => setFilter(event.target.value as typeof filter)} className={inputClass}>
          <option value="all">{t('dialogs.capabilities.CapabilityCenter.all.types')}</option>
          {ADMIN_CAPABILITY_KINDS.map(value => <option key={value} value={value}>{labelKind(value, t)}</option>)}
        </select>
        <button type="button" aria-label={t('dialogs.capabilities.CapabilityCenter.refresh.health')} title={t('dialogs.capabilities.CapabilityCenter.refresh.health')} disabled={busy !== null}
          onClick={() => { setError(null); void controller.refresh().catch(reason => { if (mounted.current) setError(String(reason)); }); }}
          className={secondaryButton}><RefreshIcon className="h-4 w-4" /></button>
      </div>
      {error && <p role="alert" className="mt-3 rounded-lg bg-[var(--cortx-status-danger-soft)] px-3 py-2 text-xs text-[var(--cortx-status-danger)]">{error} · {t('dialogs.capability.recovery')}</p>}
      <div className="capability-list">
        {items.map((item) => <CapabilityCard key={`${item.kind}:${item.id}`} item={item} busy={busy} run={run} />)}
        {items.length === 0 && <p className="rounded-lg border border-dashed border-[var(--cortx-border-strong)] p-5 text-sm text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.CapabilityCenter.no.matching.capabilities')}
          {(filter !== 'all' || query) && <button type="button" onClick={clearFilters} className="ml-2 underline">{t('dialogs.capabilities.CapabilityCenter.clear.filters')}</button>}</p>}
      </div>
    </section>
  );
}

type CardProps = {
  item: PortableAdminInventoryItem;
  busy: string | null;
  run: (key: string, action: PortableAdminCommandAction, input: Record<string, PortableJsonValue>) => Promise<void>;
};

function CapabilityCard(props: CardProps) {
  const t = useTranslation();
  const { item } = props;
  return (
    <article aria-label={`${item.kind} ${item.name}`}>
      <details className="capability-row">
        <summary>
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium" title={item.name}>{item.name}</span>
            {item.name !== item.id && <span className="block truncate font-mono text-xs text-[var(--cortx-text-tertiary)]" title={item.id}>{item.id}</span>}
          </span>
          <span className="capability-kind">{labelKind(item.kind, t)}</span>
          <span className={`justify-self-start rounded px-2 py-1 text-xs ${healthClass(item.health.status)}`}>{item.health.status}</span>
          <ChevronIcon className="h-4 w-4" />
          {item.health.message && <span className="col-span-full text-xs text-[var(--cortx-text-secondary)]">{item.health.message}</span>}
          {item.validation.issues.map((issue, index) => <span className="col-span-full text-xs text-[var(--cortx-status-attention)]" key={index}>{issue.message}</span>)}
          {item.authority?.expansionRequiresApproval && <span className="col-span-full text-xs text-[var(--cortx-status-attention)]">{t('dialogs.capabilities.CapabilityCenter.expanded.access.requires.approval')}</span>}
        </summary>
        <CapabilityDetails key={item.revision} {...props} />
      </details>
    </article>
  );
}

function CapabilityDetails({ item, busy, run }: CardProps) {
  const t = useTranslation();
  const key = `${item.kind}:${item.id}`;
  const [credential, setCredential] = useState('');
  const [endpoint, setEndpoint] = useState(String(item.effectiveConfiguration.baseURL ?? item.effectiveConfiguration.destination ?? ''));
  const [streaming, setStreaming] = useState(item.effectiveConfiguration.streaming !== false);
  const [confirmedSecretReuse, setConfirmedSecretReuse] = useState(false);
  const destinationChanged = endpoint.trim() !== String(item.secret?.destination ?? item.effectiveConfiguration.baseURL ?? '');
  const pluginAction = (type: string) => run(`${key}:${type}`, 'plugin.lifecycle', { pluginAction: { type, pluginId: item.id, expectedRevision: item.revision } });
  const authoritative = item.effectiveConfiguration.management === 'authoritative-catalog';
  const mutableCapability = !authoritative && item.kind !== 'model' && item.kind !== 'server-profile';
  return (
    <div className="capability-details">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <code className="break-all text-xs">{item.id} · rev {item.revision}</code>
        {item.kind !== 'plugin' && mutableCapability && <button type="button" disabled={busy !== null} onClick={() => void run(`${key}:toggle`, item.enabled ? 'capability.disable' : 'capability.enable', { kind: item.kind, id: item.id })} className={secondaryButton}>
          {item.enabled ? t('dialogs.capabilities.CapabilityCenter.disable') : t('dialogs.capabilities.CapabilityCenter.enable')}
        </button>}
      </div>
      {authoritative && <p className="mt-2 text-xs text-[var(--cortx-text-tertiary)]">{t('dialogs.capabilities.CapabilityCenter.managed.by.authoritative.server.catalog.read.only.here')}</p>}
      <dl className="mt-3 grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <Fact label={t('dialogs.capabilities.CapabilityCenter.source')} value={item.source} />
        <Fact label={t('dialogs.capabilities.CapabilityCenter.effective.scope')} value={scopeLabel(item.scope)} />
        {item.integrity && <><Fact label={t('dialogs.capabilities.CapabilityCenter.integrity')} value={item.integrity.pinned ? item.integrity.digest ?? t('dialogs.cap.digest') : t('dialogs.cap.notPinned')} /><Fact label={t('dialogs.capabilities.CapabilityCenter.execution')} value={item.integrity.execution} /></>}
        {item.authority && <><Fact label={t('dialogs.capabilities.CapabilityCenter.effective.authority')} value={item.authority.effective.join(', ') || t('dialogs.cap.none')} /><Fact label={t('dialogs.capabilities.CapabilityCenter.expansion')} value={item.authority.expansionRequiresApproval ? t('dialogs.cap.approval') : t('dialogs.cap.bounded')} /></>}
        {item.secret && <><Fact label={t('dialogs.capabilities.CapabilityCenter.credential')} value={item.secret.configured ? t('dialogs.cap.configured', { version: item.secret.version ?? '?' }) : t('dialogs.cap.notConfigured')} /><Fact label={t('dialogs.capabilities.CapabilityCenter.bound.destination')} value={item.secret.destination ?? t('dialogs.cap.none')} /></>}
        {(item.kind === 'mcp' || item.kind === 'connector') && <><Fact label={t('dialogs.capabilities.CapabilityCenter.destination.egress')} value={String(item.effectiveConfiguration.destination ?? t('dialogs.cap.notConfigured'))} /><Fact label={t('dialogs.capabilities.CapabilityCenter.unattended')} value={item.effectiveConfiguration.unattendedEligible === true ? t('dialogs.cap.eligible') : t('dialogs.cap.human')} /></>}
      </dl>
      {Object.keys(item.effectiveConfiguration).length > 0 && <details className="mt-3"><summary className="cursor-pointer text-xs font-medium text-[var(--cortx-text-secondary)]">{t('dialogs.capabilities.CapabilityCenter.effective.configuration')}</summary><pre className="mt-2 max-h-32 overflow-auto rounded cortx-terminal-surface p-2 text-[10px] text-[var(--cortx-terminal-text)]">{JSON.stringify(item.effectiveConfiguration, null, 2)}</pre></details>}
      {item.kind === 'provider' && <fieldset disabled={busy !== null} className="mt-3 space-y-2 border-t border-[var(--cortx-border-subtle)] pt-3">
        <input aria-label={t('dialogs.cap.endpoint', { name: item.name })} value={endpoint} onChange={(event) => { setEndpoint(event.target.value); setConfirmedSecretReuse(false); }} className={inputClass} />
        {destinationChanged && <label className="block rounded-md border border-[var(--cortx-status-attention)] p-2 text-xs text-[var(--cortx-text-secondary)]">
          <span className="mb-2 block break-all">{t('dialogs.cap.destinationWarning', { destination: endpoint.trim() || t('dialogs.cap.emptyDestination'), previous: item.secret?.destination ?? t('dialogs.cap.unbound') })}</span>
          <input type="checkbox" aria-label={t('dialogs.capabilities.CapabilityCenter.reuse.the.saved.credential.at.this.new.destination')} checked={confirmedSecretReuse} onChange={event => setConfirmedSecretReuse(event.target.checked)} /> {t('dialogs.capabilities.CapabilityCenter.reuse.the.saved.credential.at.this.new.destination')}
        </label>}
        <label className="flex items-center gap-2 rounded-md border border-[var(--cortx-border)] px-2.5 py-2 text-xs text-[var(--cortx-text-secondary)]">
          <input type="checkbox" checked={streaming} onChange={(event) => setStreaming(event.target.checked)} />
          {t('dialogs.capabilities.CapabilityCenter.use.native.streaming')}
        </label>
        <input aria-label={t('dialogs.cap.newCredential', { name: item.name })} type="password" autoComplete="new-password" placeholder={t('dialogs.capabilities.CapabilityCenter.new.credential.for.rotation')} value={credential} onChange={(event) => setCredential(event.target.value)} className={inputClass} />
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void run(`${key}:validate`, 'provider.validate', { id: item.id })} className={secondaryButton}>{t('dialogs.capabilities.CapabilityCenter.validate.connection')}</button>
          <button type="button" disabled={!credential.trim()} onClick={() => void run(`${key}:rotate`, 'provider.secret.rotate', { id: item.id, credential }).then(() => setCredential(''))} className={secondaryButton}>{t('dialogs.capabilities.CapabilityCenter.rotate.credential')}</button>
          <button type="button" disabled={destinationChanged && !confirmedSecretReuse} onClick={() => void run(`${key}:configuration`, 'provider.configure', {
            id: item.id,
            name: item.name,
            use: item.effectiveConfiguration.use!,
            baseURL: endpoint,
            ...(typeof item.effectiveConfiguration.proxy === 'string' ? { proxy: item.effectiveConfiguration.proxy } : {}),
            streaming,
            confirmedSecretReuse: destinationChanged && confirmedSecretReuse,
          })} className={secondaryButton}>{t('dialogs.capabilities.CapabilityCenter.save.provider.settings')}</button>
          <button type="button" onClick={() => void run(`${key}:revoke`, 'provider.secret.revoke', { id: item.id })} className={dangerButton}>{t('dialogs.capabilities.CapabilityCenter.revoke.credential')}</button>
        </div>
      </fieldset>}
      {item.kind === 'plugin' && <div className="mt-3 flex flex-wrap gap-2 border-t border-[var(--cortx-border-subtle)] pt-3">
        <button type="button" disabled={busy !== null} onClick={() => void pluginAction('plugin.refresh')} className={secondaryButton}>{t('dialogs.capabilities.CapabilityCenter.update.refresh')}</button>
        <button type="button" disabled={busy !== null} onClick={() => void pluginAction(item.enabled ? 'plugin.disable' : 'plugin.enable')} className={secondaryButton}>{item.enabled ? t('dialogs.capabilities.CapabilityCenter.disable.generation') : t('dialogs.capabilities.CapabilityCenter.enable.generation')}</button>
        <button type="button" disabled={busy !== null} onClick={() => void pluginAction('plugin.uninstall')} className={dangerButton}>{t('dialogs.capabilities.CapabilityCenter.uninstall')}</button>
      </div>}
      {item.kind !== 'plugin' && mutableCapability && <div className="mt-3 border-t border-[var(--cortx-border-subtle)] pt-3"><button type="button" disabled={busy !== null} onClick={() => void run(`${key}:delete`, 'capability.delete', { kind: item.kind, id: item.id })} className={dangerButton}>{t('dialogs.capabilities.CapabilityCenter.delete.and.clean.up')}</button></div>}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div className="min-w-0"><dt className="text-[var(--cortx-text-faint)]">{label}</dt><dd className="mt-0.5 break-words text-[var(--cortx-text-secondary)]">{value}</dd></div>;
}

function scopeLabel(scope: PortableAdminInventoryItem['scope']) {
  if (scope.type === 'global') return 'global';
  if (scope.type === 'project') return `project:${scope.projectId}`;
  return `session:${scope.sessionId}`;
}

function healthClass(status: PortableAdminInventoryItem['health']['status']) {
  if (status === 'healthy') return 'bg-[var(--cortx-status-success-soft)] text-[var(--cortx-status-success)]';
  if (status === 'unhealthy') return 'bg-[var(--cortx-status-danger-soft)] text-[var(--cortx-status-danger)]';
  if (status === 'degraded') return 'bg-[var(--cortx-status-attention-soft)] text-[var(--cortx-status-attention)]';
  return 'bg-[var(--cortx-surface-hover)] text-[var(--cortx-text-tertiary)]';
}

function labelKind(kind: PortableAdminCapabilityKind, t: ReturnType<typeof useTranslation>) {
  return ({
    provider: t('dialogs.kind.providers'), model: t('dialogs.kind.models'), permission: t('dialogs.kind.permissions'), plugin: t('dialogs.kind.extensions'), skill: t('dialogs.kind.skills'),
    'agent-plugin': t('dialogs.capabilities.CapabilityCenter.agent.plugins'), agent: t('dialogs.kind.agents'), command: t('dialogs.kind.commands'), hook: t('dialogs.kind.hooks'), 'agent-preset': t('dialogs.kind.presets'), mcp: 'MCP',
    connector: t('dialogs.kind.connectors'), 'server-profile': t('dialogs.kind.profiles'),
  } satisfies Record<PortableAdminCapabilityKind, string>)[kind];
}

const EDITABLE_KINDS = ['mcp', 'connector'] as const;
type EditableCapabilityKind = (typeof EDITABLE_KINDS)[number];
const inputClass = 'min-h-9 w-full rounded-md border border-[var(--cortx-border-strong)] bg-[var(--cortx-surface-panel)] px-2 text-xs text-[var(--cortx-text-primary)] outline-none focus:border-[var(--cortx-border-strong)]';
const primaryButton = 'min-h-9 rounded-md cortx-action-primary px-3 text-xs font-medium disabled:opacity-40';
const secondaryButton = 'min-h-9 rounded-md border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] px-2.5 text-xs font-medium text-[var(--cortx-text-secondary)] disabled:opacity-40';
const dangerButton = 'min-h-9 rounded-md border border-[var(--cortx-status-danger-border)] bg-[var(--cortx-surface-panel)] px-2.5 text-xs font-medium text-[var(--cortx-status-danger)] disabled:opacity-40';
