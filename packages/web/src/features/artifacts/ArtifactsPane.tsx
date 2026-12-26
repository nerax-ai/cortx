import { useTranslation } from '../../locales/locale';
import type { WorkbenchController, WorkbenchControllerSnapshot } from '@cortx-ai/client';
import { useEffect } from 'react';
import { Empty, PaneHeader, RecoveryError, buttonClass } from '../files/FilesPane';
import { MarkdownContent } from '../../components/MarkdownContent';
import { sandboxedActiveDocument } from '../conversation/sanitize';

interface ArtifactsPaneProps {
  controller: WorkbenchController;
  snapshot: WorkbenchControllerSnapshot;
  sessionId: string;
  onOpenSource?(sessionId: string): void;
}

export function ArtifactsPane({ controller, snapshot, sessionId, onOpenSource }: ArtifactsPaneProps) {
  const t = useTranslation();
  useEffect(() => {
    void controller.listArtifacts({ sessionId }).catch(() => undefined);
  }, [controller, sessionId]);

  async function download(artifactId: string, name: string) {
    const value = await controller.downloadArtifact(artifactId);
    if (typeof document === 'undefined') return;
    const bytes = Uint8Array.from(atob(value.contentBase64), (character) => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: value.artifact?.mediaType ?? 'application/octet-stream' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  const preview = snapshot.artifactPreview;
  return (
    <section aria-label={t('workspace.session.artifacts')} className="flex h-full min-h-0 flex-col bg-[var(--cortx-surface-panel)]">
      <PaneHeader title={t('workspace.artifacts')} detail={t('workspace.produced.files.and.bounded.outputs')} onRefresh={() => void controller.listArtifacts({ sessionId })} />
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {snapshot.artifacts.map((artifact) => (
          <article key={artifact.artifactId} className="mb-2 rounded-xl border border-[var(--cortx-border)] p-3 text-xs">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-[var(--cortx-text-primary)]">{artifact.name}</div>
                <div className="mt-0.5 text-[10px] text-[var(--cortx-text-muted)]">{artifact.mediaType} · {t('workspace.size.b.revision.revision', { size: artifact.size, revision: artifact.revision })}</div>
                {artifact.source.producingActionId && <div className="mt-1 truncate text-[10px] text-[var(--cortx-text-muted)]">{t('workspace.produced.by.id', { id: artifact.source.producingActionId })}</div>}
              </div>
              <button type="button" className={buttonClass} onClick={() => void controller.previewArtifact(artifact.artifactId)}>{t('workspace.preview')}</button>
              <button type="button" className={buttonClass} onClick={() => void download(artifact.artifactId, artifact.name)}>{t('workspace.download')}</button>
            </div>
            {onOpenSource && <button type="button" className="mt-2 text-[11px] text-[var(--cortx-text-tertiary)] underline" onClick={() => onOpenSource(artifact.sessionId)}>{t('workspace.open.source.session')}</button>}
          </article>
        ))}
        {snapshot.artifacts.length === 0 && <Empty label={t('workspace.produced.files.and.large.tool.outputs.will.appear.here.with.source.provenance')} />}
        {preview && (
          <div className="mt-3 border-t border-[var(--cortx-border)] pt-3">
            <div className="mb-2 text-xs font-semibold">{preview.artifact.name}</div>
            {preview.artifact.renderer.kind === 'markdown' && preview.content !== undefined ? (
              <MarkdownContent text={preview.content} />
            ) : preview.artifact.renderer.kind === 'active' && preview.content !== undefined ? (
              <iframe
                title={preview.artifact.name}
                sandbox=""
                {...({ credentialless: '' } as object)}
                srcDoc={sandboxedActiveDocument(preview.content, preview.csp)}
                className="h-64 w-full border-0"
              />
            ) : preview.content !== undefined ? (
              <pre className="overflow-auto whitespace-pre-wrap text-xs">{preview.content}</pre>
            ) : (
              <div className="text-xs text-[var(--cortx-text-muted)]">{t('workspace.safe.binary.preview.metadata.only')}</div>
            )}
          </div>
        )}
      </div>
      {snapshot.error && <RecoveryError error={snapshot.error.message} retry={() => void controller.listArtifacts({ sessionId })} />}
    </section>
  );
}
