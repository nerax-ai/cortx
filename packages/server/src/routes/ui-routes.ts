import type { Hono, Context } from 'hono';
import type { ProductDomainService } from '@cortx-ai/runtime';
import { RuntimeError } from '@cortx-ai/runtime';
import { authenticatedActor, portableError } from '../middleware/protocol.js';
import { getAuthPrincipal } from '../auth.js';
import { productErrorResponse } from './product-routes.js';
import type { WebExtensionHost } from '../web-extension-host.js';
import { ConnectionLimiter } from '../streaming/limits.js';

export const UI_ENDPOINT_POLICIES = [
  { method: 'GET', path: '/projects/:id/ui', access: 'authenticated-owner' },
  { method: 'GET', path: '/projects/:id/ui/events', access: 'authenticated-owner' },
  { method: 'GET', path: '/projects/:id/ui/assets/:owner/:contribution/:generation/:asset/:digest', access: 'authenticated-owner' },
  { method: 'POST', path: '/projects/:id/ui/commands', access: 'authenticated-owner' },
] as const;
export interface UiCommandInput { reference: string; generation: number; args: string; }
export interface UiRegistryChange { cursor: number; }

export function mountUiRoutes(app: Hono, options: { host: WebExtensionHost; products: ProductDomainService; serverProfileId: string }) {
  const connections = new ConnectionLimiter(128, 8, 4);
  const access = async (c: Context) => {
    const project = await options.products.getProject(c.req.param('id')!, authenticatedActor(c));
    if (project.profileId !== options.serverProfileId || project.runtimeDomainId !== options.host.project.runtimeDomainId) throw new RuntimeError('permission_denied', 'Project belongs to a different runtime');
    return getAuthPrincipal(c)?.allowedContributions;
  };
  const failed = (c: Context, error: unknown) => {
    if (error instanceof SyntaxError) return c.json({ error: portableError('invalid_request', 'Invalid UI JSON request', false) }, 400);
    const response = productErrorResponse(error);
    if (response.status >= 500) return c.json({ error: portableError('ui_unavailable', 'UI contribution unavailable', false) }, 500);
    return c.json({ error: response.error }, response.status);
  };
  app.get('/projects/:id/ui', async c => {
    try { const allowed = await access(c); return c.json(await options.host.directory(c.req.param('id'), allowed), 200, { 'Cache-Control': 'no-store' }); }
    catch (error) { return failed(c, error); }
  });
  app.get('/projects/:id/ui/events', async c => {
    let release: (() => void) | undefined;
    try {
      await access(c);
      release = connections.acquire(getAuthPrincipal(c)?.id ?? 'anonymous', c.req.param('id'));
      if (!release) throw new RuntimeError('capacity_exceeded', 'UI connection limit reached');
      const subscription = await options.host.project.registry.subscribe({ capacity: 16 });
      const encoder = new TextEncoder();
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const close = async () => { if (closed) return; closed = true; clearInterval(heartbeat); release?.(); c.req.raw.signal.removeEventListener('abort', aborted); options.host.signal.removeEventListener('abort', aborted); await subscription.return(); };
      const aborted = () => { void close().catch(() => undefined); };
      c.req.raw.signal.addEventListener('abort', aborted, { once: true });
      options.host.signal.addEventListener('abort', aborted, { once: true });
      if (c.req.raw.signal.aborted || options.host.signal.aborted) await close();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (closed) { controller.close(); return; }
          controller.enqueue(encoder.encode(': connected\n\n'));
          heartbeat = setInterval(() => {
            try { if (!closed && (controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(': heartbeat\n\n')); }
            catch { void close().catch(() => undefined); }
          }, 5000);
        },
        async pull(controller) {
          if (closed) return;
          try {
            const next = await subscription.next();
            if (next.done) { await close(); controller.close(); return; }
            await access(c);
            // Same Registry cursor. No UI event history or sequence is introduced.
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ cursor: next.value.type === 'event' ? next.value.cursor : next.value.watermark } satisfies UiRegistryChange)}\n\n`));
          } catch (error) { await close(); controller.error(error); }
        },
        cancel: close,
      });
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
    } catch (error) { release?.(); return failed(c, error); }
  });
  app.get('/projects/:id/ui/assets/:owner/:contribution/:generation/:asset/:digest', async c => {
    try {
      const allowed = await access(c);
      const { owner, contribution, generation, asset: id, digest } = c.req.param();
      if (allowed && !allowed.includes(`${owner}/${contribution}`)) throw new RuntimeError('permission_denied', 'Contribution not allowed');
      if (!/^\d+$/.test(generation) || !Number.isSafeInteger(Number(generation)) || !/^[a-f0-9]{64}$/.test(digest)) return c.json({ error: portableError('ui_asset_not_found', 'UI asset not found', false) }, 404);
      const asset = await options.host.asset(owner, contribution, Number(generation), id, digest);
      if (!asset) return c.json({ error: portableError('ui_generation_expired', 'UI asset is no longer available', false) }, 410);
      return new Response(asset.data.slice().buffer, { headers: { 'Content-Type': asset.mediaType, 'Content-Length': String(asset.bytes), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ETag: `"${asset.sha256}"` } });
    } catch (error) { return failed(c, error); }
  });
  app.post('/projects/:id/ui/commands', async c => {
    try {
      const allowed = await access(c);
      const input = await c.req.json();
      if (!input || typeof input !== 'object' || typeof input.reference !== 'string' || !Number.isSafeInteger(input.generation) || typeof input.args !== 'string' || input.args.length > 8192) throw new RuntimeError('invalid_request', 'Invalid UI command');
      if (allowed && !allowed.includes(input.reference)) throw new RuntimeError('permission_denied', 'Contribution not allowed');
      await options.host.execute(input.reference, input.generation, input.args, c.req.raw.signal);
      return c.json({ ok: true });
    } catch (error) { return failed(c, error); }
  });
}
