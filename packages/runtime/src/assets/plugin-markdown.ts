import { parseDocument } from 'yaml';

export interface PluginDiagnostic {
  code: string;
  path: string;
  field?: string;
  message: string;
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

export function optionalText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

export function identifier(value: string, label: string): string {
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid ${label} identifier`);
  }
  return value;
}

export function stringList(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  const items = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(items) || items.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${label} must be a string list`);
  }
  return [...new Set(items.map((item) => (item as string).trim()))];
}

export function parsePluginMarkdown(text: string, path: string): { fields: Record<string, unknown>; body: string } {
  const normalized = text.replace(/^\uFEFF/, '');
  const opening = /^---\r?\n/.exec(normalized);
  if (!opening) return { fields: {}, body: normalized };
  const rest = normalized.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) throw new Error(`Invalid Plugin frontmatter: ${path}`);
  try {
    const document = parseDocument(rest.slice(0, closing.index), { uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error('Invalid YAML');
    const fields = record(document.toJS({ maxAliasCount: 25 }) ?? {}, 'frontmatter');
    return { fields, body: rest.slice(closing.index + closing[0].length) };
  } catch {
    // YAML errors can contain source snippets (including credentials).
    throw new Error(`Invalid Plugin frontmatter: ${path}`);
  }
}

export function diagnoseFields(
  fields: Record<string, unknown>,
  supported: readonly string[],
  path: string,
  diagnostics: PluginDiagnostic[],
): void {
  for (const field of Object.keys(fields)) {
    if (!supported.includes(field))
      diagnostics.push({
        code: 'unsupported_field',
        path,
        field,
        message: 'Declared field is not supported or granted by this resource loader',
      });
  }
}
