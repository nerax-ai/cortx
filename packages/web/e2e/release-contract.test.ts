import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  RELEASE_BROWSER_FLOWS,
  RELEASE_BROWSER_VIEWPORTS,
  RELEASE_BROWSER_SUITES,
  RELEASE_FLOW_SUITES,
  RELEASE_SUITE_ASSERTIONS,
  completedReleaseFlowIds,
  validateReleaseBrowserReceipt,
  validateSuiteResult,
} from './release-contract';

describe('Web release browser contract', () => {
  test('every individual required assertion is enforced and flows derive from validated suites', () => {
    const source = { head: 'a'.repeat(40), lockSha256: 'b'.repeat(64) };
    const all = Object.fromEntries(RELEASE_BROWSER_SUITES.map(suite => [suite, {
      source: { ...source, diffSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', productionAssets: { 'index.html': 'c'.repeat(64) } },
      sessionId: 'session-1', projectId: 'project-1',
      results: RELEASE_SUITE_ASSERTIONS[suite]!.map(name => ({ name, passed: true, sessionId: 'session-1' })),
    }]));
    expect(completedReleaseFlowIds(all, source)).toEqual(RELEASE_BROWSER_FLOWS.map(flow => flow.id));
    for (const suite of RELEASE_BROWSER_SUITES) {
      expect(validateSuiteResult(all[suite], source, suite)).toEqual([]);
      const current = all[suite]!;
      const extra = { name: 'unregistered-check', passed: true, sessionId: 'session-1' };
      expect(validateSuiteResult({ ...current, results: [...current.results, extra] }, source, suite))
        .toContain(`${suite}: unexpected assertion ${extra.name}`);
      expect(validateSuiteResult({ ...current, results: [...current.results, current.results[0]] }, source, suite))
        .toContain(`${suite}: duplicate assertion names`);
      for (const name of RELEASE_SUITE_ASSERTIONS[suite]!) {
        const incomplete = { ...all[suite], results: all[suite]!.results.filter(result => result.name !== name) };
        expect(validateSuiteResult(incomplete, source, suite)).toContain(`${suite}: missing assertion ${name}`);
        const completed = completedReleaseFlowIds({ ...all, [suite]: incomplete }, source);
        for (const flow of RELEASE_BROWSER_FLOWS) {
          expect(completed.includes(flow.id)).toBe(!RELEASE_FLOW_SUITES[flow.id]!.includes(suite));
        }
      }
    }
  });
  for (const suite of RELEASE_BROWSER_SUITES) test(`${suite} cannot pass with an arbitrary assertion`, () => {
    const source = { head: 'a'.repeat(40), lockSha256: 'b'.repeat(64) };
    const result = { source: { ...source,
      diffSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      productionAssets: { 'index.html': 'c'.repeat(64) } },
      results: [{ name: 'loaded-homepage', passed: true }],
    };
    expect(validateSuiteResult(result, source, suite)).toEqual(expect.arrayContaining([expect.stringContaining('missing assertion')]));
  });
  test('release entry executes owned browser suites instead of trusting supplied receipt markers', () => {
    const driver = readFileSync(new URL('../../../scripts/test-web-e2e.ts', import.meta.url), 'utf8');
    expect(driver).toContain('RELEASE_BROWSER_SUITES');
    expect(driver).toContain("'--no-env-file'");
    expect(driver).toContain('mkdtemp');
    expect(driver).not.toContain('CORTX_WEB_E2E_PROVIDER_CONFIGURED');
    expect(driver).not.toContain('CORTX_WEB_E2E_DRIVER');
  });
  test('covers the primary flow, secondary release surfaces and all responsive states', () => {
    expect(RELEASE_BROWSER_VIEWPORTS).toEqual([
      { id: 'wide', width: 1600, height: 1000 },
      { id: 'standard', width: 1280, height: 800 },
      { id: 'compact', width: 900, height: 800 },
      { id: 'single-pane', width: 390, height: 844 },
    ]);
    expect(RELEASE_BROWSER_FLOWS.find((flow) => flow.id === 'AE20-primary')?.steps).toEqual([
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
    ]);
  });

  test('flow completion claims only fixed browser assertions, not unmapped historical acceptance examples', () => {
    for (const flow of RELEASE_BROWSER_FLOWS) expect(flow).not.toHaveProperty('acceptanceExamples');
    expect(Object.values(RELEASE_SUITE_ASSERTIONS).reduce((count, names) => count + names.length, 0)).toBe(170);
  });

  test('every retained release flow maps to owned suites without dropping original surfaces', () => {
    expect(Object.keys(RELEASE_FLOW_SUITES)).toEqual(RELEASE_BROWSER_FLOWS.map(flow => flow.id));
    expect(new Set(Object.values(RELEASE_FLOW_SUITES).flat())).toEqual(new Set(RELEASE_BROWSER_SUITES));
    expect(RELEASE_BROWSER_SUITES).toHaveLength(19);
  });

  test('receipt markers alone cannot satisfy the release contract', () => {
    const receipt = {
      schemaVersion: 2,
      officialAuthorHead: 'e'.repeat(40),
      runId: 'owned-run',
      completedAt: '2026-09-01T00:00:00.000Z',
      source: { head: 'a'.repeat(40), lockSha256: 'b'.repeat(64) },
      productionAssets: { 'index.html': 'c'.repeat(64) }, packageManifestSha256: 'd'.repeat(64),
      primarySessionId: 'session-release-fixture',
      completedFlowIds: RELEASE_BROWSER_FLOWS.map((flow) => flow.id),
      completedViewportIds: RELEASE_BROWSER_VIEWPORTS.map((viewport) => viewport.id),
      evidence: Object.fromEntries(RELEASE_BROWSER_SUITES.map(suite => [suite, { path: `${suite}/results.json`, sha256: 'c'.repeat(64), exitCode: 0 }])),
    };
    expect(validateReleaseBrowserReceipt(receipt)).toEqual([]);
    expect(validateReleaseBrowserReceipt({ ...receipt, officialAuthorHead: undefined })).toContain('receipt exact official author source required');
    expect(validateReleaseBrowserReceipt({ ...receipt, evidence: {}, completedFlowIds: ['AE20-primary'] })).toEqual(
      expect.arrayContaining([expect.stringContaining('missing flow'), expect.stringContaining('missing executed evidence')]));
    expect(validateReleaseBrowserReceipt({ schemaVersion: 1, providerHealth: 'healthy', resilience: { restartResume: true } }).length).toBeGreaterThan(0);
  });

  test('suite validation rejects old assets, dirty source, omissions, failures and mixed Session lineages', () => {
    const source = { head: 'a'.repeat(40), lockSha256: 'b'.repeat(64) };
    const receipt = { completed: true, source: { ...source,
      diffSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', productionAssets: { 'index.html': 'c'.repeat(64) } },
      sessionId: 'session-1', projectId: 'project-1',
      results: RELEASE_BROWSER_FLOWS[0].steps.map(name => ({ name, passed: true, ...(name === 'provider-health' ? {} : { sessionId: 'session-1' }) })),
    };
    expect(validateSuiteResult(receipt, source, 'primary')).toEqual([]);
    expect(validateSuiteResult({ ...receipt, completed: false }, source, 'primary').length).toBeGreaterThan(0);
    expect(validateSuiteResult(receipt, { ...source, head: 'd'.repeat(40) }, 'primary').length).toBeGreaterThan(0);
    expect(validateSuiteResult({ ...receipt, source: { ...receipt.source, diffSha256: 'dirty' } }, source, 'primary').length).toBeGreaterThan(0);
    expect(validateSuiteResult({ ...receipt, results: receipt.results.slice(1) }, source, 'primary')).toContain('primary: missing assertion provider-health');
    expect(validateSuiteResult({ ...receipt, sessionId: 'different' }, source, 'primary')).toContain('primary: all conversation steps must share the original Session');
    expect(validateSuiteResult({ ...receipt, results: [{ name: 'handwritten', passed: true }] }, source, 'reliability').length).toBeGreaterThan(0);
  });
});
