import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import UnoCSS from 'unocss/vite';
import {
  proxyAuthorization,
  resolveLoopbackDevHost,
  resolveLoopbackDevProxy,
  type LoopbackDevProxy,
  WEB_DEV_PROXY_PATHS,
} from '../../scripts/web-dev-auth';

function localApiProxy(devProxy: LoopbackDevProxy) {
  return {
    target: devProxy.target,
    configure(proxy: { on(event: 'proxyReq', listener: (
      proxyRequest: { setHeader(name: string, value: string): void },
      request: { headers: { authorization?: string | string[] } },
    ) => void): void }) {
      proxy.on('proxyReq', (proxyRequest, request) => {
        const authorization = proxyAuthorization(devProxy, request.headers.authorization);
        if (authorization) proxyRequest.setHeader('Authorization', authorization);
      });
    },
  };
}

export default defineConfig(({ command }) => {
  const server = command === 'serve'
    ? (() => {
      const devProxy = resolveLoopbackDevProxy(process.env);
      return {
        host: resolveLoopbackDevHost(process.env),
        proxy: Object.fromEntries(WEB_DEV_PROXY_PATHS.map((path) => [path, localApiProxy(devProxy)])),
      };
    })()
    : undefined;

  return {
    plugins: [react(), UnoCSS()],
    resolve: {
      dedupe: ['react', 'react-dom'],
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('/node_modules/react/') || id.includes('/node_modules/react-dom/') || id.includes('/node_modules/scheduler/')) return 'react-vendor';
            if (id.includes('/node_modules/@base-ui-components/')) return 'base-ui-vendor';
            return undefined;
          },
        },
      },
    },
    ...(server ? { server } : {}),
  };
});
