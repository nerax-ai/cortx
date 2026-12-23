import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { runReleaseCommand } from './web-release-process';
import { RELEASE_BROWSER_VIEWPORTS, RELEASE_BROWSER_SUITES, completedReleaseFlowIds, validateSuiteResult, validateReleaseBrowserReceipt } from '../packages/web/e2e/release-contract';

const root = resolve(import.meta.dir, '..');
const parent = resolve(process.env.CORTX_E2E_OUTPUT ?? join(root, 'output/playwright/release'));
await mkdir(parent, { recursive: true });
const output = await mkdtemp(join(parent, 'run-'));
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
// Never inspect or delete user configuration. Only reject dirty delivered code.
if (git('status', '--porcelain', '--', 'packages', 'scripts', 'package.json', 'bun.lock')) throw Error('Commit the release source before running the full gate');
const source = { head: git('rev-parse', 'HEAD'), lockSha256: hash(await readFile(join(root, 'bun.lock'))) };
const environment = Object.fromEntries(['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'DISPLAY', 'PLAYWRIGHT_BROWSERS_PATH', 'CORTX_E2E_CHROME']
  .flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []));
async function run(name: string, args: string[], extra: Record<string, string> = {}, cwd = root) {
  console.log(`Running ${name}`);
  const result = await runReleaseCommand(process.execPath, ['--no-env-file', ...args], {
    cwd, env: { ...environment, ...extra }, timeoutMs: 10 * 60_000,
  });
  const { stdout: out, stderr: err, code, timedOut } = result;
  await writeFile(join(output, `${name}.log`), out + err + (timedOut ? '\nTimed out; owned process group terminated.\n' : ''));
  if (timedOut) throw Error(`${name} timed out; evidence: ${output}`);
  if (code !== 0) throw Error(`${name} failed (${code}); evidence: ${output}`);
  if (git('rev-parse', 'HEAD') !== source.head || git('status', '--porcelain', '--', 'packages', 'scripts', 'package.json', 'bun.lock')) throw Error('Source changed during release verification');
  return out + err;
}

console.log(`WEB_RELEASE_OUTPUT=${output}`);
await run('build', ['run', 'build']);
const assets = ['index.html', ...(await readdir(join(root, 'packages/web/dist/assets'))).sort().map(file => `assets/${file}`)];
const productionAssets = Object.fromEntries(await Promise.all(assets.map(async file => [file, hash(await readFile(join(root, 'packages/web/dist', file)))])));
const archives = join(output, 'archives');
await run('package', ['scripts/test-package.ts', '--evidence-dir', archives]);
// Reuse the official consumer packer; no replacement example/Host or source alias.
const plugins = resolve(process.env.CORTX_E2E_OFFICIAL_ROOT ?? resolve(root, '../cortx-plugins'));
const authorGit = (...args: string[]) => execFileSync('git', args, { cwd: plugins, encoding: 'utf8' }).trim();
const authorPaths = ['examples/ui-composition', 'scripts/ui-composition.ts', 'package.json', 'bun.lock'];
if (authorGit('status', '--porcelain', '--', ...authorPaths)) throw Error('Commit the official author source before release verification');
const officialAuthorHead = authorGit('rev-parse', 'HEAD');
const author = await run('official-composition', [join(plugins, 'scripts/ui-composition.ts'), '--archives', archives], {}, plugins);
if (authorGit('rev-parse', 'HEAD') !== officialAuthorHead || authorGit('status', '--porcelain', '--', ...authorPaths)) throw Error('Official author source changed during composition');
const consumer = /^OPS_CONSUMER_PASSED=(.+cortx-ops-ui-.+)$/m.exec(author)?.[1];
if (!consumer) throw Error('Official composition did not produce a verified independent consumer');
const evidence: Record<string, { path: string; sha256: string; exitCode: number }> = {};
const suiteResults: Record<string, unknown> = {};
let primarySessionId: string | undefined;
for (const suite of RELEASE_BROWSER_SUITES) {
  const directory = join(output, suite);
  await run(suite, [`packages/web/e2e/${suite}-browser.ts`], {
    CORTX_E2E_OUTPUT: directory, CORTX_E2E_PRODUCTION: '1', CORTX_OPS_CONSUMER: consumer,
  });
  const bytes = await readFile(join(directory, 'results.json'));
  const result = JSON.parse(bytes.toString());
  const issues = validateSuiteResult(result, source, suite);
  if (JSON.stringify(result.source?.productionAssets) !== JSON.stringify(productionAssets)) issues.push(`${suite}: production assets changed after the release build`);
  if (issues.length) throw Error(issues.join('\n'));
  evidence[suite] = { path: `${suite}/results.json`, sha256: hash(bytes), exitCode: 0 };
  suiteResults[suite] = result;
  if (suite === 'primary') primarySessionId = result.sessionId;
}
const receipt = {
  schemaVersion: 2, runId: crypto.randomUUID(), completedAt: new Date().toISOString(), source, productionAssets, officialAuthorHead,
  primarySessionId, completedFlowIds: completedReleaseFlowIds(suiteResults, source),
  completedViewportIds: RELEASE_BROWSER_VIEWPORTS.map(viewport => viewport.id), evidence,
  packageManifestSha256: hash(await readFile(join(archives, 'sha256.json'))),
};
const issues = validateReleaseBrowserReceipt(receipt);
if (issues.length) throw Error(issues.join('\n'));
// The parent consumer gate bridges API/remote-client management and the actual
// Web in one Runtime; its five checks are separate from the fixed Web assertions.
await run('consumer-composition', ['scripts/test-consumer-composition.ts'], {
  CORTX_E2E_OUTPUT: join(output, 'consumer-composition'), CORTX_E2E_PRODUCTION: '1',
});
const composition = await readFile(join(output, 'consumer-composition/results.json'));
const composed = JSON.parse(composition.toString());
if (composed.source?.head !== source.head || composed.source?.lockSha256 !== source.lockSha256
  || composed.source?.diffSha256 !== hash('')
  || JSON.stringify(composed.source?.productionAssets) !== JSON.stringify(productionAssets)
  || !Array.isArray(composed.results) || composed.results.length !== 5
  || new Set(composed.results.map((result: { name: string }) => result.name)).size !== 5
  || composed.results.some((result: { passed: boolean }) => result.passed !== true)) {
  throw Error('Consumer composition evidence is incomplete or differs from the verified release source');
}
await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt, null, 2));
await writeFile(join(output, 'consumer-composition-evidence.json'), JSON.stringify({
  source, path: 'consumer-composition/results.json', sha256: hash(composition), exitCode: 0,
}, null, 2));
console.log(`WEB_RELEASE_PASSED=${output}`);
