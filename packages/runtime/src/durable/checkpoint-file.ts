import type { AgentRunCheckpoint } from '@cortx-ai/sdk';

export const CHECKPOINT_FILE_FORMAT = 'cortx-file-checkpoint';
export const CHECKPOINT_FILE_VERSION = 1;

/** Disk-only envelope. Older readers reject it rather than treating tags as file data. */
export function serializeCheckpointFile(checkpoint: AgentRunCheckpoint): unknown {
  return {
    format: CHECKPOINT_FILE_FORMAT,
    version: CHECKPOINT_FILE_VERSION,
    checkpoint: mapCheckpoint(checkpoint, encodeData),
  };
}

/** Legacy logical-schema JSON remains readable; only the explicit envelope enables tags. */
export function decodeCheckpointFile(value: unknown): unknown {
  if (!record(value) || !('format' in value)) return value;
  if (
    value.format !== CHECKPOINT_FILE_FORMAT ||
    value.version !== CHECKPOINT_FILE_VERSION ||
    Object.keys(value).some((key) => !['format', 'version', 'checkpoint'].includes(key))
  ) {
    throw new Error('Unsupported checkpoint file format');
  }
  return mapCheckpoint(value.checkpoint, decodeData);
}

function mapCheckpoint(value: unknown, data: (value: unknown) => unknown): unknown {
  if (!record(value) || !record(value.state)) throw new Error('Invalid checkpoint file');
  const state = value.state;
  return {
    ...value,
    state: {
      ...state,
      ...(state.messages === undefined ? {} : { messages: messages(state.messages, data) }),
      ...(state.compaction === undefined ? {} : { compaction: compaction(state.compaction, data) }),
      ...(state.pendingToolResults === undefined ? {} : { pendingToolResults: parts(state.pendingToolResults, data) }),
    },
  };
}

function compaction(value: unknown, data: (value: unknown) => unknown): unknown {
  if (!record(value)) throw new Error('Invalid checkpoint compaction');
  return { ...value, summary: messages(value.summary, data) };
}

function messages(value: unknown, data: (value: unknown) => unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Invalid checkpoint messages');
  return value.map((message: unknown) => {
    if (!record(message)) throw new Error('Invalid checkpoint message');
    return { ...message, content: parts(message.content, data) };
  });
}

// Follow typed message-content branches only. Tool JSON, inputs and provider
// metadata are opaque, even when user values happen to resemble our tags.
function parts(value: unknown, data: (value: unknown) => unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Invalid checkpoint content');
  return value.map((part: unknown) => {
    if (!record(part)) throw new Error('Invalid checkpoint content part');
    if (part.type === 'file') return { ...part, data: data(part.data) };
    if (part.type === 'tool-result' && record(part.output) && part.output.type === 'content') {
      return { ...part, output: { ...part.output, value: parts(part.output.value, data) } };
    }
    return part;
  });
}

function encodeData(value: unknown): unknown {
  if (typeof value === 'string') return value;
  if (value instanceof URL) return { version: 1, type: 'url', value: value.href };
  if (value instanceof Uint8Array) return { version: 1, type: 'bytes', value: Buffer.from(value).toString('base64') };
  throw new Error('Invalid checkpoint file data');
}

function decodeData(value: unknown): string | URL | Uint8Array {
  if (typeof value === 'string') return value;
  if (
    !record(value) ||
    value.version !== 1 ||
    typeof value.value !== 'string' ||
    Object.keys(value).some((key) => !['version', 'type', 'value'].includes(key))
  )
    throw new Error('Invalid checkpoint file data tag');
  if (value.type === 'url') return new URL(value.value);
  if (value.type === 'bytes') {
    const bytes = Buffer.from(value.value, 'base64');
    if (bytes.toString('base64') !== value.value) throw new Error('Invalid checkpoint base64');
    return new Uint8Array(bytes);
  }
  throw new Error('Unsupported checkpoint file data tag');
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
