import { describe, expect, test } from 'bun:test';
import { existsSync, statSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  CAPABILITY_PARITY_MATRIX,
  PINNED_REFERENCE_REVISIONS,
  validateCapabilityParity,
} from '../docs/product/capability-parity-matrix';
import { discoverCurrentActions } from '../scripts/capability-inventory';

describe('capability parity baseline', () => {
  const repositoryRoot = resolve(import.meta.dir, '..');

  test('the frozen inventory covers every discovered current action', () => {
    expect(validateCapabilityParity(CAPABILITY_PARITY_MATRIX)).toEqual([]);
  });

  test('workbench actions distinguish session writes, inventory reads and local controls', () => {
    const cases = [
      ['components/SessionSidebar.tsx:button:onClick:656c634c7ef9:1', 'uc.session.create', 'write', 'direct'],
      ['components/SessionSidebar.tsx:NavButton:onClick:c5cbe7dcf7b8:1', 'uc.discovery.open', 'presentation', 'ui-only'],
      ['features/capabilities/CapabilityCenter.tsx:button:onClick:365d152971aa:1', 'uc.admin.inventory.read', 'read', 'direct'],
      ['features/capabilities/CapabilityCenter.tsx:button:onClick:3b2b1fd430bd:1', 'uc.admin.capability.panel.toggle', 'presentation', 'ui-only'],
      ['locales/locale.tsx:select:onChange:60c63dc1652e:1', 'uc.ui.locale.select', 'presentation', 'ui-only'],
      ['features/changes/AgentHistory.tsx:button:onClick:127377a88cff:1', 'uc.ui.tool-call.locate', 'presentation', 'ui-only'],
      ['features/composer/AttachmentTray.tsx:form:onSubmit:e8477d7b062a:1', 'uc.composer.attachment.add', 'presentation', 'ui-only'],
      ['features/composer/AttachmentTray.tsx:form:onSubmit:e9541b87b60c:1', 'uc.composer.attachment.add', 'presentation', 'ui-only'],
      ['features/settings/SettingsCenter.tsx:select:onChange:7db97f4e6e8f:1', 'uc.admin.setting.section.select', 'presentation', 'ui-only'],
    ] as const;
    for (const [suffix, canonicalUseCaseId, effect, agentClass] of cases) {
      const owner = CAPABILITY_PARITY_MATRIX.find(row => row.evidenceKeys.includes(`web-ui:packages/web/src/${suffix}`));
      expect(owner).toMatchObject({ canonicalUseCaseId, effect, agentClass, egress: 'none' });
    }
  });

  test('removing just the second panel selector leaves stale evidence even when the first remains', () => {
    const key = 'web-ui:packages/web/src/components/WorkspaceHeader.tsx:button:onClick:54797cc71b1a:2';
    const remaining = discoverCurrentActions(repositoryRoot).filter(action => action.key !== key);
    expect(validateCapabilityParity(CAPABILITY_PARITY_MATRIX, remaining)).toEqual([`stale workbench action: ${key}`]);
  });

  test('UI discovery keeps ordinary event keys and ignores namespaced attributes', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'cortx-inventory-'));
    try {
      for (const path of ['packages/server/src', 'packages/client/src/session', 'packages/web/src'])
        mkdirSync(resolve(root, path), { recursive: true });
      for (const name of ['api-client', 'controller']) writeFileSync(resolve(root, `packages/client/src/session/${name}.ts`), '');
      const source = 'packages/web/src/Namespaced.tsx';
      writeFileSync(resolve(root, source), '<button onClick={() => run()} ns:onClick={() => run()} onClick:ns={() => run()} onClick={() => run()} data-label="ignored" />');
      const digest = createHash('sha256').update(`${source}\0button\0onClick\0{() => run()}`).digest('hex').slice(0, 12);
      expect(discoverCurrentActions(root).filter(action => action.kind === 'web-ui')).toEqual([
        { key: `web-ui:${source}:button:onClick:${digest}:1`, kind: 'web-ui', source },
        { key: `web-ui:${source}:button:onClick:${digest}:2`, kind: 'web-ui', source },
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the release matrix has zero planned or placeholder-only capability rows', () => {
    expect(CAPABILITY_PARITY_MATRIX.filter((row) => row.migrationStatus === 'planned')).toEqual([]);
    expect(CAPABILITY_PARITY_MATRIX.filter((row) => row.tests.some((test) => test.startsWith('planned:')))).toEqual([]);
  });

  test('every conformance test and current Cortx source location exists', () => {
    const missingTests = [...new Set(CAPABILITY_PARITY_MATRIX.flatMap((row) => row.tests))]
      .filter((path) => {
        const resolved = resolve(repositoryRoot, path);
        return !existsSync(resolved) || !statSync(resolved).isFile();
      });
    const missingCurrentSources = [...new Set(
      CAPABILITY_PARITY_MATRIX
        .filter((row) => row.source === 'cortx')
        .flatMap((row) => row.sourceLocation.split(';').map((path) => path.trim())),
    )].filter((path) => !existsSync(resolve(repositoryRoot, path)));

    expect(missingTests).toEqual([]);
    expect(missingCurrentSources).toEqual([]);
  });

  test('R1-R115 all have executable capability evidence', () => {
    const covered = new Set(CAPABILITY_PARITY_MATRIX.flatMap((row) => row.requirementIds));
    const missing = Array.from({ length: 115 }, (_, index) => `R${index + 1}`)
      .filter((requirementId) => !covered.has(requirementId));

    expect(missing).toEqual([]);
  });

  test('an intentionally omitted old action blocks validation', () => {
    const omitted = CAPABILITY_PARITY_MATRIX.filter((row) => row.stableActionId !== 'cortx.server.get.health');
    expect(validateCapabilityParity(omitted)).toContain('missing discovered action: server:GET:/health');
  });

  test('command recovery distinguishes receipt probing, human-confirmed execution and local-only controls', () => {
    const button = 'web-ui:packages/web/src/components/CommandRecoveryNotice.tsx:button:onClick:';
    const cases = [
      ['web-controller:SessionController.recoverCommand', 'resolve', 'write', 'human-only', 'network', ['Web', '@cortx-ai/client']],
      [`${button}518b9807d8a3:1`, 'receipt', 'read', 'direct', 'network', ['Web', '@cortx-ai/client']],
      [`${button}337c8b6a61d6:1`, 'confirm', 'presentation', 'ui-only', 'none', ['Web']],
      [`${button}29888d8eb42a:1`, 'execute', 'write', 'human-only', 'network', ['Web', '@cortx-ai/client']],
      [`${button}0531e470977e:1`, 'dismiss', 'presentation', 'ui-only', 'none', ['Web', '@cortx-ai/client']],
    ] as const;
    for (const [key, action, effect, agentClass, egress, supportedAdapters] of cases) {
      const owners = CAPABILITY_PARITY_MATRIX.filter(row => row.evidenceKeys.includes(key));
      expect(owners).toHaveLength(1);
      expect(owners[0]).toMatchObject({
        canonicalUseCaseId: `uc.client.command-recovery.${action}`, classification: 'current',
        effect, agentClass, egress, supportedAdapters, migrationStatus: 'retained',
      });
      expect(owners[0]!.tests).toContain('packages/tui/src/__tests__/command-recovery.test.tsx');
      expect(validateCapabilityParity(CAPABILITY_PARITY_MATRIX.filter(row => row !== owners[0])))
        .toContain(`missing discovered action: ${key}`);
    }
    const receipt = CAPABILITY_PARITY_MATRIX.find(row => row.canonicalUseCaseId === 'uc.client.command-recovery.receipt');
    expect(receipt?.decisionReason).toContain('same commandId and retryOnly');
    const execute = CAPABILITY_PARITY_MATRIX.find(row => row.canonicalUseCaseId === 'uc.client.command-recovery.execute');
    expect(execute?.decisionReason).toContain('explicit human confirmation');
  });

  test('empty fields, duplicate IDs, revision drift, illegal classification and owner block validation', () => {
    const first = CAPABILITY_PARITY_MATRIX[0]!;
    const invalid = [
      ...CAPABILITY_PARITY_MATRIX,
      { ...first },
      {
        ...CAPABILITY_PARITY_MATRIX[1]!,
        stableActionId: 'invalid-row',
        canonicalUseCaseId: '',
        classification: 'ignored' as never,
        owningUnit: 'U99' as never,
        referenceRevision: 'moving-head',
      },
    ];
    const issues = validateCapabilityParity(invalid);

    expect(issues).toContain(`duplicate stable action ID: ${first.stableActionId}`);
    expect(issues).toContain('invalid-row: canonicalUseCaseId must be non-empty');
    expect(issues).toContain('invalid-row: illegal classification ignored');
    expect(issues).toContain('invalid-row: illegal owning unit U99');
    expect(issues).toContain('invalid-row: reference revision moving-head is not pinned');
  });

  test('reference revisions remain exact', () => {
    expect(PINNED_REFERENCE_REVISIONS).toEqual({
      codex: '61a44880a85d2fd0d8770908dea5733495e571c8',
      dsh: '47f943859bef60e4160492346772ded9b24f765a',
      zcode: '81dc4b1f',
    });
  });

  test('TASK20 records real effects, not every new UI callback as presentation', () => {
    const cases = [
      ['server:POST:/sessions/:id/workspace/save', 'uc.workspace.save', 'write', 'proposal', 'workspace'],
      ['web-controller:SessionController.setLiveUpdates', 'uc.client.live-updates.observe', 'read', 'direct', 'network'],
      ['web-ui:packages/web/src/components/DesktopWorkspace.tsx:button:onClick:90d2325c3253:1', 'uc.client.connection.recover', 'read', 'direct', 'network'],
      ['web-ui:packages/web/src/workbench/extension-host.tsx:button:onClick:ab87009f4815:1', 'uc.client.extension-connection.recover', 'read', 'direct', 'network'],
      ['web-ui:packages/web/src/features/composer/ResourceSelector.tsx:button:onClick:420229c74c73:1', 'uc.ui.prompt-input.agent-selection', 'presentation', 'ui-only', 'none'],
      ['web-ui:packages/web/src/features/composer/ResourceSelector.tsx:button:onClick:98cd9d786f2d:1', 'uc.session.agent-plugin.update', 'write', 'direct', 'none'],
      ['web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:form:onSubmit:6bf262577fc4:1', 'uc.project.lifecycle.execute', 'destructive', 'human-only', 'network'],
      ['web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:form:onSubmit:ca53acb32583:1', 'uc.session.lifecycle.execute', 'destructive', 'human-only', 'network'],
      ['web-ui:packages/web/src/features/sessions/SessionLifecycleActions.tsx:Menu.Item:onClick:e3be12efae30:1', 'uc.session.lifecycle.execute', 'destructive', 'human-only', 'network'],
      ['web-ui:packages/web/src/features/projects/ProjectLifecycleActions.tsx:Item:onClick:7a5473185967:1', 'uc.ui.project-lifecycle-dialog.presentation', 'presentation', 'ui-only', 'none'],
      ['web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:43bc0f4a52f8:1', 'uc.ui.interaction-new-intent.confirm', 'presentation', 'ui-only', 'none'],
      ['web-ui:packages/web/src/components/AskUserDialog.tsx:ControlButton:onClick:c78d8e375bcc:1', 'uc.session.answer-interaction', 'write', 'human-only', 'none'],
    ] as const;
    for (const [key, canonicalUseCaseId, effect, agentClass, egress] of cases) {
      const owners = CAPABILITY_PARITY_MATRIX.filter(row => row.evidenceKeys.includes(key));
      expect(owners).toHaveLength(1);
      expect(owners[0]).toMatchObject({ canonicalUseCaseId, effect, agentClass, egress });
      expect(validateCapabilityParity(CAPABILITY_PARITY_MATRIX.filter(row => row !== owners[0])))
        .toContain(`missing discovered action: ${key}`);
    }
    const save = CAPABILITY_PARITY_MATRIX.find(row => row.canonicalUseCaseId === 'uc.workspace.save')!;
    expect(save.tests).toEqual(expect.arrayContaining([
      'packages/server/tests/workspace-openapi.test.ts', 'packages/web/e2e/files-browser.ts',
      '../cortx-plugins/workspace-tools/test/file-save.test.ts',
    ]));
    expect(save.supportedAdapters).not.toContain('Agent Tool');
  });

  test('Browser retry and clear keep their canonical effects and real browser coverage', () => {
    const cases = [
      ['074f76a258be', 'uc.browser.preview.create'],
      ['fae10d33bc08', 'uc.browser.preview.clear'],
    ] as const;
    for (const [digest, useCase] of cases) {
      const key = `web-ui:packages/web/src/features/browser/BrowserPane.tsx:button:onClick:${digest}:1`;
      const owners = CAPABILITY_PARITY_MATRIX.filter(row => row.evidenceKeys.includes(key));
      expect(owners).toHaveLength(1);
      expect(owners[0]!.canonicalUseCaseId).toBe(useCase);
      expect(owners[0]!.tests).toContain('packages/web/e2e/browser-preview-browser.ts');
      expect(owners[0]!.effect).toBe(useCase.endsWith('.create') ? 'external' : 'presentation');
      expect(owners[0]!.egress).toBe(useCase.endsWith('.create') ? 'network' : 'none');
    }
  });

  test('removed AdminSurface evidence remains traceable to the unified current entry', () => {
    const rows = CAPABILITY_PARITY_MATRIX.filter(row => row.evidenceKeys.some(key => key.includes('/AdminSurface.tsx:')));
    expect(rows.flatMap(row => row.evidenceKeys.filter(key => key.includes('/AdminSurface.tsx:')))).toHaveLength(7);
    for (const row of rows) {
      expect(row.sourceLocation).not.toContain('/AdminSurface.tsx');
      expect(row.sourceLocation).toContain('packages/web/src/app/ProductShell.tsx');
      expect(row.decisionReason).toContain('AdminSurface');
      expect(row.tests).toContain('packages/web/e2e/admin-browser.ts');
    }
  });

  test('U11 Child Agent actions are classified as migrated canonical use cases', () => {
    const row = (stableActionId: string) => CAPABILITY_PARITY_MATRIX.find((candidate) => candidate.stableActionId === stableActionId);

    expect(row('cortx.agent.action-catalog')).toMatchObject({
      owningUnit: 'U11', effect: 'read', agentClass: 'direct', migrationStatus: 'migrated',
      sourceLocation: 'packages/server/src/routes/child-agent-routes.ts',
    });
    expect(row('cortx.child-session.create')).toMatchObject({
      owningUnit: 'U11', effect: 'write', agentClass: 'direct', migrationStatus: 'migrated',
      supportedAdapters: ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web', 'Agent Tool'],
    });
    expect(row('cortx.child-agent.open')).toMatchObject({
      owningUnit: 'U11', effect: 'presentation', agentClass: 'ui-only', migrationStatus: 'migrated',
      tests: ['packages/web/tests/u11-agents-ui.test.tsx'],
    });
    expect(row('reference.dsh.subagents')).toMatchObject({
      owningUnit: 'U11', migrationStatus: 'migrated',
      migrationDestination: expect.stringContaining('U11 ChildAgentDomainService'),
    });
  });

  test('U12 administration actions and adopted references are mapped to the canonical vertical slice', () => {
    const row = (stableActionId: string) => CAPABILITY_PARITY_MATRIX.find((candidate) => candidate.stableActionId === stableActionId);

    expect(row('cortx.admin.profile.read')).toMatchObject({
      owningUnit: 'U12', effect: 'read', agentClass: 'direct', migrationStatus: 'migrated',
      sourceLocation: 'packages/server/src/routes/admin-routes.ts',
    });
    expect(row('cortx.admin.provider.configure')).toMatchObject({
      owningUnit: 'U12', effect: 'write', agentClass: 'human-only', migrationStatus: 'migrated',
      supportedAdapters: ['Runtime use case', 'HTTP', '@cortx-ai/client', 'Web', 'Agent policy'],
    });
    expect(row('cortx.admin.plugin.lifecycle')).toMatchObject({
      owningUnit: 'U12', effect: 'write', agentClass: 'proposal', egress: 'plugin-source', migrationStatus: 'migrated',
      tests: expect.arrayContaining(['packages/runtime/tests/u12-plugin-worker.test.ts', 'packages/web/tests/u12-admin-ui.test.tsx']),
    });
    expect(row('cortx.admin.surface.open')).toMatchObject({
      owningUnit: 'U12', effect: 'presentation', agentClass: 'ui-only', migrationStatus: 'migrated',
      sourceLocation: 'packages/web/src/app/ProductShell.tsx',
      tests: ['packages/web/tests/u12-admin-ui.test.tsx', 'packages/web/e2e/admin-browser.ts'],
    });
    expect(row('reference.zcode.mcp-sync')).toMatchObject({
      owningUnit: 'U12', migrationStatus: 'migrated',
      migrationDestination: expect.stringContaining('U12 AdminDomainService / AdminController / capability and Settings surfaces'),
    });
  });

  test('U14 Shell, discovery, conversation, and composer actions are migrated with controller-backed evidence', () => {
    const row = (stableActionId: string) => CAPABILITY_PARITY_MATRIX.find((candidate) => candidate.stableActionId === stableActionId);

    expect(row('cortx.shell.navigate')).toMatchObject({
      owningUnit: 'U14', effect: 'presentation', agentClass: 'ui-only', migrationStatus: 'migrated',
      supportedAdapters: ['Web', '@cortx-ai/client'],
      tests: expect.arrayContaining(['packages/web/tests/u14-product-shell.test.tsx']),
    });
    expect(row('cortx.composer.attachment.add')).toMatchObject({
      owningUnit: 'U14', migrationStatus: 'migrated',
      sourceLocation: 'packages/web/src/features/composer/AttachmentTray.tsx',
    });
    expect(row('reference.zcode.command-center')).toMatchObject({
      owningUnit: 'U14', migrationStatus: 'migrated',
      migrationDestination: expect.stringContaining('U14 ProductShell'),
    });
    expect(row('reference.zcode.composer-attachments')).toMatchObject({
      owningUnit: 'U14', migrationStatus: 'migrated',
      tests: expect.arrayContaining(['packages/web/tests/u14-product-shell.test.tsx']),
    });
  });
});
