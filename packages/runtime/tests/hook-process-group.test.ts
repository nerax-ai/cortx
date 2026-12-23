import { expect, spyOn, test } from 'bun:test';
import { cleanupPluginProcessGroup } from '../src/assets/process-group.js';

const errno = (code: string) => Object.assign(new Error(code), { code });

test.skipIf(process.platform !== 'darwin')(
  'Darwin transient EPERM yields for reap and requires ESRCH before declaring group gone',
  async () => {
    const probe = spyOn(process, 'kill')
      .mockImplementationOnce(() => {
        throw errno('EPERM');
      })
      .mockImplementation(() => {
        throw errno('ESRCH');
      });
    try {
      await cleanupPluginProcessGroup(123456);
      expect(probe.mock.calls).toEqual([
        [-123456, 0],
        [-123456, 0],
      ]);
    } finally {
      probe.mockRestore();
    }
  },
);

test.skipIf(process.platform !== 'darwin')(
  'Darwin persistent EPERM remains a bounded cleanup failure, never success or a kill attempt',
  async () => {
    const probe = spyOn(process, 'kill').mockImplementation(() => {
      throw errno('EPERM');
    });
    try {
      await expect(cleanupPluginProcessGroup(123456)).rejects.toThrow('Cannot inspect Plugin process group');
      expect(probe.mock.calls).toHaveLength(6);
      expect(probe.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    } finally {
      probe.mockRestore();
    }
  },
);

test('unknown process-group probe errors fail immediately without masking cleanup failure', async () => {
  const probe = spyOn(process, 'kill').mockImplementation(() => {
    throw errno('EIO');
  });
  try {
    await expect(cleanupPluginProcessGroup(123456)).rejects.toThrow('Cannot inspect Plugin process group');
    expect(probe.mock.calls).toEqual([[-123456, 0]]);
  } finally {
    probe.mockRestore();
  }
});
