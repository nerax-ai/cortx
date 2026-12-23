import { describe, expect, test } from 'bun:test';
import { decodeEditableFile, preserveLineEndings } from '../src/features/files/text-edit';

describe('raw text editing', () => {
  const file = (bytes: Buffer) => ({ contentBase64: bytes.toString('base64'), revision: 'v1', size: bytes.length });
  test('preserves JSON formatting, active source, BOM and CRLF rather than using a preview', () => {
    for (const text of ['{  "x": 1 }\r\n', '<script>alert(1)</script>', '\ufefftest\r\n', '']) {
      expect(decodeEditableFile(file(Buffer.from(text))).content).toBe(text);
    }
    expect(preserveLineEndings('new\ntext\n', 'old\r\ntext\r\n')).toBe('new\r\ntext\r\n');
    expect(preserveLineEndings('new\ntext\n', 'old\rtext\r')).toBe('new\rtext\r');
  });
  test('rejects missing revision, incomplete bytes, invalid UTF-8 and binary content', () => {
    expect(() => decodeEditableFile({ ...file(Buffer.from('x')), revision: undefined })).toThrow('revisioned');
    expect(() => decodeEditableFile({ ...file(Buffer.from('x')), size: 10 })).toThrow('Incomplete');
    expect(() => decodeEditableFile(file(Buffer.from([0xff, 0xfe])))).toThrow('UTF-8');
    expect(() => decodeEditableFile(file(Buffer.from([0, 1, 2])))).toThrow('Binary');
    expect(() => decodeEditableFile(file(Buffer.from('a\r\nb\nc')))).toThrow('Mixed line endings');
    expect(() => decodeEditableFile(file(Buffer.from('a\rb\nc')))).toThrow('Mixed line endings');
  });
});
