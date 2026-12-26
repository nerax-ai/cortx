import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deepStrictEqual } from 'node:assert';

const headlessOnly = process.argv.includes('--headless');
const evidenceArg = process.argv.indexOf('--evidence-dir');
const evidencePath = evidenceArg < 0 ? undefined : process.argv[evidenceArg + 1];
if (evidenceArg >= 0 && (!evidencePath || evidencePath.startsWith('--'))) throw new Error('--evidence-dir requires a path');
const selectedEvidencePath = evidencePath ?? process.env.CORTX_PACKAGE_EVIDENCE;
const evidenceDirectory = selectedEvidencePath ? resolve(selectedEvidencePath) : undefined;
const packageNames = headlessOnly ? ['sdk', 'core'] : ['sdk', 'core', 'client', 'runtime', 'server', 'tui'];
const temporaryRoot = mkdtempSync(join(tmpdir(), 'cortx-package-gate-'));
const packedPackages: Record<string, string> = {};

try {
  for (const packageName of packageNames) {
    const packageRoot = resolve(import.meta.dir, '..', 'packages', packageName);
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
      name: string;
      files?: string[];
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      exports?: Record<string, string | { types?: string; import?: string }>;
    };
    if (JSON.stringify(manifest.files) !== JSON.stringify(['dist'])) {
      throw new Error(`${manifest.name} must publish only dist`);
    }
    const rootExport = manifest.exports?.['.'];
    if (!rootExport || typeof rootExport === 'string' || !rootExport.types || !rootExport.import) {
      throw new Error(`${manifest.name} must expose types and import entrypoints`);
    }
    const typesPath = resolve(packageRoot, rootExport.types);
    const importPath = resolve(packageRoot, rootExport.import);
    for (const path of [typesPath, importPath]) {
      if (!existsSync(path)) throw new Error(`${manifest.name} is missing built entrypoint: ${path}`);
    }
    if (!/export|declare/.test(readFileSync(typesPath, 'utf8'))) {
      throw new Error(`${manifest.name} declaration entrypoint is empty`);
    }
    const module = await import(`${pathToFileURL(importPath).href}?package-gate=${Date.now()}`);
    if (Object.keys(module).length === 0) throw new Error(`${manifest.name} built entrypoint has no exports`);

    const staging = join(temporaryRoot, packageName);
    mkdirSync(staging, { recursive: true });
    cpSync(resolve(packageRoot, 'dist'), join(staging, 'dist'), { recursive: true });
    const stagingManifest = {
      ...manifest,
      dependencies: Object.fromEntries(
        Object.entries(manifest.dependencies ?? {}).map(([name, range]) => [
          name,
          range === 'workspace:*' ? '0.2.0' : range,
        ]),
      ),
      ...(manifest.devDependencies ? { devDependencies: Object.fromEntries(
        Object.entries(manifest.devDependencies).map(([name, range]) => [
          name,
          range === 'workspace:*' ? '0.2.0' : range,
        ]),
      ) } : {}),
    };
    writeFileSync(join(staging, 'package.json'), `${JSON.stringify(stagingManifest, null, 2)}\n`);
    const pack = Bun.spawnSync({
      cmd: ['bun', 'pm', 'pack', '--filename', `${packageName}.tgz`, '--ignore-scripts'],
      cwd: staging,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (pack.exitCode !== 0) {
      throw new Error(`${manifest.name} pack failed: ${pack.stderr.toString()}`);
    }
    const tarball = join(staging, `${packageName}.tgz`);
    packedPackages[manifest.name] = tarball;
    const listing = Bun.spawnSync({ cmd: ['tar', '-tzf', tarball], stdout: 'pipe', stderr: 'pipe' });
    if (listing.exitCode !== 0) throw new Error(`${manifest.name} tar listing failed: ${listing.stderr.toString()}`);
    const entries = listing.stdout.toString().trim().split('\n');
    if (
      !entries.some((entry) => entry.endsWith('/package.json')) ||
      !entries.some((entry) => entry.endsWith('/dist/index.js'))
    ) {
      throw new Error(`${manifest.name} packed artifact is missing package.json or dist/index.js`);
    }
    if (entries.some((entry) => entry.includes('/src/'))) {
      throw new Error(`${manifest.name} packed artifact leaked source files`);
    }
    // In particular, retain TUI's Server test dependency while converting its
    // workspace range: dropping devDependencies would hide the pack regression.
    const packedManifest = Bun.spawnSync({ cmd: ['tar', '-xOf', tarball, 'package/package.json'], stdout: 'pipe', stderr: 'pipe' });
    if (packedManifest.exitCode !== 0) throw new Error(`${manifest.name} packed manifest is unreadable`);
    const published = JSON.parse(packedManifest.stdout.toString());
    deepStrictEqual(published.dependencies, stagingManifest.dependencies, `${manifest.name} packed dependencies changed`);
    deepStrictEqual(published.devDependencies, manifest.devDependencies && Object.fromEntries(
      Object.entries(manifest.devDependencies).map(([name, range]) => [name, range === 'workspace:*' ? '0.2.0' : range]),
    ), `${manifest.name} packed devDependencies must retain the source dependencies with resolved workspace versions`);
    console.log(`package-ok ${manifest.name} exports=${Object.keys(module).length} tarball=${basename(tarball)}`);
  }

  // Install the real Core artifact in an unrelated directory: no workspace
  // links and no dependency on root devDependencies to provide its validator.
  for (const [repository, packageName] of [
    ['nerax', 'storage'],
    ['nerax', 'logger'],
    ['nerax', 'plugin'],
    ['synax', 'sdk'],
    ...(!headlessOnly ? [['synax', 'core']] : []),
  ]) {
    const source = resolve(import.meta.dir, '..', '..', repository, 'packages', packageName);
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
    const staging = join(temporaryRoot, `${repository}-${packageName}`);
    mkdirSync(staging);
    cpSync(join(source, 'dist'), join(staging, 'dist'), { recursive: true });
    manifest.dependencies = Object.fromEntries(
      Object.entries(manifest.dependencies ?? {}).map(([name, range]) => [
        name,
        range === 'workspace:*' ? '0.2.0' : range,
      ]),
    );
    writeFileSync(join(staging, 'package.json'), JSON.stringify(manifest));
    const tarball = join(staging, 'dependency.tgz');
    const packed = Bun.spawnSync({
      cmd: ['bun', 'pm', 'pack', '--filename', tarball, '--ignore-scripts'],
      cwd: staging,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (packed.exitCode !== 0) throw new Error(`Dependency pack failed: ${packed.stderr.toString()}`);
    packedPackages[manifest.name] = tarball;
  }
  const consumer = join(temporaryRoot, 'consumer');
  mkdirSync(consumer);
  const dependencies = Object.fromEntries(
    Object.entries(packedPackages)
      .filter(
        ([name]) =>
          !name.startsWith('@cortx-ai/') || name === '@cortx-ai/sdk' || name === '@cortx-ai/core' || name === '@cortx-ai/runtime',
      )
      .map(([name, tarball]) => [name, `file:${tarball}`]),
  );
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({
      name: 'core-package-consumer',
      private: true,
      type: 'module',
      dependencies: { '@cortx-ai/core': dependencies['@cortx-ai/core'], '@cortx-ai/sdk': dependencies['@cortx-ai/sdk'] },
      devDependencies: { typescript: '5.9.3', '@types/node': '25.5.0' },
      overrides: dependencies,
    }),
  );
  const installed = Bun.spawnSync({
    cmd: ['bun', '--no-env-file', 'install', '--ignore-scripts'],
    cwd: consumer,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (installed.exitCode !== 0) throw new Error(`Isolated Core install failed: ${installed.stderr.toString()}`);
  writeFileSync(
    join(consumer, 'smoke.mjs'),
    `
import assert from 'node:assert/strict';
import { agentLoop } from '@cortx-ai/core';
let executed = 0;
const language = { async *stream() {
  yield { type: 'tool-input-start', id: 'c', toolName: 'check' };
  yield { type: 'tool-input-delta', id: 'c', delta: '{"count":"wrong"}' };
  yield { type: 'tool-input-end', id: 'c' };
  yield { type: 'finish', finishReason: 'tool-calls' };
} };
const events = [];
for await (const event of agentLoop({ language, model: 'mock', maxIterations: 1, tools: [{ name: 'check',
  inputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
  execute: async () => { executed++; return { success: true }; },
}] })) events.push(event);
assert.equal(executed, 0);
assert(events.some(event => event.type === 'tool_completed' && event.disposition === 'invalid_input'));
console.log('isolated-core-package-ok: schema validation active');
`,
  );
  const smoke = Bun.spawnSync({
    cmd: ['bun', '--no-env-file', 'smoke.mjs'],
    cwd: consumer,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (smoke.exitCode !== 0) throw new Error(`Isolated Core smoke failed: ${smoke.stderr.toString()}`);
  console.log(smoke.stdout.toString().trim());
  cpSync(resolve(import.meta.dir, 'fixtures/headless.ts'), join(consumer, 'headless.ts'));
  cpSync(resolve(import.meta.dir, '../examples/headless-diagnostic.ts'), join(consumer, 'headless-diagnostic.ts'));
  const typecheck = Bun.spawnSync({
    cmd: [
      'bun',
      'node_modules/typescript/bin/tsc',
      '--noEmit',
      '--strict',
      '--module',
      'ESNext',
      '--moduleResolution',
      'bundler',
      '--target',
      'ES2022',
      '--lib',
      'ES2022',
      '--types',
      'node',
      'headless.ts',
    ],
    cwd: consumer,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (typecheck.exitCode !== 0)
    throw new Error(
      `Published declaration consumer failed: ${typecheck.stdout.toString()}${typecheck.stderr.toString()}`,
    );
  const headless = Bun.spawnSync({
    cmd: ['bun', '--no-env-file', 'headless.ts'],
    cwd: consumer,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (headless.exitCode !== 0) throw new Error(`Headless fixture failed: ${headless.stderr.toString()}`);
  console.log(headless.stdout.toString().trim());
  const forbidden =
    /^(?:@modelcontextprotocol\/|@cortx-ai\/(?:runtime|server|web|tui)|@synax-ai\/core|react(?:-dom)?|ink|blessed|vite|@xterm\/)/;
  const visited = new Set<string>();
  const installedNames = new Set<string>();
  function inspectInstalled(directory: string): void {
    const real = realpathSync(directory);
    if (visited.has(real)) return;
    visited.add(real);
    const manifest = join(real, 'package.json');
    if (existsSync(manifest)) {
      const name = JSON.parse(readFileSync(manifest, 'utf8')).name;
      if (typeof name === 'string') {
        installedNames.add(name);
        if (forbidden.test(name)) throw new Error(`Headless installed forbidden dependency: ${name}`);
      }
    }
    for (const entry of readdirSync(real, { withFileTypes: true })) {
      if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(join(real, entry.name)).isDirectory()))
        inspectInstalled(join(real, entry.name));
    }
  }
  inspectInstalled(join(consumer, 'node_modules'));
  const bundled = await Bun.build({ entrypoints: [join(consumer, 'headless.ts')], target: 'bun', metafile: true });
  if (!bundled.success) throw new Error(`Headless import graph failed: ${bundled.logs.join('\n')}`);
  const graph = JSON.stringify(bundled.metafile);
  if (/packages\/(?:runtime|server|web|tui)|node_modules\/(?:react|ink|blessed)/.test(graph))
    throw new Error('Headless runtime import graph includes product/UI code');
  console.log(`headless-install-closure ${[...installedNames].sort().join(', ')}`);
  console.log(`headless-import-graph inputs=${Object.keys(bundled.metafile?.inputs ?? {}).length}`);

  const commandConsumer = join(temporaryRoot, 'command-consumer');
  if (!headlessOnly) {
    // A separate consumer proves Runtime commands need no TUI, source aliases, or hidden dev dependencies.
    mkdirSync(commandConsumer);
    const overrides = Object.fromEntries(Object.entries(packedPackages).map(([name, tarball]) => [name, `file:${tarball}`]));
    writeFileSync(join(commandConsumer, 'package.json'), JSON.stringify({ name: 'extension-command-consumer', private: true, type: 'module',
      dependencies: { '@cortx-ai/runtime': overrides['@cortx-ai/runtime'], '@cortx-ai/sdk': overrides['@cortx-ai/sdk'], '@nerax-ai/plugin': overrides['@nerax-ai/plugin'] },
      devDependencies: { typescript: '5.9.3', '@types/node': '25.5.0' }, overrides }));
    for (const args of [['install', '--ignore-scripts'], ['install', '--frozen-lockfile', '--ignore-scripts']]) {
      const installed = Bun.spawnSync({ cmd: ['bun', '--no-env-file', ...args], cwd: commandConsumer, stdout: 'pipe', stderr: 'pipe' });
      if (installed.exitCode !== 0) throw new Error(`Published command install failed: ${installed.stderr.toString()}`);
    }
    cpSync(resolve(import.meta.dir, 'fixtures/extension-commands.ts'), join(commandConsumer, 'extension-commands.ts'));
    cpSync(resolve(import.meta.dir, '../examples/extension-command.ts'), join(commandConsumer, 'extension-command.ts'));
    const typed = Bun.spawnSync({ cmd: ['bun', 'node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--module', 'ESNext', '--moduleResolution', 'bundler', '--target', 'ES2022', '--types', 'node', 'extension-commands.ts'], cwd: commandConsumer, stdout: 'pipe', stderr: 'pipe' });
    if (typed.exitCode !== 0) throw new Error(`Published command types failed: ${typed.stdout.toString()}${typed.stderr.toString()}`);
    const executed = Bun.spawnSync({ cmd: ['bun', '--no-env-file', 'extension-commands.ts'], cwd: commandConsumer, stdout: 'pipe', stderr: 'pipe' });
    if (executed.exitCode !== 0) throw new Error(`Published command execution failed: ${executed.stdout.toString()}${executed.stderr.toString()}`);
    console.log(executed.stdout.toString().trim());
    for (const name of ['@cortx-ai/tui', '@cortx-ai/server', 'react', 'ink']) {
      if (existsSync(join(commandConsumer, 'node_modules', name))) throw new Error(`Command consumer installed unexpected UI/server package: ${name}`);
    }
  }
  const coreFrozen = Bun.spawnSync({
    cmd: ['bun', '--no-env-file', 'install', '--frozen-lockfile', '--ignore-scripts'],
    cwd: consumer,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (coreFrozen.exitCode !== 0) throw new Error(`Core frozen reinstall failed: ${coreFrozen.stderr.toString()}`);
  const hookConsumer = join(temporaryRoot, 'hook-consumer');
  const cliConsumer = join(temporaryRoot, 'cli-consumer');
  const uiConsumers: Array<{ kind: string; path: string; fixture: string }> = [];
  if (!headlessOnly) {
    const overrides = Object.fromEntries(Object.entries(packedPackages).map(([name, tarball]) => [name, `file:${tarball}`]));
    for (const kind of ['web', 'tui']) {
      const path = join(temporaryRoot, `${kind}-ui-consumer`); mkdirSync(path);
      const fixture = kind === 'web' ? 'ui-web-author.ts' : 'ui-tui-author.tsx';
      writeFileSync(join(path, 'package.json'), JSON.stringify({ name: `${kind}-ui-consumer`, private: true, type: 'module',
        dependencies: kind === 'web' ? { '@cortx-ai/client': overrides['@cortx-ai/client'], '@cortx-ai/sdk': overrides['@cortx-ai/sdk'] } : { '@cortx-ai/tui': overrides['@cortx-ai/tui'], react: '19.2.6', ink: '^7.1.0' },
        devDependencies: { typescript: '5.9.3', '@types/node': '25.5.0' }, overrides }));
      for (const args of [['install', '--ignore-scripts'], ['install', '--frozen-lockfile', '--ignore-scripts']]) {
        const installed = Bun.spawnSync({ cmd: ['bun', '--no-env-file', ...args], cwd: path, stdout: 'pipe', stderr: 'pipe' });
        if (installed.exitCode !== 0) throw new Error(`Published ${kind} UI install failed: ${installed.stderr.toString()}`);
      }
      cpSync(resolve(import.meta.dir, 'fixtures', fixture), join(path, fixture));
      const typed = Bun.spawnSync({ cmd: ['bun', 'node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', '--module', 'ESNext', '--moduleResolution', 'bundler', '--target', 'ES2022', '--types', 'node', '--lib', kind === 'web' ? 'ES2022,DOM' : 'ES2022', fixture], cwd: path, stdout: 'pipe', stderr: 'pipe' });
      if (typed.exitCode !== 0) throw new Error(`Published ${kind} UI types failed: ${typed.stdout.toString()}${typed.stderr.toString()}`);
      if (kind === 'web') {
        const built = await Bun.build({ entrypoints: [join(path, fixture)], target: 'browser', metafile: true });
        if (!built.success) throw new Error(`Published browser UI build failed: ${built.logs.join('\n')}`);
        const graph = JSON.stringify(built.metafile);
        if (/node_modules\/(?:react|ink)|packages\/(?:runtime|server|tui)/.test(graph)) throw new Error('Framework-free Web author leaf imported UI/runtime products');
        const rootTypes = readFileSync(join(path, 'node_modules/@cortx-ai/client/dist/index.d.ts'), 'utf8');
        if (rootTypes.includes('web-extension')) throw new Error('Client root leaked DOM author leaf');
      } else {
        const loaded = Bun.spawnSync({ cmd: ['bun', '--no-env-file', fixture], cwd: path, stdout: 'pipe', stderr: 'pipe' });
        if (loaded.exitCode !== 0) throw new Error(`Published TUI author import failed: ${loaded.stderr.toString()}`);
      }
      uiConsumers.push({ kind, path, fixture });
      console.log(`published-${kind}-ui-author-ok`);
    }
  }
  if (!headlessOnly) {
    // Reuse the exact PTY lifecycle assertions against installed tarballs. No
    // production files, workspace links, or tsconfig paths enter this consumer.
    mkdirSync(cliConsumer);
    const overrides = Object.fromEntries(Object.entries(packedPackages).map(([name, tarball]) => [name, `file:${tarball}`]));
    writeFileSync(join(cliConsumer, 'package.json'), JSON.stringify({ name: 'cli-package-consumer', private: true, type: 'module',
      dependencies: Object.fromEntries(['@cortx-ai/tui', '@cortx-ai/server', '@cortx-ai/runtime', '@cortx-ai/client', '@nerax-ai/plugin'].map(name => [name, overrides[name]])),
      devDependencies: { typescript: '5.9.3', 'bun-types': '1.3.14' }, overrides }));
    const cliEvidence = evidenceDirectory ? join(evidenceDirectory, 'cli-consumer') : join(temporaryRoot, 'cli-evidence');
    mkdirSync(cliEvidence, { recursive: true });
    for (const [index, args] of [['install', '--ignore-scripts'], ['install', '--frozen-lockfile', '--ignore-scripts']].entries()) {
      const installed = Bun.spawnSync({ cmd: ['bun', '--no-env-file', ...args], cwd: cliConsumer, stdout: 'pipe', stderr: 'pipe' });
      writeFileSync(join(cliEvidence, `install-${index}.log`), installed.stdout.toString() + installed.stderr.toString());
      if (installed.exitCode !== 0) throw new Error(`Published CLI install failed: ${installed.stderr.toString()}`);
    }
    cpSync(resolve(import.meta.dir, '../packages/tui/src/__tests__/cli-plugin-lifecycle.test.ts'), join(cliConsumer, 'cli-plugin-lifecycle.test.ts'));
    cpSync(resolve(import.meta.dir, '../packages/tui/tests-fixtures/cli-controlled-language.mjs'), join(cliConsumer, 'cli-controlled-language.mjs'));
    for (const name of ['package.json', 'bun.lock', 'cli-plugin-lifecycle.test.ts', 'cli-controlled-language.mjs']) cpSync(join(cliConsumer, name), join(cliEvidence, name));
    const typed = Bun.spawnSync({ cmd: ['bun', '--no-env-file', 'node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--module', 'ESNext', '--moduleResolution', 'bundler', '--target', 'ES2022', '--types', 'bun-types', 'cli-plugin-lifecycle.test.ts'], cwd: cliConsumer, stdout: 'pipe', stderr: 'pipe' });
    writeFileSync(join(cliEvidence, 'typecheck.log'), typed.stdout.toString() + typed.stderr.toString());
    if (typed.exitCode !== 0) throw new Error(`Published CLI types failed: ${typed.stdout.toString()}${typed.stderr.toString()}`);
    const executed = Bun.spawnSync({ cmd: ['bun', '--no-env-file', 'test', 'cli-plugin-lifecycle.test.ts'], cwd: cliConsumer, stdout: 'pipe', stderr: 'pipe',
      env: { PATH: process.env.PATH, CORTX_CLI_PACKAGED: '1', CORTX_CLI_EVIDENCE_DIR: cliEvidence } });
    writeFileSync(join(cliEvidence, 'lifecycle.log'), executed.stdout.toString() + executed.stderr.toString());
    if (executed.exitCode !== 0) throw new Error(`Published CLI lifecycle failed: ${executed.stdout.toString()}${executed.stderr.toString()}`);
    console.log(executed.stdout.toString().trim());
    console.log('published-cli-bin-ok: installed local/remote PTY resource lifecycle');
  }
  if (!headlessOnly) {
    mkdirSync(hookConsumer);
    writeFileSync(
      join(hookConsumer, 'package.json'),
      JSON.stringify({
        name: 'hook-package-consumer',
        private: true,
        type: 'module',
        dependencies,
        overrides: dependencies,
        devDependencies: { 'bun-types': '1.3.14', typescript: '5.9.3' },
      }),
    );
    const hookInstalled = Bun.spawnSync({
      cmd: ['bun', '--no-env-file', 'install', '--ignore-scripts'],
      cwd: hookConsumer,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (hookInstalled.exitCode !== 0)
      throw new Error(`Isolated Hook install failed: ${hookInstalled.stderr.toString()}`);
    cpSync(resolve(import.meta.dir, 'fixtures/hook-consumer.mts'), join(hookConsumer, 'hook-consumer.mts'));
    cpSync(resolve(import.meta.dir, '../examples/installed-plugin.ts'), join(hookConsumer, 'installed-plugin.ts'));
    const types = Bun.spawnSync({
      cmd: [
        'bun',
        '--no-env-file',
        'node_modules/typescript/bin/tsc',
        '--noEmit',
        '--strict',
        '--skipLibCheck',
        '--target',
        'ES2022',
        '--module',
        'nodenext',
        '--moduleResolution',
        'nodenext',
        '--types',
        'bun-types',
        'hook-consumer.mts',
        'installed-plugin.ts',
      ],
      cwd: hookConsumer,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (types.exitCode !== 0)
      throw new Error(`Isolated Hook types failed: ${types.stdout.toString()}${types.stderr.toString()}`);
    const frozen = Bun.spawnSync({
      cmd: ['bun', '--no-env-file', 'install', '--frozen-lockfile', '--ignore-scripts'],
      cwd: hookConsumer,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (frozen.exitCode !== 0) throw new Error(`Isolated frozen reinstall failed: ${frozen.stderr.toString()}`);
    const hooks = Bun.spawnSync({
      cmd: ['bun', '--no-env-file', 'hook-consumer.mts'],
      cwd: hookConsumer,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (hooks.exitCode !== 0)
      throw new Error(`Isolated Hook smoke failed: ${hooks.stdout.toString()}${hooks.stderr.toString()}`);
    console.log(hooks.stdout.toString().trim());
  }
  if (evidenceDirectory) {
    mkdirSync(evidenceDirectory, { recursive: true });
    const hashes: Record<string, { archive: string; sha256: string }> = {};
    for (const [name, tarball] of Object.entries(packedPackages)) {
      const archive = `${name.replace(/^@/, '').replaceAll('/', '-')}.tgz`;
      cpSync(tarball, join(evidenceDirectory, archive));
      hashes[name] = { archive, sha256: new Bun.CryptoHasher('sha256').update(readFileSync(tarball)).digest('hex') };
    }
    cpSync(join(consumer, 'bun.lock'), join(evidenceDirectory, 'core-consumer.bun.lock'));
    cpSync(join(consumer, 'smoke.mjs'), join(evidenceDirectory, 'core-smoke.mjs'));
    cpSync(join(consumer, 'headless.ts'), join(evidenceDirectory, 'headless.ts'));
    if (!headlessOnly) {
      for (const consumer of uiConsumers) {
        cpSync(join(consumer.path, 'bun.lock'), join(evidenceDirectory, `${consumer.kind}-ui-consumer.bun.lock`));
        cpSync(join(consumer.path, consumer.fixture), join(evidenceDirectory, consumer.fixture));
      }
      cpSync(join(commandConsumer, 'bun.lock'), join(evidenceDirectory, 'commands-consumer.bun.lock'));
      cpSync(join(commandConsumer, 'extension-commands.ts'), join(evidenceDirectory, 'extension-commands.ts'));
      cpSync(join(hookConsumer, 'bun.lock'), join(evidenceDirectory, 'hook-consumer-bun.lock'));
      cpSync(join(hookConsumer, 'hook-consumer.mts'), join(evidenceDirectory, 'hook-consumer.mts'));
    }
    writeFileSync(join(evidenceDirectory, 'sha256.json'), `${JSON.stringify(hashes, null, 2)}\n`);
  }
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true });
}
