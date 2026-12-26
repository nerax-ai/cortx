import { describe, expect, test } from 'bun:test';
import { RuntimeError } from '@cortx-ai/runtime';
import { errorResponse } from '../src/http';

describe('final portable error envelope', () => {
  test('does not retain the U13 top-level kind/details compatibility mirrors', () => {
    expect(errorResponse(new RuntimeError('conflict', 'stale revision', { expected: 2 }))).toEqual({
      status: 409,
      body: {
        error: {
          kind: 'error',
          protocolVersion: 1,
          code: 'conflict',
          message: 'stale revision',
          retryable: true,
          details: { expected: 2 },
        },
      },
    });
  });
});
