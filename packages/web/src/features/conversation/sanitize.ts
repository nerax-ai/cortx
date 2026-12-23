const ACTIVE_PREVIEW_BASE_CSP = "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'";

export function sandboxedActiveDocument(content: string, presenterCsp?: string): string {
  const boundedContent = content.slice(0, 2_000_000);
  const policies = [ACTIVE_PREVIEW_BASE_CSP, sanitizeCsp(presenterCsp)].filter(Boolean);
  return `${policies.map((policy) => `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(policy)}">`).join('')}<meta name="referrer" content="no-referrer">${boundedContent}`;
}

export function safePresenterText(value: unknown, limit = 20_000): string {
  if (typeof value === 'string') return value.slice(0, limit);
  if (value === null || value === undefined) return '';
  try { return JSON.stringify(value).slice(0, limit); } catch { return '[unserializable presenter value]'; }
}

function sanitizeCsp(value?: string): string {
  if (!value) return '';
  return value.replace(/[\r\n<>]/g, ' ').slice(0, 4_000);
}

function escapeHtmlAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
}
