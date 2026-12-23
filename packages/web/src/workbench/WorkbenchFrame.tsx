import { useTranslation } from '../locales/locale';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { surface } from '../design';
import { PanelRightIcon, SidebarIcon } from '../components/Icons';
import { resolveWorkbenchLayout } from './layout';

interface WorkbenchFrameProps {
  rail: ReactNode;
  header: ReactNode;
  conversation: ReactNode;
  sidePane: ReactNode;
  railOpen: boolean;
  sidePaneOpen: boolean;
  onRailOpenChange(open: boolean): void;
  onSidePaneOpenChange(open: boolean): void;
}

export function WorkbenchFrame({
  rail,
  header,
  conversation,
  sidePane,
  railOpen,
  sidePaneOpen,
  onRailOpenChange,
  onSidePaneOpenChange,
}: WorkbenchFrameProps) {
  const t = useTranslation();
  const [width, setWidth] = useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth));
  const railTriggerRef = useRef<HTMLButtonElement>(null);
  const paneTriggerRef = useRef<HTMLButtonElement>(null);
  const previousRailOpen = useRef(railOpen);
  const previousPaneOpen = useRef(sidePaneOpen);
  const layout = resolveWorkbenchLayout(width, sidePaneOpen);

  useEffect(() => {
    const update = () => setWidth(window.innerWidth);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (sidePaneOpen && !layout.sidePaneDocked) {
        onSidePaneOpenChange(false);
        return;
      }
      if (railOpen && !layout.railDocked) onRailOpenChange(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [layout.railDocked, layout.sidePaneDocked, onRailOpenChange, onSidePaneOpenChange, railOpen, sidePaneOpen]);

  useEffect(() => {
    if (previousRailOpen.current && !railOpen) railTriggerRef.current?.focus();
    if (previousPaneOpen.current && !sidePaneOpen) paneTriggerRef.current?.focus();
    previousRailOpen.current = railOpen;
    previousPaneOpen.current = sidePaneOpen;
  }, [railOpen, sidePaneOpen]);

  const railVisible = layout.railDocked || railOpen;
  const paneVisible = layout.sidePaneDocked || sidePaneOpen;
  const overlayVisible = (railOpen && !layout.railDocked) || (sidePaneOpen && !layout.sidePaneDocked);

  return (
    <div
      className={`${surface.page} relative flex h-screen overflow-hidden bg-[var(--cortx-surface-main)]`}
      data-layout-mode={layout.mode}
    >
      {overlayVisible && (
        <button
          type="button"
          aria-label={t('frame.overlay')}
          className={`fixed inset-0 z-30 ${
            layout.mode === 'single-pane' ? 'bg-[var(--cortx-overlay-medium)] backdrop-blur-[2px]' : 'bg-[var(--cortx-overlay-subtle)]'
          }`}
          onClick={() => {
            onRailOpenChange(false);
            onSidePaneOpenChange(false);
          }}
        />
      )}

      <aside
        aria-label={t('frame.projects')}
        className={`${layout.railDocked ? 'relative z-10 w-[256px] shrink-0' : 'fixed inset-y-0 left-0 z-40 w-[min(88vw,320px)] shadow-2xl'} border-r border-[var(--cortx-border)] bg-[var(--cortx-surface-rail)] transition-transform duration-200 ease-out ${railVisible ? 'translate-x-0' : '-translate-x-full'}`}
      >
        {rail}
      </aside>

      <main
        aria-label={t('frame.conversation')}
        className="relative flex min-w-0 flex-1 flex-col bg-[var(--cortx-surface-main)]"
      >
        {!layout.railDocked && (
          <button
            ref={railTriggerRef}
            type="button"
            aria-label={t('frame.openProjects')}
            aria-expanded={railOpen}
            onClick={() => onRailOpenChange(true)}
            className={`absolute left-2 top-2 z-20 grid h-9 w-9 place-items-center rounded-lg text-[var(--cortx-text-tertiary)] transition hover:bg-[var(--cortx-surface-hover)] hover:text-[var(--cortx-text-primary)] ${surface.focus}`}
          >
            <SidebarIcon className="h-[18px] w-[18px]" />
          </button>
        )}
        {layout.mode === 'single-pane' && (
          <button
            ref={paneTriggerRef}
            type="button"
            aria-label={t('frame.openDetails')}
            aria-expanded={sidePaneOpen}
            onClick={() => onSidePaneOpenChange(true)}
            className={`absolute right-2 top-2 z-20 grid h-9 w-9 place-items-center rounded-lg text-[var(--cortx-text-tertiary)] transition hover:bg-[var(--cortx-surface-hover)] hover:text-[var(--cortx-text-primary)] ${surface.focus}`}
          >
            <PanelRightIcon className="h-[18px] w-[18px]" />
          </button>
        )}
        <div className={`${!layout.railDocked ? 'pl-12' : ''} ${!layout.sidePaneDocked ? 'pr-12' : ''}`}>{header}</div>
        {conversation}
      </main>

      <aside
        aria-label={t('frame.details')}
        aria-hidden={!paneVisible}
        className={`${layout.sidePaneDocked ? 'relative z-10 w-[320px] shrink-0' : `fixed inset-y-0 right-0 z-40 shadow-2xl ${layout.mode === 'single-pane' ? 'w-full' : 'w-[min(88vw,360px)]'}`} border-l border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] transition-all duration-200 ease-out ${paneVisible ? 'translate-x-0 visible' : 'translate-x-full invisible pointer-events-none'}`}
      >
        {sidePane}
      </aside>
    </div>
  );
}
