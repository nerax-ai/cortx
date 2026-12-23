export interface ReleaseBrowserViewport {
  id: 'wide' | 'standard' | 'compact' | 'single-pane';
  width: number;
  height: number;
}

export interface ReleaseBrowserFlow {
  id: string;
  steps: readonly string[];
}

export const RELEASE_BROWSER_VIEWPORTS = [
  { id: 'wide', width: 1600, height: 1000 },
  { id: 'standard', width: 1280, height: 800 },
  { id: 'compact', width: 900, height: 800 },
  { id: 'single-pane', width: 390, height: 844 },
] as const satisfies readonly ReleaseBrowserViewport[];

// Flow completion proves the fixed browser assertions below, not the full
// historical AE checklist (which also contains separate Runtime obligations).
export const RELEASE_BROWSER_FLOWS = [
  {
    id: 'AE20-primary',
    steps: [
      'provider-health',
      'project-create',
      'prompt',
      'file-read-edit',
      'approval',
      'diff-review',
      'terminal-tests',
      'follow-up',
      'child-session',
      'completion',
      'reload-resume',
    ],
  },
  {
    id: 'product-workbench',
    steps: ['projects-sessions', 'conversation-composer', 'files-artifacts-search', 'changes-terminal-browser', 'plans-automation-agents'],
  },
  {
    id: 'onboarding-administration',
    steps: ['onboarding', 'provider-models', 'permissions', 'plugins-skills-agents-mcp', 'settings-diagnostics'],
  },
  {
    id: 'reliability-and-policy',
    steps: ['responsive-layouts', 'offline-reconnect', 'incompatible-protocol', 'proposal-policy', 'accessibility', 'long-session'],
  },
] as const satisfies readonly ReleaseBrowserFlow[];

/** Every entry launches its own real browser/Server and owns cleanup. */
export const RELEASE_BROWSER_SUITES = [
  'primary', 'projects', 'sessions', 'composer', 'files', 'workspace-actions', 'browser-preview',
  'orchestration', 'knowledge', 'admin', 'plugins', 'extensions', 'source-extensions',
  'official-ops', 'requests', 'interactions', 'review', 'responsive', 'reliability',
] as const;

export const RELEASE_FLOW_SUITES: Readonly<Record<string, readonly string[]>> = {
  'AE20-primary': ['primary'],
  'product-workbench': ['projects', 'sessions', 'composer', 'files', 'workspace-actions', 'browser-preview', 'orchestration', 'knowledge'],
  'onboarding-administration': ['admin', 'plugins', 'extensions', 'source-extensions', 'official-ops', 'requests', 'interactions'],
  'reliability-and-policy': ['responsive', 'reliability', 'review', 'composer'],
};

