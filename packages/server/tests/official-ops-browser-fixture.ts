import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DeclarativePlugin } from '@nerax-ai/plugin';
import type { ProjectDomain } from '@cortx-ai/runtime';
import type { CortxContributionConfig } from '@cortx-ai/sdk';
import { authorizeWebExtensionAssets } from '../src/web-extension-host';

/** Consume the independently installed official author, never its source checkout. */
export async function createOfficialOpsBrowserFixture(project: ProjectDomain, consumer: string) {
  assert.ok(isAbsolute(consumer), 'Official sample consumer must be an absolute independent install');
  const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
  const proofBytes = await readFile(join(consumer, 'package-proof.json'));
  const proof = JSON.parse(proofBytes.toString()) as { packages: Record<string, { archive: string; sha256: string }>; lockSha256: string };
  assert.equal(hash(await readFile(join(consumer, 'bun.lock'))), proof.lockSha256);
  for (const item of Object.values(proof.packages)) assert.equal(hash(await readFile(join(consumer, 'archives', item.archive))), item.sha256);
  const author = await import(pathToFileURL(join(consumer, 'example/ops.ts')).href) as {
    OPS_ID: string; opsContributions: CortxContributionConfig[];
    createOpsComposition(): { plugin: DeclarativePlugin; snapshot(): {
      target: string; paused: boolean; activations: number; cleanups: number; commandCalls: number;
      lifecycleCalls: number; reports: Array<{ target: string; mode: string; checks: string[] }>; interactions: unknown[];
    } };
  };
  const composition = author.createOpsComposition();
  await project.register(composition.plugin);
  const root = join(consumer, 'example/dist');
  const font = await readFile(join(root, 'ops-mono.woff2'));
  const provenance = JSON.parse(await readFile(join(root, 'font-provenance.json'), 'utf8'));
  assert.equal(font.subarray(0, 4).toString(), 'wOF2');
  assert.equal(hash(font), provenance.sha256);
  const grant = await authorizeWebExtensionAssets(project, `${author.OPS_ID}/web`, { root, files: [
    { id: 'main', file: 'web.js', mediaType: 'text/javascript' },
    { id: 'theme', file: 'theme.css', mediaType: 'text/css' },
    { id: 'font', file: 'ops-mono.woff2', mediaType: 'font/woff2' },
  ] });
  const files = ['ops.ts', 'web.tsx', 'theme.css', 'dist/web.js', 'dist/theme.css', 'dist/ops-mono.woff2'];
  const content = await Promise.all(files.map(async file => {
    const bytes = await readFile(join(consumer, 'example', file));
    return { file, sha256: hash(bytes), bytes: bytes.length };
  }));
  return { grant, contributions: author.opsContributions, snapshot: composition.snapshot,
    source: { packages: proof.packages, lockSha256: proof.lockSha256, proofSha256: hash(proofBytes),
      authorSha256: hash(await readFile(join(consumer, 'example/ops.ts'))),
      content, assets: grant.files, font: provenance } };
}
