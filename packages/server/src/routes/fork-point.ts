import { RuntimeError, type RuntimeSessionCopyRequest } from '@cortx-ai/runtime';

export function readForkPoint(value: unknown): NonNullable<RuntimeSessionCopyRequest['point']> {
  const point = value as Partial<NonNullable<RuntimeSessionCopyRequest['point']>>;
  if (!point || typeof point.expectedRuntimeIncarnation !== 'string' || !point.expectedRuntimeIncarnation ||
    !Number.isSafeInteger(point.expectedSequence) || !Number.isSafeInteger(point.throughSequence) ||
    point.throughSequence! < 1 || point.expectedSequence! < point.throughSequence!)
    throw new RuntimeError('invalid_request', 'Invalid fork point');
  return { expectedRuntimeIncarnation: point.expectedRuntimeIncarnation,
    throughSequence: point.throughSequence!, expectedSequence: point.expectedSequence! };
}
