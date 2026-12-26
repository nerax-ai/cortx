import { useTranslation } from '../../locales/locale';
import { useRef, useState } from 'react';
import { Dialog } from '@base-ui-components/react/dialog';
import { Menu } from '@base-ui-components/react/menu';
import type { ProductController } from '@cortx-ai/client';
import type { PortableProject } from '@cortx-ai/sdk';
import { usePanelAction } from '../orchestration/use-panel-action';

/** Project metadata only: these commands neither stop Sessions nor remove files. */
export function ProjectLifecycleActions({ project, controller }: { project: PortableProject; controller: ProductController }) {
  const t = useTranslation();
  const [dialog, setDialog] = useState<'rename' | 'trash' | null>(null);
  const [title, setTitle] = useState(project.title);
  const trigger = useRef<HTMLButtonElement>(null);
  const { busy, error, run } = usePanelAction(controller, project.projectId);
  const revision = { projectId: project.projectId, expectedRevision: project.revision };
  const perform = (action: () => Promise<unknown>) => run(async current => {
    await action();
    if (current()) setDialog(null);
  });
  const errorNotice = error && <p role="alert" className="mt-2 text-xs text-[var(--cortx-status-danger)]">{error}</p>;
  return <div>
    <Menu.Root>
      <Menu.Trigger ref={trigger} disabled={busy} aria-label={t('workspace.project.actions.for.title', { title: project.title })} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs">{t('workspace.project.actions')}</Menu.Trigger>
      <Menu.Portal><Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-40">
        <Menu.Popup finalFocus={trigger} className="grid min-w-48 gap-1 rounded-xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-1.5 shadow-lg">
          <Item disabled={busy} onClick={() => { setTitle(project.title); setDialog('rename'); }}>{t('workspace.rename.project')}</Item>
          <Item disabled={busy} onClick={() => void perform(() => controller.setProjectPinned({ ...revision, pinned: !project.pinned }))}>{project.pinned ? t('workspace.unpin.project') : t('workspace.pin.project')}</Item>
          {project.state === 'active'
            ? <Item disabled={busy} onClick={() => void perform(() => controller.archiveProject(revision))}>{t('workspace.archive.project')}</Item>
            : <Item disabled={busy} onClick={() => void perform(() => controller.restoreProject(revision))}>{t('workspace.restore.project')}</Item>}
          {project.state !== 'trashed' && <Item disabled={busy} onClick={() => setDialog('trash')}>{t('workspace.move.project.to.trash')}</Item>}
        </Menu.Popup>
      </Menu.Positioner></Menu.Portal>
    </Menu.Root>
    {!dialog && errorNotice}
    {dialog && <Dialog.Root open onOpenChange={open => { if (!open && !busy) setDialog(null); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-[var(--cortx-overlay-dialog)]" />
        <Dialog.Popup aria-label={dialog === 'rename' ? t('workspace.rename.project') : t('workspace.move.project.to.trash')} finalFocus={trigger} className="fixed left-1/2 top-1/2 z-50 max-h-[90dvh] w-[min(94vw,32rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)] p-5 shadow-xl">
          <form onSubmit={event => {
            event.preventDefault();
            if (dialog === 'rename' && !title.trim()) return;
            void perform(() => dialog === 'rename' ? controller.renameProject({ ...revision, title: title.trim() }) : controller.trashProject(revision));
          }}>
            <Dialog.Title className="text-base font-semibold">{dialog === 'rename' ? t('workspace.rename.project') : t('workspace.move.project.to.trash')}</Dialog.Title>
            <Dialog.Description className="mt-2 text-xs leading-5 text-[var(--cortx-text-muted)]">
              {dialog === 'rename' ? t('workspace.change.only.the.project.title.the.workspace.path.remains.unchanged') : t('workspace.this.hides.the.project.from.the.normal.list.it.does.not.delete.files.or.session.histo')}
            </Dialog.Description>
            {dialog === 'rename' && <input autoFocus required disabled={busy} aria-label={t('workspace.project.title')} value={title} onChange={event => setTitle(event.target.value)} className="mt-3 min-h-10 w-full rounded-lg border border-[var(--cortx-border)] px-3 text-sm" />}
            {errorNotice}
            {busy && <p role="status" className="mt-2 text-xs">{t('workspace.working')}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" disabled={busy} onClick={() => setDialog(null)} className="min-h-9 rounded-lg border border-[var(--cortx-border)] px-3 text-xs">{t('workspace.cancel')}</button>
              <button disabled={busy || (dialog === 'rename' && !title.trim())} className={`min-h-9 rounded-lg px-3 text-xs disabled:opacity-40 ${dialog === 'rename' ? 'cortx-action-primary' : 'cortx-action-danger'}`}>{dialog === 'rename' ? t('workspace.save.name') : t('workspace.move.to.trash')}</button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>}
  </div>;
}

function Item({ children, disabled, onClick }: { children: React.ReactNode; disabled: boolean; onClick(): void }) {
  return <Menu.Item disabled={disabled} onClick={onClick} className="flex min-h-9 cursor-default items-center rounded-lg px-2.5 text-left text-xs outline-none data-[disabled]:opacity-40 data-[highlighted]:bg-[var(--cortx-surface-hover)]">{children}</Menu.Item>;
}
