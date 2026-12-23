import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { RELEASE_BROWSER_SUITES, validateReleaseBrowserReceipt, validateSuiteResult } from './release-contract';

// Read-only audit of a completed run. This is never the execution entry point.
const file = process.argv[2];
if (!file) throw Error('Usage: bun receipt-driver.ts <generated receipt.json>');
const root = dirname(resolve(file));
const receipt = JSON.parse(await readFile(file, 'utf8'));
const issues = validateReleaseBrowserReceipt(receipt);
if (issues.length) throw Error(issues.join('\n'));
const manifest = await readFile(resolve(root, 'archives/sha256.json'));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
if (hash(manifest) !== receipt.packageManifestSha256) throw Error('Package manifest changed');
for (const entry of Object.values(JSON.parse(manifest.toString())) as Array<{ archive: string; sha256: string }>) {
  if (!/^[a-zA-Z0-9._-]+\.tgz$/.test(entry.archive)) throw Error('Invalid archive path');
  if (hash(await readFile(resolve(root, 'archives', entry.archive))) !== entry.sha256) throw Error(`Package changed: ${entry.archive}`);
}
for (const suite of RELEASE_BROWSER_SUITES) {
  const entry = receipt.evidence[suite];
  const bytes = await readFile(resolve(root, entry.path));
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw Error(`Evidence changed: ${suite}`);
  const result = JSON.parse(bytes.toString());
  issues.push(...validateSuiteResult(result, receipt.source, suite));
  if (JSON.stringify(result.source?.productionAssets) !== JSON.stringify(receipt.productionAssets)) issues.push(`${suite}: production assets differ`);
  if (suite === 'primary' && receipt.primarySessionId !== result.sessionId) issues.push('Primary Session mismatch');
}
if (issues.length) throw Error(issues.join('\n'));
console.log('Recorded browser evidence is internally consistent; this audit does not execute tests or attest production.');
