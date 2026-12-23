import { build } from 'vite';
import react from '@vitejs/plugin-react';
import UnoCSS from 'unocss/vite';
import unoConfig from '../uno.config.js';
import { fileURLToPath } from 'node:url';

/** Uses the same production compiler and package exports as the Web application. */
export async function buildUiFixture(options: { development?: boolean } = {}): Promise<{ js: string; css: string }> {
  const mode = options.development ? 'development' : 'production';
  const result = await build({
    configFile: false,
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
    root: fileURLToPath(new URL('../', import.meta.url)),
    plugins: [react(), UnoCSS({ ...unoConfig, configFile: false })],
    resolve: { dedupe: ['react', 'react-dom'] },
    build: {
      minify: !options.development,
      write: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/ui-page.tsx', import.meta.url)), formats: ['es'] },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const output = (Array.isArray(result) ? result[0] : result) as { output: Array<{ type: string; code?: string; fileName?: string; source?: string }> };
  const chunk = output.output.find(item => item.type === 'chunk');
  if (!chunk?.code) throw new Error('Production host fixture emitted no JavaScript');
  return { js: chunk.code, css: output.output.filter(item => item.type === 'asset' && item.fileName?.endsWith('.css')).map(item => item.source).join('\n') };
}
