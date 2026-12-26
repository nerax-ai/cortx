import { describe, expect, test } from 'bun:test';
import type { WorkbenchController, WorkbenchControllerSnapshot } from '@cortx-ai/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ArtifactsPane } from '../src/features/artifacts/ArtifactsPane';
import { FilePreview, FilesPane } from '../src/features/files/FilesPane';
import { KnowledgePane } from '../src/features/knowledge/KnowledgePane';
import { SearchPane } from '../src/features/search/SearchPane';
import { WorkspaceResourcePane } from '../src/features/workbench/WorkspaceResourcePane';

describe('U7 functional Workbench panes', () => {
  test('Files exposes progressive browsing, mutation, transfer and safe preview controls', () => {
    const html = renderToStaticMarkup(<FilesPane controller={controller()} snapshot={snapshot()} projectId="project-1" sessionId="session-1" />);
    expect(html).toContain('aria-label="Workspace files"');
    expect(html).toContain('Load more');
    expect(html).toContain('New file');
    expect(html).toContain('New folder');
    expect(html).toContain('Upload');
    expect(html).toContain('a.ts');
  });

  test('previews active content in a credentialless sandbox with a strict in-document CSP', () => {
    const html = renderToStaticMarkup(<FilePreview preview={{
      schemaVersion: 1,
      path: 'report.html',
      mediaType: 'text/html',
      size: 20,
      renderer: { kind: 'active', trust: 'untrusted', sandbox: 'credentialless', sanitized: true },
      content: '<h1>Safe</h1>',
      truncated: false,
      source: { projectId: 'project-1', sessionId: 'session-1' },
    }} />);
    expect(html).toContain('credentialless=""');
    expect(html).toContain('sandbox=""');
    expect(html).toContain('Content-Security-Policy');
    expect(html).not.toContain('<script>');
  });

  test('Artifacts, Knowledge and Search are real navigable panes rather than placeholders', () => {
    const value = snapshot();
    const artifacts = renderToStaticMarkup(<ArtifactsPane controller={controller()} snapshot={value} sessionId="session-1" />);
    const knowledge = renderToStaticMarkup(<KnowledgePane controller={controller()} snapshot={value} projectId="project-1" sessionId="session-1" />);
    const search = renderToStaticMarkup(<SearchPane controller={controller()} snapshot={value} projectId="project-1" onOpen={() => undefined} />);
    expect(artifacts).toContain('Produced by tool-1');
    expect(artifacts).toContain('Preview');
    expect(knowledge).toContain('Project instructions');
    expect(knowledge).toContain('Search project knowledge');
    expect(search).toContain('Projects, archived Sessions, activity, files, Artifacts and knowledge');
    expect(search).toContain('Archived session');
  });

  test('side-pane integration owns Files, Artifacts, Knowledge and Search without changing the protected InspectorPanel', () => {
    const kinds = ['files', 'artifacts', 'knowledge', 'search'] as const;
    for (const kind of kinds) {
      const html = renderToStaticMarkup(<WorkspaceResourcePane
        contribution={{ id: kind, label: kind, order: 1, area: 'side-pane', content: { kind } }}
        controller={controller()}
        snapshot={snapshot()}
        projectId="project-1"
        sessionId="session-1"
        onTabChange={() => undefined}
        onClose={() => undefined}
        onSelectProject={() => undefined}
        onSelectSession={() => undefined}
      />);
      expect(html).toContain('Close workspace resource panel');
      expect(html.length).toBeGreaterThan(300);
    }
  });
});

function controller(): WorkbenchController {
  const resolved = Promise.resolve(undefined);
  return {
    listFiles: () => resolved,
    previewFile: () => resolved,
    createFile: () => resolved,
    renameFile: () => resolved,
    moveFile: () => resolved,
    uploadFile: () => resolved,
    downloadFile: () => resolved,
    trashFile: () => resolved,
    listArtifacts: () => resolved,
    createArtifact: () => resolved,
    previewArtifact: () => resolved,
    downloadArtifact: () => resolved,
    readKnowledge: () => resolved,
    search: () => resolved,
  } as unknown as WorkbenchController;
}

function snapshot(): WorkbenchControllerSnapshot {
  const artifact = {
    schemaVersion: 1 as const,
    artifactId: 'artifact-1',
    projectId: 'project-1',
    sessionId: 'session-1',
    name: 'report.md',
    mediaType: 'text/markdown',
    size: 10,
    revision: 1,
    state: 'available' as const,
    createdAt: 1,
    updatedAt: 1,
    source: { projectId: 'project-1', sessionId: 'session-1', producingActionId: 'tool-1' },
    renderer: { kind: 'markdown' as const, trust: 'untrusted' as const, sanitized: true as const, lineNavigation: true as const },
    trust: 'untrusted' as const,
  };
  return {
    revision: 1,
    phase: 'ready',
    error: null,
    files: {
      schemaVersion: 1,
      path: 'src',
      entries: [{ schemaVersion: 1, name: 'a.ts', path: 'src/a.ts', kind: 'file', size: 8, revision: '1', mediaType: 'text/plain', source: { projectId: 'project-1', sessionId: 'session-1' }, trust: 'untrusted' }],
      nextCursor: '1',
    },
    preview: { schemaVersion: 1, path: 'src/a.ts', mediaType: 'text/plain', size: 8, revision: '1', renderer: { kind: 'text', trust: 'untrusted', lineNavigation: true }, content: 'const a=1', lineCount: 1, truncated: false, source: { projectId: 'project-1', sessionId: 'session-1' } },
    download: null,
    artifacts: [artifact],
    artifactPreview: null,
    knowledge: { schemaVersion: 1, projectId: 'project-1', generatedAt: 1, sections: [{ schemaVersion: 1, id: 'knowledge:instructions', kind: 'instructions', title: 'Project instructions', content: 'Use bun.', sourcePaths: ['AGENTS.md'], trust: 'untrusted' }] },
    search: { schemaVersion: 1, query: 'needle', results: [{ schemaVersion: 1, id: 'message-1', kind: 'message', title: 'Archived session', snippet: 'needle', anchor: { kind: 'session-activity', projectId: 'project-1', sessionId: 'session-1', sequence: 1, archived: true }, trust: 'untrusted' }] },
  };
}
