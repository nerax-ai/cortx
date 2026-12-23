import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { BUNDLED_DEVELOPMENT_KEY, resolveLoopbackDevHost } from './web-dev-auth';

export interface WebDevLaunch {
  apiKey: string;
  host: string;
  port: number;
  proxyTarget: string;
}

export function resolveWebDevLaunch(
  env: Record<string, string | undefined>,
  generate: () => string = () => randomBytes(32).toString('base64url'),
): WebDevLaunch {
  const host = resolveLoopbackDevHost(env);
  const port = positivePort(env.PORT);
  const serverKey = env.CORTX_API_KEY?.trim();
  const browserKey = env.VITE_CORTX_API_KEY?.trim();
  if (serverKey === BUNDLED_DEVELOPMENT_KEY || browserKey === BUNDLED_DEVELOPMENT_KEY) {
    throw new Error('The bundled Cortx development key is not allowed');
  }
  if (serverKey && browserKey && serverKey !== browserKey) {
    throw new Error('Conflicting explicit Server and browser API keys');
  }
  const apiKey = serverKey || browserKey || generate();
  if (!apiKey.trim()) throw new Error('Generated Cortx development API key must not be empty');
  const formattedHost = host.includes(':') ? `[${host.replace(/^\[|\]$/g, '')}]` : host;
  return {
    apiKey,
    host,
    port,
    proxyTarget: `http://${formattedHost}:${port}`,
  };
}

async function main(): Promise<void> {
  const launch = resolveWebDevLaunch(process.env);
  const root = resolve(import.meta.dir, '..');
  const server = Bun.spawn(['bun', 'run', '--cwd', 'packages/server', 'start'], {
    cwd: root,
    env: {
      ...process.env,
      HOST: launch.host,
      PORT: String(launch.port),
      CORTX_API_KEY: launch.apiKey,
    },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const web = Bun.spawn(['bun', 'run', '--cwd', 'packages/web', 'dev'], {
    cwd: root,
    env: {
      ...process.env,
      CORTX_DEV_PROXY_API_KEY: launch.apiKey,
      CORTX_DEV_PROXY_TARGET: launch.proxyTarget,
    },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    try { server.kill('SIGTERM'); } catch {}
    try { web.kill('SIGTERM'); } catch {}
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const result = await Promise.race([
    server.exited.then((code) => ({ name: 'Server', code })),
    web.exited.then((code) => ({ name: 'Web', code })),
  ]);
  stop();
  await Promise.allSettled([server.exited, web.exited]);
  if (result.code !== 0) throw new Error(`${result.name} development process exited with code ${result.code}`);
}

function positivePort(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return 3000;
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return port;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