/** Fixed acceptance obligations, independent of the runner's emitted checks. */
export const RELEASE_SUITE_ASSERTIONS: Readonly<Record<string, readonly string[]>> = {
  primary: RELEASE_BROWSER_FLOWS[0].steps,
  'projects': [
    'project-rename-pin-and-reload',
    'archive-and-trash-are-recoverable-and-preserve-session-and-files',
    'failed-project-rename-keeps-dialog-and-input',
    'home-project-create-single-flight-keeps-next-draft',
    'late-project-create-cannot-steal-current-conversation',
    'sidebar-project-create-preserves-route-and-current-conversation',
    'late-project-create-cannot-replace-settings-scope',
  ],
  'sessions': [
    'sidebar-has-keyboard-accessible-session-actions',
    'project-archive-search-restore-keeps-history',
    'failed-impact-read-prevents-delete-and-restores-focus',
    'failed-delete-keeps-confirmation-and-workspace',
    'project-create-failure-preserves-title-and-shows-error',
    'export-and-copies-preserve-distinct-history-semantics',
    'trash-is-recoverable-and-restores-original-session',
    'delete-running-session-stops-provider-but-keeps-project-files',
    'context-original-events-on-demand',
    'fork-through-recorded-run',
  ],
  'files': [
    'two-tabs-conflict-preserves-draft-and-disk',
    'raw-edit-format.json',
    'raw-edit-source.html',
    'raw-edit-bom.txt',
    'raw-edit-cr.txt',
    'raw-edit-empty.txt',
    'binary-rejected-and-dirty-close-protected',
    'lost-save-response-verified-without-resubmitting',
  ],
  'workspace-actions': [
    'file-search-opens-the-matching-file-in-the-current-session',
    'nested-file-search-selects-the-matching-directory-and-edit-target',
    'refresh-of-a-deleted-selection-clears-stale-preview-and-edit-target',
    'failed-search-preview-remains-visible-after-the-closed-panel-mounts',
    'terminal-runs-a-real-restricted-process-and-shows-its-output',
    'a-denied-terminal-start-keeps-the-command-and-visible-error',
    'pending-command-submits-once-and-keeps-newer-typed-draft',
    'running-process-survives-panel-close-and-reload-then-cancels',
  ],
  'browser-preview': [
    'terminal-opens-real-default-preview-origin-and-nested-query',
    'blocked-preview-keeps-isolated-fallback-and-surfaces-real-retry-error',
    'retry-pending-survives-an-unrelated-terminal-poll',
    'retry-failure-survives-an-unrelated-terminal-poll',
    'retry-is-busy-without-duplicate-request-and-recovers-real-frame',
    'close-preview-removes-frame-without-stopping-session-process',
    'closing-a-pending-retry-does-not-reopen-preview-on-late-response',
    'terminal-output-remains-visible-after-idle-polls-and-process-cancel',
  ],
  'orchestration': [
    'goal-plan-approve-complete-and-reload',
    'template-create-search-and-apply-an-ordinary-session',
    'workflow-start-and-cancel-persisted-operation',
    'automation-draft-activate-pause-and-explicit-run',
    'child-session-create-message-and-interrupt',
    'late-parent-planning-response-cannot-populate-child-session',
    'inactive-poll-cannot-read-current-operations-through-the-old-session',
    'late-template-application-must-not-navigate-away-from-selected-session',
    'closed-template-library-cannot-refresh-old-project',
    'closed-workflows-cannot-refresh-old-project',
    'closed-automations-cannot-refresh-old-project',
    'template-submit-is-single-flight-and-keeps-new-draft',
    'late-planning-load-hydrates-title',
    'late-planning-load-preserves-draft',
    'child-create-preserves-next-draft',
    'child-create-cannot-refresh-after-close',
    'failed-template-create-preserves-input-and-can-retry',
  ],
  'knowledge': [
    'knowledge-reads-real-project-sections-and-filters-without-executing-content',
    'knowledge-refresh-reads-updated-source-and-keeps-filter',
    'knowledge-refresh-and-retry-handle-real-failure-and-recover',
  ],
  'admin': [
    'first-provider-uses-the-normal-management-route-and-submits-once',
    'a-second-provider-can-be-added-and-failed-entry-retains-the-form-not-the-secret',
    'changing-provider-destination-needs-explicit-credential-reuse-confirmation',
    'settings-keeps-complete-diagnostics-and-does-not-clear-a-draft-for-a-failed-operation',
    'late-global-setting-completion-cannot-clear-a-project-draft-or-relabel-inventory',
    'same-scope-refresh-preserves-settings-drafts-on-success-and-failure',
    'refresh-during-a-command-cannot-leave-the-successful-inventory-invisible',
    'configured-provider-can-return-home-start-a-session-and-stream',
    'provider-disable-withdraws-model-and-enable-probes-before-restoring-it',
    'search-and-type-filter-combine-and-clear-without-showing-credentials',
  ],
  'plugins': [
    'install-a-claude-plugin-once-without-trusting-it',
    'trust-selection-and-enablement-project-the-authoritative-plugin',
    'a-model-read-failure-does-not-hide-a-completed-plugin-change',
    'a-failed-old-session-selection-cannot-enable-the-plugin-in-another-session',
    'resource-selector-closes-with-escape-and-restores-keyboard-focus',
    'an-installed-agent-can-be-selected-and-launched-with-a-real-stream',
    'late-agent-registration-cannot-steal-navigation',
    'snapshot-update-revokes-old-fingerprint-trust-and-uninstall-keeps-the-source',
  ],
  'extensions': [
    'enabling-after-server-start-publishes-reviewed-assets-without-reloading',
    'trusted-extension-panel-loads-real-assets-and-executes-its-command',
    'extension-settings-reactivate-the-original-registry-generation',
    'host-command-double-click-does-not-run-twice',
    'disable-removes-contributions-and-aborts-in-flight-command',
    'a-delayed-asset-cannot-resurrect-a-disabled-extension',
    'reenable-restores-panel-and-factory-failure-leaves-the-host-usable',
    'uninstall-removes-the-extension-without-removing-sessions-or-project-files',
  ],
  'source-extensions': [
    'source-form-does-not-claim-an-inspection-it-never-performs',
    'source-outside-authorized-workspace-is-rejected-before-execution',
    'digest-reviewed-source-installs-through-real-management-route',
    'source-disable-and-enable-revoke-and-recreate-the-command',
    'unreviewed-source-stays-unhealthy-without-running-ambient-code',
    'source-uninstall-cleans-effects-and-preserves-session-and-files',
  ],
  'official-ops': [
    'official-panel-shadow-css-font-and-command',
    'official-settings-reactivate-real-configuration',
    'official-tool-and-typed-confirmation-produce-real-report',
    'official-message-renderer-preserves-complete-assistant-text',
    'official-disable-cleans-fonts-and-restores-default-history',
    'official-reenable-and-uninstall-preserve-session-and-workspace',
  ],
  'requests': [
    'ordinary-question-is-not-tool-approval',
    'answer-failure-keeps-response-and-prevents-double-submit',
    'tool-approval-shows-input-and-deny-prevents-write',
    'allow-executes-once-and-stop-does-not-authorize',
    'failed-stop-recovers-inside-the-pending-request-dialog',
    'stale-request-binding-is-rejected-at-execution',
  ],
  'interactions': [
    'typed-answer-double-click-is-one-command-and-input-is-locked',
    'unknown-answer-can-only-check-original-receipt-until-explicit-new-intent',
    'confirm-select-notify-and-cancel-keep-their-typed-meaning',
    'a-late-answer-failure-cannot-contaminate-another-session-dialog',
  ],
  'review': [
    'binding-is-visible-escaped-and-cancel-does-not-authorize',
    'approve-double-click-and-second-client-execute-only-once',
    'lost-response-replays-the-same-proposal-without-a-second-effect',
    'disconnect-during-execution-and-expired-retry-preserve-the-original-receipt',
    'other-identity-cannot-approve-the-displayed-binding',
    'changed-parameters-and-expired-proposal-fail-without-effects',
    'ordinary-yes-answer-cannot-authorize-proposal',
    'approved-but-not-yet-executed-proposal-can-resume-after-reload',
    'late-review-response-does-not-bring-old-approvals-into-new-session',
    'agent-history-scope-is-read-only-and-independent-of-git',
  ],
  'composer': [
    'stream-before-finish',
    'pending-other-session-editable',
    'late-send-preserves-other-draft',
    'completed-reasoning-collapsed',
    'provider-cancel',
    'one-stream-per-selection',
    'late-upload-stays-with-originating-session',
    'late-upload-denial-does-not-leak-to-other-session',
    'draft-and-reasoning-survive-return-and-reload',
    'browser-back-forward-restores-selection',
    'sidebar-create-opens-new-session',
  ],
  reliability: ['incompatible-protocol', 'offline-reconnect', 'server-restart-resume', 'long-session'],
  responsive: [...RELEASE_BROWSER_VIEWPORTS.map(item => item.width), 320]
    .flatMap(width => [
      'composition-stream-cancel',
      'files-keyboard-and-overlay',
      'navigation-theme-production-css',
      'tool-and-approval-controls-fit',
      'context-meter-does-not-invent-zero-before-first-request',
    ].map(name => `${width}-${name}`)),
};

