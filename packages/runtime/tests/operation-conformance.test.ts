import { describe, expect, test } from 'bun:test';
import {
  OPERATION_KIND_DESCRIPTORS,
  OperationTransitionError,
  applyOperationControl,
  createOperation,
} from '../src/index';

describe('Operation kind conformance', () => {
  test('representative descriptors explicitly declare every long-work semantic', () => {
    expect(Object.keys(OPERATION_KIND_DESCRIPTORS).sort()).toEqual([
      'export',
      'import',
      'plugin-mutation',
      'process',
      'workflow',
    ]);
    for (const descriptor of Object.values(OPERATION_KIND_DESCRIPTORS)) {
      expect(descriptor.controls).toEqual({
        pause: expect.any(Boolean),
        resume: expect.any(Boolean),
        retry: expect.any(Boolean),
        cancel: expect.any(Boolean),
      });
      expect(descriptor.transitions).toBeDefined();
      expect(descriptor.attentionRequired).toEqual({
        supported: expect.any(Boolean),
        waitsFor: expect.any(Array),
      });
      expect(descriptor.checkpoint).toBeDefined();
      expect(descriptor.retryIdempotency).toBeDefined();
      expect(descriptor.ownership).toBeDefined();
      expect(descriptor.resultSemantics).toBeDefined();
      expect(descriptor.cancellationGuarantee).toBeDefined();
      expect(descriptor.resumability).toBeDefined();
    }
  });

  test('unsupported controls and invalid state transitions are typed rejects', () => {
    const process = createOperation({
      operationId: 'operation-1',
      kind: 'process',
      owner: { type: 'session', id: 'session-1', revision: '7' },
      now: 100,
    });
    expect(OPERATION_KIND_DESCRIPTORS.process.controls.retry).toBe(true);
    expect(() =>
      applyOperationControl(process, OPERATION_KIND_DESCRIPTORS.process, {
        control: 'resume',
        expectedRevision: 1,
        now: 101,
      }),
    ).toThrow(OperationTransitionError);

    try {
      applyOperationControl(process, OPERATION_KIND_DESCRIPTORS.process, {
        control: 'resume',
        expectedRevision: 1,
        now: 101,
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'unsupported_control', operationKind: 'process', control: 'resume' });
    }

    expect(applyOperationControl(
      { ...process, state: 'cancelled' },
      OPERATION_KIND_DESCRIPTORS.process,
      { control: 'retry', expectedRevision: 1, now: 102 },
    )).toMatchObject({ state: 'queued', revision: 2 });
  });
});
