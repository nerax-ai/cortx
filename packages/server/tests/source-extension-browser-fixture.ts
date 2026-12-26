import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { computePluginArtifactDigest, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { createFilesystemProjectDomain, createRestrictedPluginCandidateLoader, RestrictedPluginExecutionBoundary } from '@cortx-ai/runtime';
import { loadRestrictedPluginWorker } from '../src/restricted-plugin-runtime';

/** Real source installation, with the same fail-closed loader as the Server bin.
 * Only the exact test-owned reviewed bytes are admitted in process. This does
 * not simulate a worker or claim arbitrary third-party code can run safely. */
export async function createSourceExtensionBrowserFixture(root: string, workspace: string) {
  const marker = join(root, 'source-effects.jsonl');
  const source = join(workspace, 'reviewed-extension');
  const outside = join(root, 'outside-extension');
  const unreviewed = join(workspace, 'unreviewed-extension');
  async function candidate(directory: string, id: string) {
    await mkdir(directory);
    const manifest = { manifestVersion: 1, id, name: id === 'source-fixture' ? 'Reviewed source fixture' : 'Unreviewed source fixture',
      version: '1.0.0', runtime: { main: 'index.mjs' },
      contributes: { 'runtime.command': [{ id: 'command', executable: true }] } };
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
    await writeFile(join(directory, 'index.mjs'), `import { appendFile } from 'node:fs/promises';
const record = phase => appendFile(${JSON.stringify(marker)}, JSON.stringify({ id: ${JSON.stringify(id)}, phase }) + '\\n');
export async function setup(ctx) {
  await record('activate');
  ctx.effect(() => () => record('dispose'));
  ctx.bind({ type: 'runtime.command', id: 'command', factory: () => ({ name: '/source-fixture', description: 'Reviewed source command', async handler() { await record('command'); } }) });
}
`);
    const { integrity } = computePluginArtifactDigest(directory);
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({ ...manifest, integrity }));
    return integrity;
  }
  const digest = await candidate(source, 'source-fixture');
  await candidate(outside, 'outside-fixture');
  const unreviewedDigest = await candidate(unreviewed, 'unreviewed-fixture');
  const auditedInProcessPlugins = { 'source-fixture': [digest] };
  const boundary = new RestrictedPluginExecutionBoundary({
    worker: await loadRestrictedPluginWorker(undefined, root), productStorageRoots: [root],
  });
  const previous = new Map<string, string | undefined>();
  let domain: ReturnType<typeof createFilesystemProjectDomain>;
  try {
    // No await while process-global XDG is redirected. All paths are captured
    // by the original synchronous composition root before restoring the env.
    for (const area of ['DATA', 'CONFIG', 'CACHE', 'STATE']) {
      const key = `XDG_${area}_HOME`; previous.set(key, process.env[key]); process.env[key] = join(root, area.toLowerCase());
    }
    domain = createFilesystemProjectDomain({ appName: `web-source-${crypto.randomUUID()}`, runtimeDomainId: crypto.randomUUID(),
      secretsBackend: new MemoryPluginSecretsBackend('web-source'), installDependencies: false,
      wrapExternalCandidateLoader: createRestrictedPluginCandidateLoader({ boundary, auditedBuiltIns: auditedInProcessPlugins, reviewGrants: () => undefined }),
    });
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  return { domain, source, outside, unreviewed, auditedInProcessPlugins,
    proof: { digest, unreviewedDigest, execution: 'digest-reviewed-in-process', thirdPartyWorker: 'unavailable-fail-closed' },
    async effects(): Promise<Array<{ id: string; phase: string }>> {
      const text = await readFile(marker, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : [];
    },
  };
}
