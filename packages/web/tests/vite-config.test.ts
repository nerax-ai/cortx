import { describe, expect, test } from 'bun:test';
import { loadConfigFromFile } from 'vite';

const configFile = new URL('../vite.config.ts', import.meta.url).pathname;

async function loadConfig(command: 'build' | 'serve') {
  return loadConfigFromFile({
    command,
    mode: 'development',
    isSsrBuild: false,
    isPreview: false,
  }, configFile);
}

describe('Vite configuration', () => {
  test('loads for builds when an ambient HOST is not loopback', async () => {
    const previousHost = process.env.HOST;
    process.env.HOST = '0.0.0.0';

    try {
      const loaded = await loadConfig('build');
      expect(loaded?.config.server).toBeUndefined();
    } finally {
      if (previousHost === undefined) delete process.env.HOST;
      else process.env.HOST = previousHost;
    }
  });

  test('rejects non-loopback hosts when loading development serving configuration', async () => {
    const previousHost = process.env.HOST;
    process.env.HOST = '0.0.0.0';

    try {
      await expect(loadConfig('serve')).rejects.toThrow(/loopback/i);
    } finally {
      if (previousHost === undefined) delete process.env.HOST;
      else process.env.HOST = previousHost;
    }
  });
});
