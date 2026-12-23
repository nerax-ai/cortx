export function isSensitiveAdminFieldName(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_.\s]+/g, '-').toLowerCase();
  return /(?:^|-)(?:api-key|credential|authorization|password|token|secret|access-token|refresh-token|auth-token|bearer-token|client-secret|private-key|secret-value)$/.test(normalized);
}