export function completedReleaseFlowIds(results: Readonly<Record<string, unknown>>, source: { head: string; lockSha256: string }): string[] {
  return RELEASE_BROWSER_FLOWS.filter(flow => RELEASE_FLOW_SUITES[flow.id]!.every(suite =>
    validateSuiteResult(results[suite], source, suite).length === 0)).map(flow => flow.id);
}

export function validateSuiteResult(value: unknown, source: { head: string; lockSha256: string }, suite: string): string[] {
  if (!isRecord(value)) return [`${suite}: result must be an object`];
  const issues: string[] = [];
  const resultSource = value.source;
  if (!isRecord(resultSource) || resultSource.head !== source.head || resultSource.lockSha256 !== source.lockSha256
    || resultSource.diffSha256 !== 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    || !isRecord(resultSource.productionAssets) || Object.keys(resultSource.productionAssets).length === 0) {
    issues.push(`${suite}: current clean source and production asset hashes required`);
  }
  if (value.completed === false) issues.push(`${suite}: execution incomplete`);
  if (!Array.isArray(value.results) || value.results.length === 0 || value.results.some(result => !isRecord(result) || result.passed !== true || typeof result.name !== 'string')) {
    return [...issues, `${suite}: nonempty passing browser assertions required`];
  }
  const results = value.results as Array<{ name: string; sessionId?: string }>;
  const names = new Set(results.map(result => result.name));
  if (names.size !== results.length) issues.push(`${suite}: duplicate assertion names`);
  const required = RELEASE_SUITE_ASSERTIONS[suite];
  if (!required) return [...issues, `${suite}: unknown suite`];
  for (const name of required) if (!names.has(name)) issues.push(`${suite}: missing assertion ${name}`);
  for (const name of names) if (!required.includes(name)) issues.push(`${suite}: unexpected assertion ${name}`);
  if (suite === 'primary') {
    if (typeof value.sessionId !== 'string' || !value.sessionId || typeof value.projectId !== 'string' || !value.projectId
      || results.some(result => result.name !== 'provider-health' && result.sessionId !== value.sessionId)) {
      issues.push('primary: all conversation steps must share the original Session');
    }
  }
  return issues;
}

