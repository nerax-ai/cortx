export type ComposerAttachmentKind = 'file' | 'image' | 'screenshot' | 'code-range' | 'url';

export interface ComposerAttachment {
  id: string;
  kind: ComposerAttachmentKind;
  label: string;
  reference: string;
  mediaType?: string;
  size?: number;
}

export interface ComposerAttachmentCapabilities {
  directImages: boolean;
  workspaceTools: boolean;
  urls: boolean;
}

export interface PreparedComposerAttachments {
  accepted: ComposerAttachment[];
  warnings: string[];
  blockedReason: string | null;
}

export function prepareComposerAttachments(
  attachments: readonly ComposerAttachment[],
  capabilities: ComposerAttachmentCapabilities,
): PreparedComposerAttachments {
  const accepted: ComposerAttachment[] = [];
  const warnings: string[] = [];
  for (const attachment of dedupeAttachments(attachments)) {
    if (attachment.kind === 'url' && !capabilities.urls) {
      warnings.push(`${attachment.label}: URL input is unavailable for this model and was omitted.`);
      continue;
    }
    if ((attachment.kind === 'image' || attachment.kind === 'screenshot') && !capabilities.directImages) {
      if (!capabilities.workspaceTools) {
        return { accepted, warnings, blockedReason: `${attachment.label} requires image input or workspace read tools.` };
      }
      accepted.push({ ...attachment, kind: 'file' });
      warnings.push(`${attachment.label}: attached as a workspace file because the selected model has no direct image input.`);
      continue;
    }
    accepted.push(attachment);
  }
  return { accepted, warnings, blockedReason: null };
}

export function formatComposerSubmission(message: string, attachments: readonly ComposerAttachment[]): string {
  const trimmed = message.trim();
  if (attachments.length === 0) return trimmed;
  const references = attachments.map((attachment) => {
    const details = attachment.kind === 'code-range' ? attachment.reference : `<${attachment.reference}>`;
    return `- ${attachment.kind}: ${attachment.label} — ${details}`;
  });
  return [trimmed, `Attached context:\n${references.join('\n')}`].filter(Boolean).join('\n\n');
}

export function safeAttachmentName(name: string): string {
  const normalized = name.normalize('NFKC').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return normalized.slice(0, 120) || 'attachment';
}

function dedupeAttachments(attachments: readonly ComposerAttachment[]): ComposerAttachment[] {
  const seen = new Set<string>();
  return attachments.filter((attachment) => {
    const key = `${attachment.kind}:${attachment.reference}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
