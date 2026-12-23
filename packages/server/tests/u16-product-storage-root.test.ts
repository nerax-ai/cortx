import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { resolveServerProductStorageRoot } from '../src/server';

describe('activated product storage composition', () => {
  test('uses an explicit activated root and otherwise derives the project-local root', () => {
    expect(resolveServerProductStorageRoot({
      productStorageRoot: '/tmp/cortx-active-root',
      defaultWorkingDirectory: '/tmp/project',
    })).toBe(resolve('/tmp/cortx-active-root'));
    expect(resolveServerProductStorageRoot({ defaultWorkingDirectory: '/tmp/project' })).toBe(
      resolve('/tmp/project', '.cortx'),
    );
  });
});
