import { useTranslation } from '../../locales/locale';
import type {
  ChangesController,
  ChangesControllerSnapshot,
  WorkbenchController,
  WorkbenchControllerSnapshot,
  OperationsController,
  OperationsControllerSnapshot,
} from '@cortx-ai/client';
import type { PortableSearchAnchor } from '@cortx-ai/sdk';
import type { WorkbenchContribution } from '../../workbench/contribution-registry';
import { ArtifactsPane } from '../artifacts/ArtifactsPane';
import { FilesPane } from '../files/FilesPane';
import { KnowledgePane } from '../knowledge/KnowledgePane';
import { SearchPane } from '../search/SearchPane';
import { ChangesPane } from '../../workbench/panes/ChangesPane';
import { TerminalPane } from '../terminal/TerminalPane';
import { JobsPane } from '../jobs/JobsPane';
import { BrowserPane } from '../browser/BrowserPane';

interface WorkspaceResourcePaneProps {
  onEditFile?: (target: { projectId: string; sessionId: string; path: string }) => void;
  contribution: WorkbenchContribution;
  controller: WorkbenchController;
  snapshot: WorkbenchControllerSnapshot;
  changesController?: ChangesController;
  changesSnapshot?: ChangesControllerSnapshot;
  operationsController?: OperationsController;
  operationsSnapshot?: OperationsControllerSnapshot;
  projectId: string;
  sessionId: string;
  onTabChange(tab: string): void;
  onClose(): void;
  onSelectProject(projectId: string): void | Promise<void>;
  onSelectSession(sessionId: string): void | Promise<void>;
}

export function WorkspaceResourcePane(props: WorkspaceResourcePaneProps) {
  const t = useTranslation();
  const kind = props.contribution.content.kind;

  async function open(anchor: PortableSearchAnchor) {
    await props.onSelectProject(anchor.projectId);
    if ('sessionId' in anchor && anchor.sessionId) await props.onSelectSession(anchor.sessionId);
    if (anchor.kind === 'file') {
      props.onTabChange('files');
      const path = anchor.path.split('/').slice(0, -1).join('/');
      await props.controller.listFiles({ projectId: anchor.projectId, sessionId: anchor.sessionId ?? props.sessionId, path, selectedPath: anchor.path });
      await props.controller.previewFile({ projectId: anchor.projectId, sessionId: anchor.sessionId ?? props.sessionId, path: anchor.path });
    } else if (anchor.kind === 'artifact') {
      props.onTabChange('artifacts');
      await props.controller.previewArtifact(anchor.artifactId);
    } else if (anchor.kind === 'knowledge') {
      props.onTabChange('knowledge');
    } else if (anchor.kind === 'session-activity' && typeof window !== 'undefined') {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}?project=${encodeURIComponent(anchor.projectId)}&session=${encodeURIComponent(anchor.sessionId)}&activity=${anchor.sequence}`);
    }
  }

  async function openChangedFile(path: string, line?: number) {
    props.onTabChange('files');
    const directory = path.split('/').slice(0, -1).join('/');
    await props.controller.listFiles({ projectId: props.projectId, sessionId: props.sessionId, path: directory, selectedPath: path });
    await props.controller.previewFile({ projectId: props.projectId, sessionId: props.sessionId, path });
    if (line && typeof window !== 'undefined') {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}?project=${encodeURIComponent(props.projectId)}&session=${encodeURIComponent(props.sessionId)}&file=${encodeURIComponent(path)}&line=${line}`);
    }
  }

  function openProducingTurn(source: { sessionId?: string; turnId?: string; producingActionId?: string }) {
    if (typeof window === 'undefined') return;
    const query = new URLSearchParams({ project: props.projectId, session: source.sessionId ?? props.sessionId });
    if (source.turnId) query.set('turn', source.turnId);
    if (source.producingActionId) query.set('action', source.producingActionId);
    window.history.replaceState(window.history.state, '', `${window.location.pathname}?${query}`);
    props.onClose();
  }

  const turnSelection = currentTurnSelection();

  return (
    <div className="relative h-full min-h-0">
      <button
        type="button"
        aria-label={t('activity.close.workspace.resource.panel')}
        onClick={props.onClose}
        className="absolute right-2 top-2 z-20 grid h-8 w-8 place-items-center rounded-lg text-[var(--cortx-text-tertiary)] hover:bg-[var(--cortx-surface-hover)] hover:text-[var(--cortx-text-primary)]"
      >
        ×
      </button>
      {kind === 'files' ? (
        <FilesPane controller={props.controller} snapshot={props.snapshot} projectId={props.projectId} sessionId={props.sessionId} onEditFile={props.onEditFile} />
      ) : kind === 'artifacts' ? (
        <ArtifactsPane controller={props.controller} snapshot={props.snapshot} sessionId={props.sessionId} onOpenSource={props.onSelectSession} />
      ) : kind === 'knowledge' ? (
        <KnowledgePane controller={props.controller} snapshot={props.snapshot} projectId={props.projectId} sessionId={props.sessionId} />
      ) : (kind === 'changes' || kind === 'review') && props.changesController && props.changesSnapshot ? (
        <ChangesPane
          mode={kind}
          controller={props.changesController}
          snapshot={props.changesSnapshot}
          projectId={props.projectId}
          sessionId={props.sessionId}
          initialScope={turnSelection.turnId ? 'turn' : undefined}
          turnId={turnSelection.turnId}
          onOpenFile={(path, line) => void openChangedFile(path, line)}
          onOpenTurn={openProducingTurn}
          onInspectChanges={() => props.onTabChange('changes')}
          onContinue={props.onClose}
        />
      ) : kind === 'terminal' && props.operationsController && props.operationsSnapshot ? (
        <TerminalPane
          controller={props.operationsController}
          snapshot={props.operationsSnapshot}
          projectId={props.projectId}
          sessionId={props.sessionId}
          onOpenBrowser={() => props.onTabChange('browser')}
          onContinue={props.onClose}
        />
      ) : kind === 'jobs' && props.operationsController && props.operationsSnapshot ? (
        <JobsPane controller={props.operationsController} snapshot={props.operationsSnapshot} projectId={props.projectId} sessionId={props.sessionId} onContinue={props.onClose} />
      ) : kind === 'browser' && props.operationsController && props.operationsSnapshot ? (
        <BrowserPane controller={props.operationsController} snapshot={props.operationsSnapshot} projectId={props.projectId} sessionId={props.sessionId} />
      ) : (
        <SearchPane controller={props.controller} snapshot={props.snapshot} projectId={props.projectId} sessionId={props.sessionId} onOpen={(anchor) => void open(anchor)} />
      )}
    </div>
  );
}

export function isResourceContribution(contribution: WorkbenchContribution | undefined): boolean {
  return contribution !== undefined && ['files', 'artifacts', 'knowledge', 'search', 'changes', 'review', 'terminal', 'jobs', 'browser'].includes(contribution.content.kind);
}

function currentTurnSelection(): { turnId?: string } {
  if (typeof window === 'undefined') return {};
  const query = new URLSearchParams(window.location.search);
  const turnId = query.get('turn')?.trim();
  return {
    ...(turnId ? { turnId } : {}),
  };
}
