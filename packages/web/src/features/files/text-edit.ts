import type { WorkbenchDownload } from '@cortx-ai/client';

export class EditableFileError extends Error {
  constructor(message: string, readonly translationKey: string) { super(message); }
}

/** Editing consumes raw bytes, never the transformed/truncated preview DTO. */
export function decodeEditableFile(file: WorkbenchDownload): { content: string; revision: string } {
  if (!file.revision || file.size === undefined)
    throw new EditableFileError('This file has no complete revisioned content. Editing is unavailable.', 'workspace.editor.error.0');
  const bytes = Uint8Array.from(atob(file.contentBase64), (char) => char.charCodeAt(0));
  if (bytes.length !== file.size || bytes.length > 16 * 1024 * 1024)
    throw new EditableFileError('Incomplete or oversized files cannot be edited.', 'workspace.editor.error.1');
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EditableFileError('Only UTF-8 text files can be edited.', 'workspace.editor.error.2');
  }
  if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(content)) throw new EditableFileError('Binary files cannot be edited as text.', 'workspace.editor.error.3');
  if (new Set(content.match(/\r\n|\r|\n/g)).size > 1)
    throw new EditableFileError('Mixed line endings cannot be edited safely here. Use an external editor.', 'workspace.editor.error.4');
  return { content, revision: file.revision };
}

export function preserveLineEndings(content: string, original: string): string {
  if (original.includes('\r\n')) return content.replace(/\r\n|\r|\n/g, '\r\n');
  if (original.includes('\r')) return content.replace(/\r\n|\r|\n/g, '\r');
  return content;
}
