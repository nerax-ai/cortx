import type { PortableRendererDescriptor } from '@cortx-ai/sdk';

export const ACTIVE_ARTIFACT_CSP = "default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; sandbox";

export function rendererForMediaType(mediaType: string): PortableRendererDescriptor {
  const normalized = mediaType.toLowerCase().split(';', 1)[0]!.trim();
  if (normalized === 'text/markdown') return { kind: 'markdown', trust: 'untrusted', sanitized: true, lineNavigation: true };
  if (normalized === 'application/json' || normalized.endsWith('+json')) {
    return { kind: 'structured', trust: 'untrusted', sanitized: true };
  }
  if (normalized === 'text/html' || normalized === 'image/svg+xml') {
    return { kind: 'active', trust: 'untrusted', sandbox: 'credentialless', sanitized: true };
  }
  if (normalized.startsWith('text/') || normalized === 'application/javascript' || normalized === 'application/xml') {
    return { kind: 'text', trust: 'untrusted', lineNavigation: true };
  }
  if (normalized.startsWith('image/')) return { kind: 'image', trust: 'untrusted', sandbox: 'credentialless' };
  if (normalized.startsWith('audio/') || normalized.startsWith('video/')) {
    return { kind: 'media', trust: 'untrusted', sandbox: 'credentialless' };
  }
  return { kind: 'binary', trust: 'untrusted' };
}

export function mediaTypeForPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'text/yaml';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (/\.(ts|tsx|js|jsx|mjs|cjs|css|scss|py|rs|go|java|kt|swift|sh|zsh|bash|txt|log|toml|xml|csv)$/i.test(lower)) {
    return 'text/plain';
  }
  return 'application/octet-stream';
}

export function sanitizeActiveArtifact(content: string, mediaType: string): string {
  if (mediaType.toLowerCase().startsWith('image/svg+xml')) {
    return content
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
      .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/\b(?:href|xlink:href)\s*=\s*["']\s*(?:javascript|data:text\/html):[^"']*["']/gi, '');
  }
  return content
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, '')
    .replace(/<embed\b[^>]*\/?\s*>/gi, '')
    .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\b(?:href|src)\s*=\s*["']\s*javascript:[^"']*["']/gi, '');
}
