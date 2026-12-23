import { useTranslation } from '../locales/locale';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SidebarIcon } from '../components/Icons';
import { resolveResponsiveLayout, topTransientLayer } from './responsive';

interface ResponsiveWorkbenchFrameProps {
  rail: ReactNode;
  header: ReactNode;
  conversation: ReactNode;
  sidePane: ReactNode;
  railOpen: boolean;
  sidePaneOpen: boolean;
  onRailOpenChange(open: boolean): void;
  onSidePaneOpenChange(open: boolean): void;
  initialWidth?: number;
}

export function ResponsiveWorkbenchFrame({
  rail,
  header,
  conversation,
  sidePane,
  railOpen,
  sidePaneOpen,
  onRailOpenChange,
  onSidePaneOpenChange,
  initialWidth,
}: ResponsiveWorkbenchFrameProps) {
  const t = useTranslation();
  const [width, setWidth] = useState(() => initialWidth ?? (typeof window === 'undefined' ? 1440 : window.innerWidth));
  const railRef = useRef<HTMLElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  const railTriggerRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const paneOpener = useRef<HTMLElement | null>(null);
  const previousRailOpen = useRef(railOpen);
  const previousPaneOpen = useRef(sidePaneOpen);
  const layout = resolveResponsiveLayout(width, sidePaneOpen);
  const topLayer = topTransientLayer(layout, railOpen, sidePaneOpen);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const railCollapseRef = useRef<HTMLButtonElement>(null);
  const railVisible = layout.navigationRailDocked ? !railCollapsed : railOpen;
  const paneVisible = layout.sidePaneDocked || sidePaneOpen;

  useEffect(() => {
    if (initialWidth !== undefined) return undefined;
    const update = () => setWidth(window.innerWidth);
    window.addEventListener('resize', update, { passive: true });
    return () => window.removeEventListener('resize', update);
  }, [initialWidth]);

  useEffect(() => {
    if (!layout.navigationRailDocked && !layout.sidePaneDocked && railOpen && sidePaneOpen) onRailOpenChange(false);
  }, [layout.sidePaneDocked, layout.navigationRailDocked, onRailOpenChange, railOpen, sidePaneOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape' || !topLayer) return;
      event.preventDefault();
      if (topLayer === 'side-pane') onSidePaneOpenChange(false);
      else onRailOpenChange(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onRailOpenChange, onSidePaneOpenChange, topLayer]);

  useEffect(() => {
    if (!previousRailOpen.current && railOpen && !layout.navigationRailDocked) focusFirst(railRef.current);
    if (previousRailOpen.current && !railOpen && !layout.navigationRailDocked) railTriggerRef.current?.focus();
    if (!previousPaneOpen.current && sidePaneOpen && !layout.sidePaneDocked) focusFirst(paneRef.current);
    if (previousPaneOpen.current && !sidePaneOpen && !layout.sidePaneDocked) {
      const opener = paneOpener.current?.isConnected
        ? paneOpener.current
        : mainRef.current?.querySelector<HTMLElement>('.work-actions button:last-child');
      opener?.focus();
    }
    previousRailOpen.current = railOpen;
    previousPaneOpen.current = sidePaneOpen;
  }, [layout.sidePaneDocked, layout.navigationRailDocked, railOpen, sidePaneOpen]);

  function toggleDockedRail() {
    setRailCollapsed(!railCollapsed);
    requestAnimationFrame(() => (railCollapsed ? railCollapseRef : railTriggerRef).current?.focus());
  }

  function closeTopLayer() {
    if (topLayer === 'side-pane') onSidePaneOpenChange(false);
    if (topLayer === 'navigation-rail') onRailOpenChange(false);
  }

  return (
    <div className="relative flex h-full min-h-0 max-w-full overflow-hidden bg-[var(--cortx-surface-main)] text-[var(--cortx-text)]" data-layout-mode={layout.mode}>
      {topLayer && <button type="button" aria-label={t('frame.overlay')} className="fixed inset-0 z-30 bg-[var(--cortx-overlay-medium)] backdrop-blur-[1px]" onClick={closeTopLayer} />}

      <aside
        style={layout.navigationRailDocked && railCollapsed ? { display: 'none' } : undefined}
        ref={railRef}
        aria-label={t('frame.projects')}
        aria-hidden={!railVisible}
        {...(!railVisible ? { inert: true } : {})}
        className={`${layout.navigationRailDocked ? 'relative z-10 w-[256px] shrink-0' : `fixed inset-y-0 left-0 z-40 shadow-2xl ${layout.mode === 'single-pane' ? 'w-full' : 'w-[min(88vw,320px)]'}`} flex min-h-0 flex-col border-r border-[var(--cortx-border)] bg-[var(--cortx-surface-rail)] transition-transform duration-150 ease-out ${railVisible ? 'translate-x-0' : '-translate-x-full invisible pointer-events-none'}`}
      >
        {layout.navigationRailDocked && <button ref={railCollapseRef} type="button" aria-label={t('frame.collapse')} title={t('frame.collapse')}
          onClick={toggleDockedRail}
          className="absolute right-3 top-3 grid h-9 w-9 place-items-center rounded-lg text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-hover)]">
          <SidebarIcon className="h-4 w-4" />
        </button>}
        {!layout.navigationRailDocked && <button type="button" aria-label={t('frame.closeProjects')} onClick={() => onRailOpenChange(false)} className="cortx-compact-target min-h-9 shrink-0 self-end rounded-lg px-3 text-xs text-[var(--cortx-text-muted)] hover:bg-[var(--cortx-surface-hover)]">{t('frame.close')}</button>}
        <div className="min-h-0 flex-1">{rail}</div>
      </aside>

      <main ref={mainRef} inert={topLayer ? true : undefined} onClickCapture={event => {
        const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.work-actions button');
        if (button && event.currentTarget.contains(button)) paneOpener.current = button;
      }} aria-label={t('frame.conversation')} className="relative flex min-w-0 flex-1 flex-col bg-[var(--cortx-surface-main)]" style={{ minWidth: layout.conversationMinimum || undefined }}>
        {(!layout.navigationRailDocked || railCollapsed) && <button ref={railTriggerRef} type="button" aria-label={t('frame.openProjects')} aria-expanded={railVisible} onClick={() => layout.navigationRailDocked ? toggleDockedRail() : onRailOpenChange(true)} className="cortx-compact-target absolute left-2 top-3 z-20 grid h-9 w-9 place-items-center rounded-lg text-[var(--cortx-text-muted)] hover:bg-[var(--cortx-surface-hover)] hover:text-[var(--cortx-text)]"><SidebarIcon className="h-[18px] w-[18px]" /></button>}
        <div className={!layout.navigationRailDocked || railCollapsed ? 'pl-12' : ''}>{header}</div>
        {conversation}
      </main>

      <aside
        ref={paneRef}
        aria-label={t('frame.details')}
        aria-hidden={!paneVisible}
        {...(!paneVisible ? { inert: true } : {})}
        className={`${layout.sidePaneDocked ? `relative z-10 shrink-0 ${layout.mode === 'wide' ? 'w-[min(33vw,560px)]' : 'w-[clamp(340px,30vw,440px)]'}` : `fixed inset-y-0 right-0 z-40 shadow-2xl ${layout.mode === 'single-pane' ? 'w-full' : 'w-[min(90vw,420px)]'}`} border-l border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] transition-transform duration-150 ease-out ${paneVisible ? 'translate-x-0 visible' : 'translate-x-full invisible pointer-events-none'}`}
      >
        {paneVisible ? sidePane : null}
      </aside>
    </div>
  );
}

function focusFirst(container: HTMLElement | null): void {
  requestAnimationFrame(() => {
    container?.querySelector<HTMLElement>('[autofocus], button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')?.focus();
  });
}