export function validateReleaseBrowserReceipt(value: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(value)) return ['receipt must be an object'];
  if (value.schemaVersion !== 2) issues.push('receipt schemaVersion must be 2');
  if (typeof value.runId !== 'string' || !value.runId.trim()) issues.push('receipt runId must be non-empty');
  if (!isRecord(value.productionAssets) || Object.keys(value.productionAssets).length === 0
    || Object.values(value.productionAssets).some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) issues.push('receipt production asset hashes required');
  if (typeof value.packageManifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.packageManifestSha256)) issues.push('receipt package manifest hash required');
  if (typeof value.completedAt !== 'string' || Number.isNaN(Date.parse(value.completedAt))) {
    issues.push('receipt completedAt must be an ISO timestamp');
  }
  if (typeof value.primarySessionId !== 'string' || !value.primarySessionId.trim()) {
    issues.push('receipt primarySessionId must be non-empty');
  }
  if (typeof value.officialAuthorHead !== 'string' || !/^[a-f0-9]{40}$/.test(value.officialAuthorHead)) issues.push('receipt exact official author source required');
  const completedFlows = stringSet(value.completedFlowIds);
  for (const flow of RELEASE_BROWSER_FLOWS) {
    if (!completedFlows.has(flow.id)) issues.push(`receipt is missing flow ${flow.id}`);
  }
  const completedViewports = stringSet(value.completedViewportIds);
  for (const viewport of RELEASE_BROWSER_VIEWPORTS) {
    if (!completedViewports.has(viewport.id)) issues.push(`receipt is missing viewport ${viewport.id}`);
  }
  const evidence = value.evidence;
  for (const suite of RELEASE_BROWSER_SUITES) {
    const item = isRecord(evidence) ? evidence[suite] : undefined;
    if (!isRecord(item) || item.path !== `${suite}/results.json` || typeof item.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(item.sha256) || item.exitCode !== 0) issues.push(`receipt missing executed evidence ${suite}`);
  }
  if (!isRecord(value.source) || typeof value.source.head !== 'string' || !/^[a-f0-9]{40}$/.test(value.source.head)
    || typeof value.source.lockSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.source.lockSha256)) issues.push('receipt exact source required');
  return issues;
}

function stringSet(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
