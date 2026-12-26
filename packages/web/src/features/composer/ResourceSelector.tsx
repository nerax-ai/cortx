import { useTranslation, useLocale, formatNumber } from '../../locales/locale';
import { useEffect, useRef, useState } from 'react';
import { Popover } from '@base-ui-components/react/popover';
import type { WebAgentInfo, WebAgentPluginInfo } from '@cortx-ai/client';
import { CapabilitiesIcon } from '../../components/Icons';
import { surface } from '../../design';

export function ResourceSelector({ agents, plugins, selectedAgentPluginIds, disabled, onSelectAgent, onAgentPluginSelectionChange }: {
  agents: WebAgentInfo[];
  plugins: WebAgentPluginInfo[];
  selectedAgentPluginIds: string[];
  disabled?: boolean;
  onSelectAgent?: (agent: WebAgentInfo) => void;
  onAgentPluginSelectionChange?: (ids: string[]) => void | Promise<void>;
}) {
  const t = useTranslation();
  const { locale } = useLocale();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function togglePlugin(id: string) {
    if (pending.current || !onAgentPluginSelectionChange) return;
    pending.current = true;
    setBusy(true); setError(null);
    const next = selectedAgentPluginIds.includes(id)
      ? selectedAgentPluginIds.filter(value => value !== id) : [...selectedAgentPluginIds, id];
    try { await onAgentPluginSelectionChange(next); }
    catch (reason) { if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  }

  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger aria-label={t('dialogs.composer.ResourceSelector.open.agent.resources')} title={t('dialogs.composer.ResourceSelector.resources.agents.and.plugins')} disabled={disabled}
      className={`flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-[var(--cortx-text-tertiary)] transition hover:bg-[var(--cortx-surface-soft)] hover:text-[var(--cortx-text-primary)] disabled:cursor-not-allowed disabled:text-[var(--cortx-text-faint)] ${surface.focus}`}>
      <CapabilitiesIcon className="h-4 w-4" />
      {selectedAgentPluginIds.length > 0 && <span className="font-medium text-[var(--cortx-text-secondary)]">{formatNumber(locale, selectedAgentPluginIds.length)}</span>}
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner side="top" align="start" sideOffset={8} collisionPadding={12} className="z-[100]">
      <Popover.Popup aria-label={t('dialogs.composer.ResourceSelector.agent.resources')} className="w-[360px] max-w-[calc(100vw-24px)] max-h-[70vh] overflow-y-auto rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-1.5 text-sm text-[var(--cortx-text-secondary)] shadow-[var(--cortx-shadow-modal)]">
        <Popover.Title className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-[var(--cortx-text-faint)]">{t('dialogs.composer.ResourceSelector.agents.select.then.enter.a.task')}</Popover.Title>
        <div className="max-h-56 overflow-y-auto">
          {agents.length === 0 && <p className={emptyClass}>{t('dialogs.composer.ResourceSelector.no.installed.agents.available')}</p>}
          {agents.map(agent => <button key={`${agent.plugin}/${agent.id}`} type="button" title={`${agent.plugin}/${agent.id}`}
            disabled={!onSelectAgent || busy} onClick={() => { onSelectAgent?.(agent); setOpen(false); }} className={itemClass}>
            <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-md bg-[var(--cortx-surface-hover)] text-[10px] font-semibold">A</span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2"><span className="truncate font-medium">{agent.name}</span><span className="text-[10px] text-[var(--cortx-text-faint)]">{agent.model ?? t('dialogs.composer.ResourceSelector.host.model')}</span></span>
              <span className="block truncate font-mono text-[10px] text-[var(--cortx-text-faint)]">{agent.plugin}/{agent.id}</span>
              <span className="mt-1 block max-h-8 overflow-hidden text-[11px] text-[var(--cortx-text-tertiary)]">{agent.description}</span>
            </span>
          </button>)}
        </div>
        <div className="mt-1 border-t border-[var(--cortx-border)] pt-1">
          <h3 className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-[var(--cortx-text-faint)]">{t('dialogs.composer.ResourceSelector.agent.plugins')}</h3>
          {plugins.length === 0 && <p className={emptyClass}>{t('dialogs.composer.ResourceSelector.no.installed.agent.plugins')}</p>}
          <div className="max-h-40 overflow-y-auto">{plugins.map(plugin => {
            const selected = selectedAgentPluginIds.includes(plugin.id);
            return <button key={plugin.id} type="button" aria-pressed={selected} title={plugin.fingerprint ?? plugin.id}
              disabled={busy || !onAgentPluginSelectionChange || ((plugin.status === 'unavailable' || plugin.enabled === false) && !selected)}
              onClick={() => void togglePlugin(plugin.id)} className={itemClass}>
              <span aria-hidden="true" className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded border text-[10px] ${selected ? 'cortx-selected border-[var(--cortx-selection-border)]' : 'border-[var(--cortx-border-strong)] text-transparent'}`}>✓</span>
              <span className="min-w-0 flex-1"><span className="flex items-center justify-between gap-2"><span className="truncate font-medium">{plugin.name ?? plugin.id}</span><span className="text-[10px] text-[var(--cortx-text-faint)]">{plugin.status === 'unavailable' ? t('dialogs.composer.ResourceSelector.unavailable') : t('dialogs.resource.count', { count: formatNumber(locale, plugin.resources.length) })}</span></span>
                <span className="block truncate font-mono text-[10px] text-[var(--cortx-text-faint)]">{plugin.id}</span></span>
            </button>;
          })}</div>
        </div>
        {busy && <p role="status" className="px-2 py-1 text-xs">{t('dialogs.composer.ResourceSelector.saving.resource.selection')}</p>}
        {error && <p role="alert" className="px-2 py-1 text-xs text-[var(--cortx-status-danger)]">{error}</p>}
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>;
}

const itemClass = `flex w-full items-start gap-3 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-[var(--cortx-surface-soft)] disabled:cursor-wait disabled:opacity-50 ${surface.focus}`;
const emptyClass = 'rounded-lg border border-dashed border-[var(--cortx-border)] px-2.5 py-3 text-xs text-[var(--cortx-text-faint)]';
