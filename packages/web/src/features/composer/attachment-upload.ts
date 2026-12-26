import type { WorkbenchController } from '@cortx-ai/client';
import { safeAttachmentName, type ComposerAttachment } from './attachments';

export interface BrowserAttachmentFile {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export async function uploadComposerAttachment(input: {
  controller: WorkbenchController;
  projectId: string;
  sessionId: string;
  file: BrowserAttachmentFile;
  now?: () => number;
  createId?: () => string;
}): Promise<ComposerAttachment> {
  const directory = '.cortx-attachments';
  const scope = { projectId: input.projectId, sessionId: input.sessionId, path: directory };
  try { await input.controller.createFile({ ...scope, kind: 'directory' }, { publish: false }); }
  catch (error) {
    // An existing directory is fine. Do not swallow denied/missing/non-directory failures.
    try { await input.controller.listFiles(scope, { publish: false }); } catch { throw error; }
  }
  const id = (input.createId ?? (() => crypto.randomUUID()))();
  const path = `${directory}/${(input.now ?? Date.now)()}-${id}-${safeAttachmentName(input.file.name)}`;
  await input.controller.uploadFile({
    projectId: input.projectId,
    sessionId: input.sessionId,
    path,
    mediaType: input.file.type || 'application/octet-stream',
    contentBase64: arrayBufferToBase64(await input.file.arrayBuffer()),
  }, { publish: false });
  const image = input.file.type.startsWith('image/');
  return {
    id,
    kind: image ? 'image' : 'file',
    label: input.file.name,
    reference: path,
    mediaType: input.file.type || undefined,
    size: input.file.size,
  };
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}
