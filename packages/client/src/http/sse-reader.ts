// Transport-only framing. Durable sequences, transient offsets and projection
// cursors remain the responsibility of each consumer.
// Current 1 MiB request bodies must still fit after durable/SSE wrapping.
export const SSE_MAX_FRAME_BYTES = 2 * 1024 * 1024;

export async function consumeSse(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void | boolean | Promise<void | boolean>,
  signal: AbortSignal,
  onOpen?: () => void,
): Promise<void> {
  const reader = body.getReader();
  let cancellation: Promise<void> | undefined;
  const cancel = () => cancellation ??= reader.cancel().catch(() => undefined);
  const onAbort = () => { void cancel(); };
  signal.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  let line = new Uint8Array(4096);
  let length = 0;
  let frameBytes = 0;
  let skipLf = false;
  let dataLines: string[] = [];
  const dispatch = async () => {
    if (!dataLines.length) return true;
    const data = dataLines.join('\n');
    dataLines = [];
    return await onData(data) !== false;
  };
  const processLine = () => {
    const text = decoder.decode(line.subarray(0, length));
    length = 0;
    if (!text) {
      frameBytes = 0;
      return dispatch();
    }
    const colon = text.indexOf(':');
    if ((colon < 0 ? text : text.slice(0, colon)) === 'data') {
      let value = colon < 0 ? '' : text.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
    return true;
  };
  try {
    if (signal.aborted) return;
    onOpen?.();
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (signal.aborted) return;
      if (chunk.done) {
        if (length && !await processLine()) return;
        await dispatch();
        return;
      }
      for (const byte of chunk.value) {
        if (signal.aborted) return;
        if (skipLf && byte === 10) {
          skipLf = false;
          // A blank CR already dispatched/reset the frame. Otherwise LF is
          // still part of the current frame's wire-byte budget.
          if (frameBytes && ++frameBytes > SSE_MAX_FRAME_BYTES) throw new Error('SSE frame exceeds byte limit');
          continue;
        }
        skipLf = false;
        if (++frameBytes > SSE_MAX_FRAME_BYTES) throw new Error('SSE frame exceeds byte limit');
        if (byte === 10 || byte === 13) {
          skipLf = byte === 13;
          if (!await processLine()) return;
        } else {
          if (length === line.length) {
            const next = new Uint8Array(Math.min(line.length * 2, SSE_MAX_FRAME_BYTES));
            next.set(line);
            line = next;
          }
          line[length++] = byte;
        }
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    await cancel();
    reader.releaseLock();
  }
}
