import { authenticatedFetch, createHttpConnection, type FetchLike, type HttpConnection } from '../http/http-client.js';
import { CortxApiError } from './api-client.js';
import { consumeSse } from '../http/sse-reader.js';

export interface SseSubscription {
  close(): void;
  done: Promise<void>;
  /** HTTP accepted and the reader is open; not a replay-complete projection. */
  ready?: Promise<void>;
  readonly isOpen?: boolean;
}

export interface SseHandlers {
  onOpen?(): void;
  onFrame(data: unknown): void;
  onDisconnect?(error?: unknown): void;
}

export class FetchSseTransport {
  readonly #connection: HttpConnection;

  constructor(apiKey = '', baseUrl = '', fetcher?: FetchLike) {
    this.#connection = createHttpConnection(apiKey, baseUrl, fetcher);
  }

  connect(path: string, handlers: SseHandlers): SseSubscription {
    const controller = new AbortController();
    let isOpen = false;
    let opened!: () => void;
    let unavailable!: (reason: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { opened = resolve; unavailable = reject; });
    // Observers need not await readiness, but command producers may do so.
    void ready.catch(() => undefined);
    const openingDeadline = setTimeout(() => {
      const error = new Error('Event stream opening timed out');
      unavailable(error); controller.abort(error); handlers.onDisconnect?.(error);
    }, 10_000);
    const done = (async () => {
      try {
        const response = await authenticatedFetch(this.#connection, path, {
          signal: controller.signal,
          headers: { Accept: 'text/event-stream' },
        });
        clearTimeout(openingDeadline);
        if (controller.signal.aborted) {
          unavailable(controller.signal.reason);
          await response.body?.cancel().catch(() => undefined);
          return;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new CortxApiError(`Event stream failed: ${response.status}`, response.status);
        }
        if (!response.body) throw new CortxApiError('Event stream response has no body', response.status);
        await consumeSse(response.body, (data) => {
          try {
            handlers.onFrame(JSON.parse(data) as unknown);
          } catch {
            // One malformed frame cannot poison the transport.
          }
        }, controller.signal, () => { isOpen = true; opened(); handlers.onOpen?.(); });
        if (!controller.signal.aborted) handlers.onDisconnect?.();
      } catch (error) {
        unavailable(error);
        if (!controller.signal.aborted) handlers.onDisconnect?.(error);
      } finally { isOpen = false; clearTimeout(openingDeadline); }
    })();
    return {
      close() {
        clearTimeout(openingDeadline);
        controller.abort(new Error('SSE subscription closed'));
        unavailable(controller.signal.reason);
      },
      done,
      ready,
      get isOpen() { return isOpen && !controller.signal.aborted; },
    };
  }
}
